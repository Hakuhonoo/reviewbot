/**
 * AI providers that said they cannot review for now (a rate limit, a used-up quota or usage limit).
 * While a provider is cooling down, review stages hand its batches straight to the next provider in
 * the review order instead of asking it again (src/stages/review/review.ts). The last provider a
 * batch can go to is still asked: a cooldown only ever skips a provider when another one is left.
 *
 * Kept in memory only: after a restart every provider is tried again, which costs one failed request.
 */

/** How long a provider is skipped when its answer named no time (Retry-After). */
export const DEFAULT_COOLDOWN_MS = 15 * 60_000;
/** The longest a provider is skipped, whatever it named: a wrong date must not shut it out for days. */
export const MAX_COOLDOWN_MS = 24 * 60 * 60_000;

export type Cooldown = { id: string; until: number; reason: string };

export class ProviderCooldowns {
  private readonly entries = new Map<string, Cooldown>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Skips `id` for `ms` (DEFAULT_COOLDOWN_MS when not named), counted from now; a later end wins. */
  mark(id: string, reason: string, ms?: number): Cooldown {
    const wait = ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_COOLDOWN_MS) : DEFAULT_COOLDOWN_MS;
    const until = this.now() + wait;
    const earlier = this.entries.get(id);
    const entry = earlier && earlier.until > until ? earlier : { id, until, reason };
    this.entries.set(id, entry);
    return entry;
  }

  /** The cooldown of `id` if it has not ended yet. */
  get(id: string): Cooldown | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.until <= this.now()) {
      this.entries.delete(id);
      return null;
    }
    return entry;
  }

  /** Ends the cooldown of `id` (it reviewed a batch after all). */
  clear(id: string): void {
    this.entries.delete(id);
  }

  /** The cooldowns that have not ended yet, for the UI and MCP. */
  list(): Cooldown[] {
    return [...this.entries.keys()].flatMap((id) => this.get(id) ?? []);
  }
}

export const providerCooldowns = new ProviderCooldowns();
