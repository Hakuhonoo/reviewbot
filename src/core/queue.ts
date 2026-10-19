/**
 * The one queue for every repository: pull requests are checked strictly one at a time (one
 * database, one build, one browser run). A newer commit of a queued pull request replaces the older
 * one and keeps its place; the commit being checked right now is never queued again.
 */
export type Job = { repo: string; number: number; sha: string; reason: string; queuedAt: number };

export const jobKey = (job: { repo: string; number: number }) => `${job.repo.toLowerCase()}#${job.number}`;

export class JobQueue {
  private readonly pending = new Map<string, Job>();
  private current: Job | null = null;
  private draining = false;
  private stopped = false;
  private paused = false;

  constructor(
    private readonly work: (job: Job) => Promise<void>,
    private readonly onEvent: (message: string) => void = () => undefined,
    private readonly onChange: () => void = () => undefined
  ) {}

  /** Queues a head; returns false when it is already queued or being checked. */
  enqueue(job: Omit<Job, "queuedAt">, why = job.reason): boolean {
    const key = jobKey(job);
    if (this.pending.get(key)?.sha === job.sha) return false;
    if (this.current && jobKey(this.current) === key && this.current.sha === job.sha) return false;
    const previous = this.pending.get(key);
    // A newer commit keeps the place of the older one (Map keeps insertion order on overwrite).
    this.pending.set(key, { ...job, reason: why, queuedAt: previous?.queuedAt ?? Date.now() });
    this.onEvent(`queued ${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} (${why}); ${this.pending.size} waiting`);
    this.onChange();
    void this.drain();
    return true;
  }

  /**
   * Queues a finished head again (the base branch moved), unless a newer commit of the same pull
   * request is already waiting: then that one is checked and this stale head is dropped.
   */
  requeue(job: Omit<Job, "queuedAt">, why: string): boolean {
    const key = jobKey(job);
    if (this.pending.has(key)) return false;
    // Not through enqueue: the job asking is usually still the current one while it finishes, and
    // enqueue refuses "the commit being checked" (that refusal lost every requeue).
    this.pending.set(key, { ...job, reason: why, queuedAt: Date.now() });
    this.onEvent(`queued ${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} again (${why}); ${this.pending.size} waiting`);
    this.onChange();
    void this.drain();
    return true;
  }

  /** A newer commit of the pull request in work is waiting: the running check can stop. */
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

  get running(): Job | null {
    return this.current;
  }

  get waiting(): Job[] {
    return [...this.pending.values()];
  }

  /** Paused: nothing new starts; the running job finishes. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) void this.drain();
  }

  stop(): void {
    this.stopped = true;
  }

  /** Resolves when the queue is empty and nothing runs (tests). */
  async idle(): Promise<void> {
    while (this.draining) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.size && !this.stopped && !this.paused) {
        const [key, job] = this.pending.entries().next().value as [string, Job];
        this.pending.delete(key);
        this.current = job;
        this.onChange();
        try {
          await this.work(job);
        } catch (error) {
          this.onEvent(`${job.repo}#${job.number} @ ${job.sha.slice(0, 7)} failed: ${(error as Error).message}`);
        } finally {
          this.current = null;
          this.onChange();
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
