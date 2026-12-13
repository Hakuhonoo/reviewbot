import path from "node:path";
import type { ReviewComment, ReviewVerdict } from "./verdict.js";

/**
 * How a pull request is split for review and how the batch results become one verdict. A batch
 * counts as reviewed only when its provider proved that every line of its diff reached the model
 * (checked by ReviewBot, not taken from what the model says). Pure, so it is unit-tested.
 */

export const DEFAULT_BATCH_LINES = 1500;

export type ChangedFile = { path: string; added: number; deleted: number; binary: boolean };

/**
 * Reads `git diff --numstat --no-renames -z`: NUL-separated records with raw paths. Without `-z` git
 * quotes unusual paths (non-ASCII, quotes, backslashes), and a quoted path matches no file.
 */
export function parseNumstat(text: string): ChangedFile[] {
  return text
    .split(text.includes("\0") ? "\0" : "\n")
    .map((line) => line.replace(/^\n+|\n+$/g, ""))
    .filter(Boolean)
    .map((line) => {
      const [added, deleted, ...rest] = line.split("\t");
      const binary = added === "-" || deleted === "-";
      return { path: rest.join("\t"), added: binary ? 0 : Number(added), deleted: binary ? 0 : Number(deleted), binary };
    });
}

/** Compiles skip patterns; an invalid pattern is rejected when the config is saved. */
export function skipMatchers(patterns: readonly string[]): RegExp[] {
  return patterns.map((p) => new RegExp(p));
}

/**
 * Generated or reference files (the stage's skip patterns) and binary files are not reviewed line by
 * line; they are still listed for context. Text formats that can run script (SVG, HTML) are reviewed
 * like code unless a pattern says otherwise.
 */
export function isReviewed(file: ChangedFile, skip: readonly RegExp[]): boolean {
  return !file.binary && !skip.some((re) => re.test(file.path));
}

/**
 * Formats that are binary by nature and run no code: images, fonts, audio and video, PDF. git's own
 * "binary" says only that a file has a NUL byte or a `-diff` attribute, which a pull request controls
 * (a NUL byte in a comment at the top of a script that still runs). Executables, archives, WebAssembly and anything
 * else are not on this list.
 */
export const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "icns", "tif", "tiff", "psd", "heic",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "m4a", "wav", "ogg", "oga", "flac", "webm", "mov", "avi", "mkv",
  "pdf",
]);

/**
 * Changed files git treats as binary that are of no known binary format (BINARY_EXTENSIONS) and no
 * skip pattern names: nothing reads them, so the review cannot pass them (a person decides).
 */
export function unknownBinaries(files: readonly ChangedFile[], skip: readonly RegExp[]): string[] {
  const known = (p: string) => BINARY_EXTENSIONS.has(path.posix.extname(p).slice(1).toLowerCase());
  return files.filter((f) => f.binary && !known(f.path) && !skip.some((re) => re.test(f.path))).map((f) => f.path);
}

/** The review with the binary files nobody read (unknownBinaries): not reviewed, whatever the batches said. */
export function withUnknownBinaries(review: ReviewVerdict, files: readonly string[]): ReviewVerdict {
  if (!files.length) return review;
  const shown = files.slice(0, 5).map((f) => `\`${f.replace(/`/g, "'")}\``).join(", ");
  const more = files.length > 5 ? ` +${files.length - 5}` : "";
  const line = `Not fully reviewed: ${files.length} changed file(s) git treats as binary, of no known binary format (${shown}${more}); merge by hand after a look.`;
  return { ...review, verdict: "not_reviewed", summary: `${line}\n${review.summary}` };
}

export type Batch = { index: number; files: string[]; estimatedLines: number };

/**
 * Files in path order (keeps a folder together), packed up to the budget. A file larger than the
 * budget gets a batch of its own and is read in several parts.
 */
export function planBatches(files: readonly ChangedFile[], skip: readonly RegExp[], budget = DEFAULT_BATCH_LINES): Batch[] {
  const batches: Batch[] = [];
  let current: Batch | null = null;
  for (const file of [...files].filter((f) => isReviewed(f, skip)).sort((a, b) => a.path.localeCompare(b.path))) {
    // Hunk headers and context lines come on top of the changed lines.
    const lines = Math.ceil((file.added + file.deleted) * 1.3) + 12;
    if (!current || (current.files.length && current.estimatedLines + lines > budget)) {
      current = { index: batches.length + 1, files: [], estimatedLines: 0 };
      batches.push(current);
    }
    current.files.push(file.path);
    current.estimatedLines += lines;
  }
  return batches;
}

const NPM_REGISTRY = "https://registry.npmjs.org/";

/**
 * The tarball the registry serves for one package version: `<registry><name>/-/<name without its
 * scope>-<version>.tgz`.
 */
const registryTarball = (name: string, version: string) => `${NPM_REGISTRY}${name}/-/${name.split("/").pop()}-${version}.tgz`;

/** The package name of a `packages` key: what follows the last `node_modules/` (`@scope/name` or `name`). */
function packageNameOf(key: string): string | null {
  const at = key.lastIndexOf("node_modules/");
  return at < 0 ? null : key.slice(at + "node_modules/".length) || null;
}

/**
 * A skipped package-lock.json is checked here instead: a `resolved` URL that points anywhere but the
 * npm registry can pull an arbitrary tarball. Anyone can publish to the registry, so a URL there must
 * also be the tarball of the very package and version the entry names (its key, or `name` for an
 * alias), and carry an `integrity`. Fails closed: anything it cannot read is an issue.
 */
export function lockfileRegistryIssues(lockText: string | null): string[] {
  if (lockText === null) return ["package-lock.json was deleted"];
  let lock: { lockfileVersion?: unknown; packages?: unknown; dependencies?: unknown };
  try {
    lock = JSON.parse(lockText) as typeof lock;
  } catch {
    return ["package-lock.json is not valid JSON"];
  }
  if (typeof lock.lockfileVersion !== "number" || lock.lockfileVersion < 2) return [`unsupported lockfileVersion ${String(lock.lockfileVersion)}`];
  if (!lock.packages || typeof lock.packages !== "object") return ["package-lock.json has no packages map"];
  const issues: string[] = [];
  const check = (name: string, entry: unknown) => {
    if (!entry || typeof entry !== "object") return;
    const resolved = (entry as { resolved?: unknown }).resolved;
    if (resolved !== undefined && (typeof resolved !== "string" || !resolved.startsWith(NPM_REGISTRY))) {
      issues.push(`${name || "(root)"} resolves to ${String(resolved)}`);
      return false;
    }
    return resolved !== undefined;
  };
  for (const [key, entry] of Object.entries(lock.packages as Record<string, unknown>)) {
    if (!check(key, entry)) continue;
    const { resolved, version, integrity, name } = entry as { resolved: string; version?: unknown; integrity?: unknown; name?: unknown };
    const pkg = typeof name === "string" ? name : packageNameOf(key);
    if (!pkg || typeof version !== "string" || resolved !== registryTarball(pkg, version)) {
      issues.push(`${key} resolves to ${resolved}, which is not the tarball of ${pkg ?? "(no package name)"}@${typeof version === "string" ? version : "(no version)"}`);
    } else if (typeof integrity !== "string" || !integrity) {
      issues.push(`${key} has no integrity`);
    }
  }
  // The legacy `dependencies` tree (still written next to `packages` in v2) is checked as well.
  const walk = (deps: unknown, prefix: string) => {
    if (!deps || typeof deps !== "object") return;
    for (const [name, entry] of Object.entries(deps as Record<string, unknown>)) {
      check(`${prefix}${name}`, entry);
      walk((entry as { dependencies?: unknown } | null)?.dependencies, `${prefix}${name} > `);
    }
  };
  walk(lock.dependencies, "dependencies: ");
  return issues;
}

/** Adds the lockfile check to the review: any foreign `resolved` URL blocks, as a critical finding. */
export function withLockfileFindings(review: ReviewVerdict, issues: readonly string[]): ReviewVerdict {
  if (!issues.length) return review;
  const listed = issues.slice(0, 20).map((i) => `- ${i}`).join("\n");
  const more = issues.length > 20 ? `\n- … and ${issues.length - 20} more` : "";
  return {
    verdict: review.verdict === "not_reviewed" ? "not_reviewed" : "request_changes",
    blockingIssues: review.blockingIssues + 1,
    summary: `${review.summary}\n\n**package-lock.json:** ${issues.length} problem(s) found by the registry check.`,
    comments: [...review.comments, { path: "package-lock.json", line: 1, severity: "critical", body: `The lockfile registry check failed:\n${listed}${more}` }],
  };
}

/** Lines of a text file (as editors and Read tools number them), without the empty element after a final newline. */
export function countLines(text: string): number {
  if (!text) return 0;
  const parts = text.split("\n").length;
  return text.endsWith("\n") ? parts - 1 : parts;
}

/**
 * A provider that could not review now (a rate limit, a used-up quota or usage limit): the batch goes
 * to the next provider of the review order and this one is skipped for a while
 * (src/core/provider-cooldowns.ts). `retryAfterMs`: how long, if the provider named it.
 */
export type Unavailable = { reason: string; retryAfterMs?: number };

/**
 * `provider`: the id of the provider whose answer this is (set by the review stage). `handedOver`:
 * the providers that could not review this batch before it, with why, first to last.
 */
export type BatchResult = {
  batch: Batch;
  review: ReviewVerdict;
  fullyRead: boolean;
  unavailable?: Unavailable;
  provider?: string;
  handedOver?: { provider: string; reason: string }[];
  /** The answer hit the provider's output limit (maxOutputTokens): asking again with the same limit would not help. */
  outputLimit?: boolean;
};

/**
 * One batch verdict from its attempts. Coverage adds up over attempts, so findings must too: any
 * requested change wins, every comment is kept. A retry that only read the missed lines can never
 * wash out what an earlier attempt found. What blocks is graded afterwards (gradeVerdict).
 */
export function mergeAttempts(attempts: readonly ReviewVerdict[]): ReviewVerdict {
  const real = attempts.filter((a) => a.verdict !== "not_reviewed");
  const verdict: ReviewVerdict["verdict"] = real.some((a) => a.verdict === "request_changes")
    ? "request_changes"
    : real.some((a) => a.verdict === "approve")
      ? "approve"
      : "not_reviewed";
  const seen = new Set<string>();
  const comments = attempts
    .flatMap((a) => a.comments)
    .filter((c) => {
      const key = `${c.path}:${c.line}:${c.severity}:${c.body}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    verdict,
    blockingIssues: Math.max(0, ...attempts.map((a) => a.blockingIssues)),
    summary: attempts.map((a) => a.summary).filter(Boolean).join("\n\n"),
    comments,
  };
}

/**
 * One verdict for the pull request: approve only when every batch was fully read and approved with
 * nothing blocking. A batch that was not fully read makes the whole review "not_reviewed".
 */
export function combineBatchResults(results: readonly BatchResult[], skipped: readonly string[]): ReviewVerdict {
  if (!results.length) {
    // Only lockfiles, mockups or binaries changed: nothing to read line by line, so a person decides.
    const summary = `Only generated or reference files changed (${skipped.length}): merge by hand after a look.`;
    return { verdict: "not_reviewed", blockingIssues: 0, summary, comments: [] };
  }
  const comments: ReviewComment[] = results.flatMap((r) => r.review.comments);
  const blockingIssues = results.reduce((sum, r) => sum + r.review.blockingIssues, 0);
  const unread = results.filter((r) => !r.fullyRead || r.review.verdict === "not_reviewed");
  const changes = results.some((r) => r.review.verdict === "request_changes") || blockingIssues > 0;
  const verdict: ReviewVerdict["verdict"] = unread.length ? "not_reviewed" : changes ? "request_changes" : "approve";
  const files = results.reduce((n, r) => n + r.batch.files.length, 0);
  if (verdict === "approve") {
    const summary = `Approved: ${files} files in ${results.length} batch${results.length === 1 ? "" : "es"}; every line of each batch diff was read.`;
    return { verdict, blockingIssues, summary, comments };
  }
  // Only what failed, and only enough to find it: the batches with their files and the start of
  // their summary, for the run details. The report on GitHub lists only the findings.
  const failing = results.filter((r) => !r.fullyRead || r.review.verdict !== "approve" || r.review.blockingIssues > 0);
  const summary = [
    unread.length ? `Not fully reviewed: batch ${unread.map((r) => r.batch.index).join(", ")}.` : "",
    ...failing.map((r) => `**Batch ${r.batch.index}** (${fileList(r.batch.files)}): ${brief(r.review.summary)}`),
  ]
    .filter(Boolean)
    .join("\n");
  return { verdict, blockingIssues, summary, comments };
}

const BRIEF_CHARS = 300;

/** The first line of a batch summary, cut at BRIEF_CHARS. */
function brief(text: string): string {
  const line = text.trim().split("\n").find((l) => l.trim()) ?? "";
  return line.length > BRIEF_CHARS ? `${line.slice(0, BRIEF_CHARS - 1)}…` : line;
}

/** At most three file names of a batch, and how many more. */
function fileList(files: readonly string[]): string {
  const shown = files.slice(0, 3).map((f) => `\`${f.replace(/`/g, "'")}\``).join(", ");
  return files.length > 3 ? `${shown} +${files.length - 3}` : shown;
}
