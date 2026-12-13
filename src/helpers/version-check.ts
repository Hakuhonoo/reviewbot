import type { Updater } from "../updater/channel.js";
import { errorMessage, log } from "../util.js";

/**
 * A helper on a version this ReviewBot does not know: it may be newer (installed from a newer image).
 * ReviewBot then asks its updater to check for an update now, instead of waiting for its next check,
 * so the two meet on the newest version; the updater still switches only when it may (idle, window).
 * Meanwhile nothing fails: a helper on another version gets no stages (src/helpers/remote.ts).
 *
 * The usual case, a helper still on the version before (ReviewBot was just updated), asks too, but
 * once per version an hour: a check is cheap, and versions cannot be ordered by their names. Whatever
 * the helpers report, ReviewBot asks at most once every 10 minutes, and only for what looks like a
 * version (a helper reports it, so it is not trusted to vary sensibly or to be fit for the log).
 *
 * The updater reads one request at a time: while one waits (an admin's "Update now" among them, which
 * a check must not replace), nothing is asked; that one makes the updater check anyway, and a later
 * report asks again if it is still needed.
 */
export class VersionCheck {
  private readonly asked = new Map<string, number>();
  private lastAsk = -Infinity;

  constructor(
    /** Asks the updater to check now; `version` is the helper's (a checked version), for the log. */
    private readonly ask: (version: string) => void,
    /** This ReviewBot's version. */
    private readonly current: string,
    /**
     * What the updater knows: the newest version it found (empty before it checked) and whether a
     * request waits for it. Read once per report, and only when the cheaper checks let it through.
     */
    private readonly updater: () => { latest: string; pending: boolean },
    private readonly now: () => number = Date.now,
    private readonly everyMs = 60 * 60_000,
    private readonly gapMs = 10 * 60_000
  ) {}

  /** A helper reported `version`. Returns whether it asked for a check. */
  seen(version: string): boolean {
    if (version === this.current || !VERSION.test(version)) return false;
    const now = this.now();
    const last = this.asked.get(version);
    if (last !== undefined && now - last < this.everyMs) return false;
    if (now - this.lastAsk < this.gapMs) return false;
    // The one the updater already found (it switches to it when it may), or a request waiting (it checks
    // anyway; an admin's "Update now" must not be replaced): nothing to ask, a later report asks again.
    const state = this.updater();
    if (version === state.latest || state.pending) return false;
    this.asked.set(version, now);
    this.lastAsk = now;
    // Old versions are forgotten: a long-running ReviewBot sees only a handful.
    if (this.asked.size > 50) this.asked.delete(this.asked.keys().next().value!);
    this.ask(version);
    return true;
  }
}

/** What a version looks like (e.g. 1.2.0-957d1ea): nothing else is asked about or logged. */
const VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,99}$/;

/** The check ReviewBot runs (src/main.ts): over its updater channel, logged. */
export function updaterVersionCheck(updater: Pick<Updater, "request" | "state">, current: string): VersionCheck {
  return new VersionCheck(
    (version) => {
      try {
        updater.request("check");
        log(`a helper runs ${version}, not this ReviewBot's ${current}: asked the updater to check for an update`);
      } catch (error) {
        log(`a helper runs ${version}; the updater could not be asked to check: ${errorMessage(error)}`);
      }
    },
    current,
    () => {
      const state = updater.state();
      return { latest: state.status?.latest.version ?? "", pending: state.pending !== null };
    }
  );
}
