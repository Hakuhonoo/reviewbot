/**
 * The one queue for every repository. Up to `limit()` pull requests are checked at the same time
 * (the `maxParallelRuns` setting); one pull request is never checked twice at once. A newer commit
 * of a queued pull request replaces the older one and keeps its place; a commit being checked right
 * now is not queued again (unless a newer commit superseded that check and the branch went back). A pull request whose older commit is still being checked waits, and the
 * ones behind it may start first.
 */
export type Job = {
  repo: string;
  number: number;
  sha: string;
  reason: string;
  queuedAt: number;
  /**
   * Set while the job runs: the lowest number no other running job has (0, 1, …; below
   * `maxParallelRuns` unless it was lowered meanwhile). Pull request code gets it as
   * `${REVIEWBOT_SLOT}`, e.g. for a port two parallel runs never share.
   */
  slot?: number;
};

export const jobKey = (job: { repo: string; number: number }) => `${job.repo.toLowerCase()}#${job.number}`;

/** A job as it waits: a slot belongs to a run, never to the queue (a recheck gets a new one). */
function waitingJob<T extends { slot?: number }>(job: T): Omit<T, "slot"> {
  const { slot: _slot, ...rest } = job;
  return rest;
}

export class JobQueue {
  private readonly pending = new Map<string, Job>();
  /** The jobs being checked, by pull request (jobKey). */
  private readonly active = new Map<string, Job>();
  private stopped = false;
  private paused = false;

  constructor(
    private readonly work: (job: Job) => Promise<void>,
    private readonly onEvent: (message: string) => void = () => undefined,
    private readonly onChange: () => void = () => undefined,
    /** How many jobs may run at the same time; read before every start, so a change applies at once. */
    private readonly limit: () => number = () => 1
  ) {}

  /**
   * Queues a head; returns false when it is already queued or being checked. `headNow`: the caller
   * read the pull request and this is its head now. Only then may the commit being checked replace a
   * newer one that superseded its check (the branch went back to it): an event alone cannot tell a
   * revert from a repeated or late delivery, which must never drop the newer commit.
   */
  enqueue(job: Omit<Job, "queuedAt">, why = job.reason, headNow = false): boolean {
    const key = jobKey(job);
    if (this.pending.get(key)?.sha === job.sha) return false;
    if (this.active.get(key)?.sha === job.sha && !(headNow && this.pending.has(key))) return false;
    const previous = this.pending.get(key);
    // A newer commit keeps the place of the older one (Map keeps insertion order on overwrite).
    this.pending.set(key, { ...waitingJob(job), reason: why, queuedAt: previous?.queuedAt ?? Date.now() });
    this.onEvent(`queued ${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} (${why}); ${this.pending.size} waiting`);
    this.onChange();
    this.pump();
    return true;
  }

  /**
   * Queues a finished head again (the base branch moved), unless a newer commit of the same pull
   * request is already waiting: then that one is checked and this stale head is dropped.
   */
  requeue(job: Omit<Job, "queuedAt">, why: string): boolean {
    const key = jobKey(job);
    if (this.pending.has(key)) return false;
    // Not through enqueue: the job asking is usually still running while it finishes, and enqueue
    // refuses "the commit being checked" (that refusal lost every requeue). It starts once that run ended.
    this.pending.set(key, { ...waitingJob(job), reason: why, queuedAt: Date.now() });
    this.onEvent(`queued ${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} again (${why}); ${this.pending.size} waiting`);
    this.onChange();
    this.pump();
    return true;
  }

  /** A newer commit of a pull request in work is waiting: its running check can stop. */
  isSuperseded(job: Pick<Job, "repo" | "number" | "sha">): boolean {
    const newer = this.pending.get(jobKey(job));
    return !!newer && newer.sha !== job.sha;
  }

  /** Drops a waiting pull request; returns whether it was waiting. */
  remove(repo: string, number: number): boolean {
    const removed = this.pending.delete(jobKey({ repo, number }));
    if (removed) this.onChange();
    return removed;
  }

  /**
   * Moves a waiting pull request to `position` (0 = the next to start) among the waiting ones; a
   * position past the end puts it last. Returns its new position, or null when it is not waiting.
   * Only the order of the waiting jobs changes: nothing running is touched.
   */
  move(repo: string, number: number, position: number): number | null {
    const key = jobKey({ repo, number });
    const job = this.pending.get(key);
    if (!job) return null;
    const rest = [...this.pending.entries()].filter(([k]) => k !== key);
    const at = Math.max(0, Math.min(rest.length, Math.floor(position)));
    rest.splice(at, 0, [key, job]);
    this.pending.clear();
    for (const [k, j] of rest) this.pending.set(k, j);
    this.onChange();
    return at;
  }

  /** The jobs being checked, in the order they started. */
  get running(): Job[] {
    return [...this.active.values()];
  }

  /** The job being checked for this pull request, if any. */
  runningFor(job: { repo: string; number: number }): Job | undefined {
    return this.active.get(jobKey(job));
  }

  get waiting(): Job[] {
    return [...this.pending.values()];
  }

  /** Paused: nothing new starts; the running jobs finish. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) this.pump();
  }

  /** Starts waiting jobs up to the limit (also after the limit was raised). */
  pump(): void {
    while (!this.stopped && !this.paused && this.active.size < Math.max(1, this.limit())) {
      // The first waiting pull request that is not being checked already.
      const next = [...this.pending.entries()].find(([key]) => !this.active.has(key));
      if (!next) return;
      const [key, waiting] = next;
      this.pending.delete(key);
      const job = { ...waiting, slot: this.freeSlot() };
      this.active.set(key, job);
      this.onChange();
      void this.run(key, job);
    }
  }

  private freeSlot(): number {
    const used = new Set([...this.active.values()].map((j) => j.slot));
    let slot = 0;
    while (used.has(slot)) slot += 1;
    return slot;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Resolves when nothing runs and nothing more can start (tests). */
  async idle(): Promise<void> {
    while (this.active.size || (this.pending.size && !this.stopped && !this.paused)) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private async run(key: string, job: Job): Promise<void> {
    try {
      await this.work(job);
    } catch (error) {
      this.onEvent(`${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} failed: ${(error as Error).message}`);
    } finally {
      this.active.delete(key);
      this.onChange();
      this.pump();
    }
  }
}
