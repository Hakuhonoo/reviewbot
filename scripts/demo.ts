/**
 * The admin UI with example data, for screenshots and for trying the UI: `npm run demo`, then
 * http://localhost:8490 (password `admin`). Nothing reaches GitHub or an AI provider: the bot is a
 * stand-in that reports three running checks and a short queue, and the history is made up.
 *
 * REVIEWBOT_DEMO_DIR keeps the data between starts; by default it is a fresh temporary folder.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Admin } from "../src/admin.js";
import { KeyStore } from "../src/ai/keys.js";
import { DEFAULT_AI_PROVIDERS, DEFAULT_REVIEW_INSTRUCTIONS } from "../src/config/schema.js";
import { ConfigStore } from "../src/config/store.js";
import type { Bot } from "../src/core/bot.js";
import type { DatabaseServers } from "../src/core/databases.js";
import type { RunRecord, StageRun } from "../src/core/runs.js";
import { RunStore } from "../src/core/runs.js";
import { loadEnv, paths } from "../src/env.js";
import { shardStats } from "../src/core/shard-stats.js";
import { HelperStore } from "../src/helpers/store.js";
import { Updater } from "../src/updater/channel.js";
import { LoginLimiter, PasswordStore, Sessions } from "../src/web/auth.js";
import { startWebServer } from "../src/web/server.js";
import { TokenStore } from "../src/web/tokens.js";

const dir = process.env.REVIEWBOT_DEMO_DIR || mkdtempSync(path.join(os.tmpdir(), "reviewbot-demo-"));
const port = Number(process.env.REVIEWBOT_PORT || 8490);
const env = { ...loadEnv({}), dataDir: path.join(dir, "data"), workDir: path.join(dir, "work"), updaterDir: path.join(dir, "updater"), port, host: "127.0.0.1", version: "1.4.0-demo", dropPrivileges: false };
for (const d of [env.dataDir, env.workDir, env.updaterDir]) mkdirSync(d, { recursive: true });
const p = paths(env);

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.now();
const sha = (seed: string) => [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, "0").repeat(5);

// ---------- configuration ----------

const provider = DEFAULT_AI_PROVIDERS[0];
const command = (id: string, mode: "sync" | "async", steps: [string, string][], name?: string) => ({
  id,
  name,
  kind: "command" as const,
  mode,
  workspace: "shared" as const,
  steps: steps.map(([n, run]) => ({ name: n, run, timeoutMinutes: 20, env: {} })),
});
const review = (mode: "sync" | "async" = "async") => ({ id: "review", name: "AI review", kind: "ai-review" as const, mode, instructions: DEFAULT_REVIEW_INSTRUCTIONS });

const config = new ConfigStore(p.config);
config.replace({
  settings: {
    publicUrl: `http://localhost:${port}`,
    aiProviders: [...DEFAULT_AI_PROVIDERS, { id: "openai", name: "ChatGPT", kind: "openai", model: "gpt-5", baseUrl: "", maxOutputTokens: 8192 }],
    aiProviderOrder: [provider?.id ?? "openai"],
    updates: { enabled: true, tag: "", intervalMinutes: 5, maxWaitMinutes: 120, window: "02:00-06:00" },
  },
  repos: [
    {
      repo: "acme/storefront",
      env: { PORT: "${REVIEWBOT_PORT}", APP_URL: "http://localhost:${REVIEWBOT_PORT}" },
      // Databases per run, made and dropped by ReviewBot; the stages only see their variables.
      databases: [
        { id: "main", kind: "postgresql" as const, env: ["DATABASE_URL", "DIRECT_URL"] },
        { id: "analytics", kind: "postgresql" as const, env: ["ANALYTICS_DATABASE_URL"] },
      ],
      stages: [
        // Quick checks: stopped as soon as the AI review fails, so its report comes at once.
        { ...command("checks", "async", [["Install", "npm ci"], ["Lint", "npm run lint"], ["Typecheck", "npm run typecheck"], ["Unit tests", "npm test"]], "Checks"), stopIfOthersFail: true },
        review(),
        // End-to-end reseeds its database: it takes one of its own, so a rerun never meets the unit tests' data.
        { ...command("e2e", "sync", [["Install browsers", "npx playwright install chromium"], ["End-to-end", "npm run test:e2e"]], "End-to-end"), databases: { main: "own" as const } },
      ],
    },
    {
      repo: "acme/payments-api",
      // Its tests are split into shards, here and on a helper (src/core/shards.ts).
      stages: [
        {
          ...command("tests", "async", [["Install", "npm ci"], ["Migrations", "npm run db:migrate"], ["Tests", 'npx vitest run $(cat "$REVIEWBOT_SHARD_FILES") --reporter=junit --outputFile="$REVIEWBOT_SHARD_REPORT"']], "Tests"),
          split: { maxShards: 4, list: "npx vitest list --filesOnly", report: "test-results/junit-{shard}.xml" },
        },
        review(),
      ],
    },
    { repo: "acme/docs-site", merge: false, stages: [command("build", "async", [["Install", "npm ci"], ["Build", "npm run build"]], "Build"), review()] },
  ],
});
const keys = new KeyStore(p.aiKeys);
keys.set("openai", "sk-demo-not-a-real-key-0000");

// ---------- history ----------

const runs = new RunStore(p.runs, p.logs);
const people = ["mira.k", "tomas-dev", "ana-ops", "jlee", "priya.s"];
const verdict = (blocking: number, comments: number) => ({ batches: 2, batchesDone: 2, reviewing: [], lines: 1840, linesRead: 1840, files: 14, skippedFiles: 1, verdict: blocking ? "request_changes" : "approve", blocking, comments, posted: true });
/** Steps of a command stage: passed up to `failAt`, which failed, then skipped; all skipped for a stage that did not run. */
const steps = (names: string[], failAt = -1, ran = true) =>
  names.map((name, i) => ({ name, state: (!ran ? "skipped" : failAt === i ? "failure" : failAt >= 0 && i > failAt ? "skipped" : "success") as StageRun["state"] }));

type Spec = { repo: string; number: number; title: string; hoursAgo: number; minutes: number; status: RunRecord["status"]; outcome: string; stages: StageRun[]; attempt?: number };
const stage = (id: string, name: string, kind: string, mode: "sync" | "async", state: StageRun["state"], description: string, extra: Partial<StageRun> = {}): StageRun => ({ id, name, kind, mode, state, description, ...extra });
const storefront = (checks: StageRun["state"], rev: StageRun["state"], e2e: StageRun["state"], extra: { failStep?: number; blocking?: number } = {}) => [
  stage("checks", "Checks", "command", "async", checks, checks === "success" ? "Passed in 3 min" : checks === "cancelled" ? "Cancelled: review failed" : "Unit tests failed (exit 1)", {
    steps: steps(["Install", "Lint", "Typecheck", "Unit tests"], checks === "success" ? -1 : (extra.failStep ?? 3)).map((st) => (checks === "cancelled" && st.state === "failure" ? { ...st, state: "cancelled" as const } : st)),
  }),
  stage("review", "AI review", "ai-review", "async", rev, rev === "success" ? "Approved (2 batches)" : rev === "failure" ? `Changes requested · ${extra.blocking ?? 1} blocking` : rev === "error" ? "Review incomplete: batch 2 not fully read" : "Cancelled: checks failed", {
    review: rev === "error" ? { ...verdict(0, 0), linesRead: 900, verdict: "not_reviewed" } : rev === "skipped" ? undefined : verdict(rev === "failure" ? (extra.blocking ?? 1) : 0, rev === "failure" ? 3 : 1),
  }),
  stage("e2e", "End-to-end", "command", "sync", e2e, e2e === "success" ? "Passed in 6 min" : e2e === "skipped" ? "Not run: an earlier stage failed" : "End-to-end failed", { steps: steps(["Install browsers", "End-to-end"], e2e === "failure" ? 1 : -1, e2e !== "skipped") }),
];
const twoStage = (first: [string, string], s1: StageRun["state"], rev: StageRun["state"]) => [
  stage(first[0], first[1], "command", "async", s1, s1 === "success" ? "Passed in 2 min" : "Tests failed (exit 1)"),
  stage("review", "AI review", "ai-review", "async", rev, rev === "success" ? "Approved (1 batch)" : rev === "failure" ? "Changes requested · 2 blocking" : "Cancelled", { review: rev === "skipped" ? undefined : verdict(rev === "failure" ? 2 : 0, 2) }),
];
const gate = { stagesPassed: true, open: true, headUnchanged: true, noLabel: true, baseUnchanged: true };

const history: Spec[] = [
  { repo: "acme/storefront", number: 482, title: "Checkout: show delivery dates per item", hoursAgo: 0.6, minutes: 11, status: "merged", outcome: "Merged (merge)", stages: storefront("success", "success", "success") },
  { repo: "acme/payments-api", number: 219, title: "Retry webhook deliveries with backoff", hoursAgo: 1.4, minutes: 7, status: "failed", outcome: "AI review requested changes", stages: twoStage(["tests", "Tests"], "success", "failure"), attempt: 2 },
  { repo: "acme/storefront", number: 479, title: "Cart: keep coupons after login", hoursAgo: 2.2, minutes: 4, status: "failed", outcome: "Checks failed", stages: storefront("failure", "skipped", "skipped") },
  { repo: "acme/docs-site", number: 61, title: "Document the export API", hoursAgo: 3.1, minutes: 3, status: "passed", outcome: "Every stage passed; merging is off for this repository", stages: twoStage(["build", "Build"], "success", "success") },
  { repo: "acme/storefront", number: 476, title: "Upgrade Next.js to 15.4", hoursAgo: 4.5, minutes: 14, status: "error", outcome: "AI review could not read every line", stages: storefront("success", "error", "success") },
  { repo: "acme/payments-api", number: 217, title: "Idempotency keys for refunds", hoursAgo: 6, minutes: 8, status: "merged", outcome: "Merged (squash)", stages: twoStage(["tests", "Tests"], "success", "success") },
  { repo: "acme/storefront", number: 474, title: "Search: debounce suggestions", hoursAgo: 7.5, minutes: 10, status: "merged", outcome: "Merged (merge)", stages: storefront("success", "success", "success") },
  { repo: "acme/storefront", number: 471, title: "Fix price rounding in invoices", hoursAgo: 9, minutes: 2, status: "superseded", outcome: "A newer push replaced this check", stages: storefront("success", "skipped", "skipped") },
  { repo: "acme/payments-api", number: 214, title: "Add currency to payout export", hoursAgo: 12, minutes: 6, status: "merged", outcome: "Merged (squash)", stages: twoStage(["tests", "Tests"], "success", "success") },
  { repo: "acme/storefront", number: 468, title: "Product page: lazy-load reviews", hoursAgo: 15, minutes: 12, status: "merged", outcome: "Merged (merge)", stages: storefront("success", "success", "success") },
  { repo: "acme/storefront", number: 466, title: "Accessibility pass on the header", hoursAgo: 19, minutes: 10, status: "merged", outcome: "Merged (merge)", stages: storefront("success", "success", "success") },
  { repo: "acme/payments-api", number: 211, title: "Drop the legacy card table", hoursAgo: 22, minutes: 5, status: "failed", outcome: "Tests failed", stages: twoStage(["tests", "Tests"], "failure", "skipped") },
  { repo: "acme/payments-api", number: 219, title: "Retry webhook deliveries with backoff", hoursAgo: 2.6, minutes: 3, status: "failed", outcome: "Tests failed", stages: twoStage(["tests", "Tests"], "failure", "skipped") },
  { repo: "acme/storefront", number: 480, title: "Header: sticky mini cart", hoursAgo: 1.9, minutes: 2, status: "failed", outcome: "AI review requested changes; checks were stopped when it failed", stages: storefront("cancelled", "failure", "skipped", { failStep: 2, blocking: 2 }) },
];

// The six days before, for the activity map of the overview: busy working hours, quiet nights and
// weekends, and one afternoon when most checks failed. Made up from a fixed seed, so every start is alike.
{
  let seed = 20261213;
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const busy = (hour: number) => (hour < 7 ? 0.1 : hour < 9 ? 0.5 : hour < 13 ? 1 : hour < 14 ? 0.5 : hour < 20 ? 1 : 0.35);
  const titles = history.map((h) => h.title);
  let number = 300;
  for (let day = 1; day < 7; day++) {
    const date = new Date(now - day * 24 * HOUR);
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    for (let hour = 0; hour < 24; hour++) {
      const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, 20).getTime();
      const bad = day === 3 && (hour === 15 || hour === 16);
      const count = Math.floor(rand() * 4 * busy(hour) * (weekend ? 0.35 : 1) * 1.5) + (bad ? 4 : 0);
      for (let k = 0; k < count; k++) {
        const roll = rand();
        const status: RunRecord["status"] = roll < (bad ? 0.7 : 0.16) ? "failed" : roll < (bad ? 0.8 : 0.2) ? "conflict" : roll < (bad ? 0.82 : 0.23) ? "cancelled" : "merged";
        const repo = rand() < 0.6 ? "acme/storefront" : "acme/payments-api";
        history.push({
          repo, number: number++, title: titles[Math.floor(rand() * titles.length)], hoursAgo: (now - at - k * 7 * MIN) / HOUR, minutes: 3 + Math.floor(rand() * 9), status,
          outcome: { merged: "Merged (merge)", failed: "Checks failed", conflict: "Does not merge cleanly into main", cancelled: "Cancelled" }[status as string] ?? "",
          stages: status === "merged" ? storefront("success", "success", "success") : status === "failed" ? storefront("failure", "skipped", "skipped") : storefront("skipped", "skipped", "skipped"),
        });
      }
    }
  }
}

history.forEach((h, i) => {
  const startedAt = now - h.hoursAgo * HOUR;
  const head = sha(`${h.repo}${h.number}`);
  const run: RunRecord = {
    id: `demo-${String(i).padStart(2, "0")}-${h.repo.replace("/", "-")}-${h.number}`,
    repo: h.repo,
    number: h.number,
    sha: head,
    title: h.title,
    author: people[i % people.length],
    reason: i % 3 ? "webhook" : "catch-up scan",
    queuedAt: startedAt - 40_000,
    startedAt,
    finishedAt: startedAt + h.minutes * MIN,
    baseSha: sha(`base${i}`),
    mergeSha: sha(`merge${i}`),
    status: h.status,
    mergeMethod: h.status === "merged" ? "merge" : undefined,
    gate: { ...gate, stagesPassed: h.status === "merged" || h.status === "passed" },
    reportPosted: true,
    outcome: h.outcome,
    // Command stages got their room at once; every third run sent its first one to a helper (the Today strip of the Helpers page).
    stages: h.stages.map((s, k) => ({
      ...s, startedAt, finishedAt: startedAt + h.minutes * MIN,
      ...(s.kind === "command" && s.state !== "skipped" ? { slotAt: startedAt } : {}),
      ...(s.kind === "command" && k === 0 && i % 3 === 1 && s.state !== "skipped" ? { where: i % 2 ? { helperId: "a1b2c3d4e5f6", helper: "TANYPC" } : { helperId: "b2c3d4e5f6a1", helper: "laptop" } } : {}),
    })),
    attempt: h.attempt ?? 1,
  };
  runs.save(run);
  runs.appendLog(run.id, "job", `test merge of ${h.repo}#${h.number} (${head.slice(0, 7)}) onto main\n`);
});
// A check whose tests were split into shards: 1 here, 2 on a helper.
{
  const done = runs.get("demo-05-acme-payments-api-217")!;
  const t = done.stages[0];
  const at = t.startedAt!;
  const shard = (index: number, share: number, files: number, took: number, extra: object) => ({ index, state: "success" as const, description: `Passed ${files} files`, share, files, plannedMs: 5 * MIN + 40_000, startedAt: at, finishedAt: at + took, ...extra });
  t.finishedAt = at + 5 * MIN + 52_000;
  t.description = "Passed in 6 min (3 shards, 214 files)";
  // Planned by cores (src/core/shards.ts): here 6 cores with a stage keeping 3 busy, TANYPC 8.
  t.split = { files: 214, newFiles: 3, plannedMs: 5 * MIN + 40_000, unused: 1, medianMs: 18_000, places: [
    { where: "here", rooms: 2, factor: 1, setupMs: 50_000, sendMs: null, measured: 15, cores: 6, wants: 3, busy: 3, alpha: 1.15 },
    { where: "TANYPC", helperId: "a1b2c3d4e5f6", rooms: 2, factor: 0.55, setupMs: 85_000, sendMs: 40_000, measured: 8, cores: 8, wants: 4, busy: 0, alpha: 1.05 },
  ], layouts: [
    { counts: { here: 1, "helper:a1b2c3d4e5f6": 2 }, finishMs: 5 * MIN + 40_000, slowdown: { here: 1, "helper:a1b2c3d4e5f6": 1 }, chosen: true },
    { counts: { here: 2, "helper:a1b2c3d4e5f6": 2 }, finishMs: 5 * MIN + 41_000, slowdown: { here: 1.59, "helper:a1b2c3d4e5f6": 1 } },
    { counts: { here: 1, "helper:a1b2c3d4e5f6": 1 }, finishMs: 6 * MIN + 50_000, slowdown: { here: 1, "helper:a1b2c3d4e5f6": 1 } },
    { counts: { here: 2, "helper:a1b2c3d4e5f6": 1 }, finishMs: 7 * MIN + 5_000, slowdown: { here: 1.59, "helper:a1b2c3d4e5f6": 1 } },
    { counts: { here: 2, "helper:a1b2c3d4e5f6": 0 }, finishMs: 9 * MIN + 30_000, slowdown: { here: 1.59 } },
  ] };
  t.shards = [
    shard(1, 0.46, 98, 5 * MIN + 45_000, { slotAt: at, setupMs: 50_000, testsMs: 4 * MIN + 55_000, wanted: 6, cores: 6, cpus: 6, cpuMs: 14 * MIN }),
    shard(2, 0.27, 58, 5 * MIN + 52_000, { where: { helperId: "a1b2c3d4e5f6", helper: "TANYPC" }, sendMs: 40_000, setupMs: 85_000, testsMs: 3 * MIN + 40_000, wanted: 8, cores: 8, cpus: 4 }),
    shard(3, 0.27, 58, 5 * MIN + 40_000, { where: { helperId: "a1b2c3d4e5f6", helper: "TANYPC" }, sendMs: 55_000, setupMs: 80_000, testsMs: 3 * MIN + 25_000, wanted: 8, cores: 8, cpus: 4 }),
  ];
  runs.save(done);
}
runs.appendLog(
  "demo-02-acme-storefront-479",
  "checks",
  [
    "$ npm ci",
    "added 1184 packages in 38s",
    "$ npm test",
    " ✓ src/cart/totals.test.ts (12 tests)",
    " ✗ src/cart/coupons.test.ts > keeps the coupon after login",
    "   AssertionError: expected [] to deeply equal [ 'SPRING10' ]",
    " Tests  1 failed | 211 passed (212)",
    "exit code 1",
    "",
  ].join("\n")
);

// ---------- the running check ----------

const running: RunRecord = {
  id: "demo-live-acme-storefront-485",
  repo: "acme/storefront",
  number: 485,
  sha: sha("live485"),
  title: "Orders: export to CSV from the account page",
  author: "priya.s",
  reason: "webhook",
  queuedAt: now - 5 * MIN,
  startedAt: now - 4 * MIN,
  baseSha: sha("base-live"),
  mergeSha: sha("merge-live"),
  status: "running",
  outcome: "",
  databases: { names: ["rb_acme_storefront_pr485_main", "rb_acme_storefront_pr485_analytics"], state: "success", description: "Ready", startedAt: now - 4 * MIN, finishedAt: now - 4 * MIN + 9_000 },
  stages: [
    stage("checks", "Checks", "command", "async", "running", "Unit tests", { startedAt: now - 3 * MIN, steps: [{ name: "Install", state: "success" }, { name: "Lint", state: "success" }, { name: "Typecheck", state: "success" }, { name: "Unit tests", state: "running" }] }),
    // An incremental retry: the 3 batches that failed last time ran first, the other 7 run with the checks.
    stage("review", "AI review", "ai-review", "async", "running", "Claude is reviewing batches 6, 7 of 10", {
      firstPart: { startedAt: now - 4 * MIN + 9_000, finishedAt: now - 3 * MIN, batches: 3 },
      startedAt: now - 3 * MIN,
      review: { batches: 10, batchesDone: 5, earlier: 3, reviewing: [6, 7], lines: 7700, linesRead: 3900, files: 64, skippedFiles: 2 },
    }),
    stage("e2e", "End-to-end", "command", "sync", "pending", "Waiting for checks and AI review"),
  ],
};
running.attempt = 3;
runs.save(running);
const testLines = ["src/orders/export.test.ts", "src/orders/csv.test.ts", "src/account/page.test.ts", "src/cart/totals.test.ts", "src/search/suggest.test.ts", "src/i18n/dates.test.ts"];
let tick = 0;
setInterval(() => {
  const file = testLines[tick % testLines.length];
  runs.appendLog(running.id, "checks", ` ✓ ${file} (${3 + (tick % 9)} tests) ${40 + ((tick * 37) % 300)}ms\n`);
  runs.appendLog(running.id, "review", `  → Read ${path.join("/work/review", "485-batch-2.patch")} @${1 + ((tick * 120) % 800)}+120\n`);
  const r = running.stages[1].review!;
  r.linesRead = Math.min(r.lines - 200, r.linesRead + 12);
  runs.save(running);
  tick++;
}, 2000).unref();

// Two more checks at the same time (maxParallelRuns): another repository and another pull request.
const alsoRunning: RunRecord[] = [
  {
    id: "demo-live-acme-payments-api-220",
    repo: "acme/payments-api",
    number: 220,
    sha: sha("live220"),
    title: "Payouts: batch transfers per currency",
    author: "ana-ops",
    reason: "webhook",
    queuedAt: now - 3 * MIN,
    startedAt: now - 2 * MIN,
    baseSha: sha("base-pay"),
    mergeSha: sha("merge-pay"),
    status: "running",
    outcome: "",
    stages: [
      stage("tests", "Tests", "command", "sync", "running", "Shards: 0 of 3 passed, 3 running", {
        startedAt: now - 2 * MIN,
        split: { files: 214, newFiles: 3, plannedMs: 5 * MIN + 40_000, unused: 1, medianMs: 18_000, places: [
          { where: "here", rooms: 2, factor: 1, setupMs: 50_000, sendMs: null, measured: 15 },
          { where: "TANYPC", helperId: "a1b2c3d4e5f6", rooms: 2, factor: 0.55, setupMs: 85_000, sendMs: 40_000, measured: 8 },
        ] },
        shards: [
          { index: 1, state: "running", description: "Tests", share: 0.46, files: 98, plannedMs: 5 * MIN + 40_000, startedAt: now - 2 * MIN, slotAt: now - 2 * MIN, setupMs: 50_000,
            steps: [{ name: "Install", state: "success", startedAt: now - 2 * MIN, finishedAt: now - 2 * MIN + 30_000 }, { name: "Migrations", state: "success", startedAt: now - 2 * MIN + 30_000, finishedAt: now - 70_000 }, { name: "Tests", state: "running", startedAt: now - 70_000 }] },
          { index: 2, state: "running", description: "Running on TANYPC", share: 0.27, files: 58, plannedMs: 5 * MIN + 40_000, startedAt: now - 2 * MIN, where: { helperId: "a1b2c3d4e5f6", helper: "TANYPC" },
            steps: [{ name: "Install", state: "success", startedAt: now - 2 * MIN + 40_000, finishedAt: now - 60_000 }, { name: "Migrations", state: "running", startedAt: now - 60_000 }, { name: "Tests", state: "pending" }] },
          { index: 3, state: "running", description: "Sending to TANYPC · 96 of 130 MB", share: 0.27, files: 58, plannedMs: 5 * MIN + 40_000, startedAt: now - 2 * MIN, where: { helperId: "a1b2c3d4e5f6", helper: "TANYPC" },
            steps: [{ name: "Install", state: "pending" }, { name: "Migrations", state: "pending" }, { name: "Tests", state: "pending" }] },
        ],
      }),
      stage("review", "AI review", "ai-review", "sync", "pending", "Waiting for tests"),
    ],
  },
  {
    id: "demo-live-acme-storefront-487",
    repo: "acme/storefront",
    number: 487,
    sha: sha("live487"),
    title: "Header: sticky on mobile",
    author: "jlee",
    reason: "webhook",
    queuedAt: now - 1 * MIN,
    startedAt: now - 40_000,
    status: "running",
    outcome: "",
    stages: [
      stage("checks", "Checks", "command", "async", "running", "Install", { startedAt: now - 30_000, steps: [{ name: "Install", state: "running" }, { name: "Lint", state: "pending" }] }),
      stage("review", "AI review", "ai-review", "async", "running", "Reviewing batch 1/1", { startedAt: now - 30_000, review: { batches: 1, batchesDone: 0, reviewing: [1], lines: 180, linesRead: 40, files: 3, skippedFiles: 0 } }),
      stage("e2e", "End-to-end", "command", "sync", "pending", "Waiting for checks and AI review"),
    ],
  },
];
// Two split stages of one group, planned together (src/core/shards.ts planGroup): the longer one gets more places.
{
  const at = now - 70_000;
  const hereOnly = (rooms: number, wants: number) => [{ where: "here", rooms, factor: 1, setupMs: 41_000, sendMs: null, measured: 15, cores: 6, wants, busy: 0, alpha: 1 }];
  const groupPlan = {
    stages: ["integration", "e2e"],
    plannedMs: 6 * MIN + 53_000,
    layouts: [
      { counts: { integration: { here: 1 }, e2e: { here: 3 } }, finishMs: 6 * MIN + 53_000, ends: { integration: 6 * MIN + 53_000, e2e: 5 * MIN + 46_000 }, chosen: true as const },
      { counts: { integration: { here: 1 }, e2e: { here: 2 } }, finishMs: 8 * MIN + 14_000, ends: { integration: 6 * MIN + 53_000, e2e: 8 * MIN + 14_000 } },
      { counts: { integration: { here: 2 }, e2e: { here: 2 } }, finishMs: 8 * MIN + 14_000, ends: { integration: 3 * MIN + 47_000, e2e: 8 * MIN + 14_000 } },
      { counts: { integration: { here: 3 }, e2e: { here: 1 } }, finishMs: 15 * MIN + 37_000, ends: { integration: 2 * MIN + 45_000, e2e: 15 * MIN + 37_000 } },
    ],
  };
  const steps = (seedFrom: number) => [
    { name: "Apply migrations", state: "success" as const, startedAt: at + 2_000, finishedAt: at + 9_000 },
    { name: "Seed", state: "success" as const, startedAt: at + 9_000, finishedAt: seedFrom },
    { name: "Tests", state: "running" as const, startedAt: seedFrom },
  ];
  const shard = (index: number, share: number, files: number, plannedMs: number) => ({ index, state: "running" as const, description: "Running: Tests (3/3)", share, files, plannedMs, startedAt: at + 2_000, slotAt: at + 2_000, cpus: 1, steps: steps(at + 40_000) });
  const grouped: RunRecord = {
    id: "demo-live-acme-payments-api-222",
    repo: "acme/payments-api",
    number: 222,
    sha: sha("live222"),
    title: "Ledger: reconcile payouts nightly",
    author: "tomas-dev",
    reason: "webhook",
    queuedAt: now - 4 * MIN,
    startedAt: now - 3 * MIN,
    baseSha: sha("base-222"),
    mergeSha: sha("merge-222"),
    status: "running",
    outcome: "",
    stages: [
      stage("build", "Build", "command", "sync", "success", "Passed in 1 min", { group: 1, startedAt: now - 3 * MIN, finishedAt: at - 1_000 }),
      stage("integration", "Vitest integration", "command", "async", "running", "Shards: 0 of 1 passed, 1 running", {
        group: 2,
        startedAt: at,
        split: { files: 242, newFiles: 0, plannedMs: 6 * MIN + 53_000, unused: 0, medianMs: 720, places: hereOnly(4, 0.64), layouts: [{ counts: { here: 1 }, finishMs: 6 * MIN + 53_000, slowdown: { here: 1 }, chosen: true }], group: groupPlan },
        shards: [shard(1, 1, 242, 6 * MIN + 53_000)],
      }),
      stage("e2e", "Playwright", "command", "async", "running", "Shards: 0 of 3 passed, 3 running", {
        group: 2,
        startedAt: at,
        split: { files: 104, newFiles: 0, plannedMs: 5 * MIN + 46_000, unused: 0, medianMs: 6_143, places: hereOnly(4, 0.82), layouts: [{ counts: { here: 3 }, finishMs: 5 * MIN + 46_000, slowdown: { here: 1 }, chosen: true }], group: groupPlan },
        shards: [shard(1, 0.33, 35, 5 * MIN + 46_000), shard(2, 0.33, 35, 5 * MIN + 46_000), shard(3, 0.34, 34, 5 * MIN + 46_000)],
      }),
    ],
  };
  alsoRunning.push(grouped);
}
for (const r of alsoRunning) runs.save({ ...r, attempt: runs.nextAttempt(r.repo, r.number) });
setInterval(() => runs.appendLog(alsoRunning[0].id, "tests--1", ` ✓ src/payouts/batch.test.ts (${3 + (tick % 5)} tests)
`), 2000).unref();
runs.appendLog(alsoRunning[0].id, "tests", "$ npx vitest list --filesOnly\n214 test files\nsplit into 3 shards, planned to end together in ~340 s: 1: here 46% (98 files), 2: TANYPC 27% (58 files), 3: TANYPC 27% (58 files)\n");

// What the split stage learned so far (the stage editor shows it).
writeFileSync(p.shardStats, JSON.stringify({
  "acme/payments-api/tests": {
    quiet: true,
    files: Object.fromEntries(Array.from({ length: 211 }, (_, i) => [`src/test-${i}.test.ts`, 2_000 + ((i * 7919) % 30_000)])),
    places: {
      here: { setupMs: [50_000, 48_000, 52_000], sendMs: [], factor: [], wants: [3, 2.9, 3.1],
        points: [[1.5, 1.6], [2, 2.1], [2.25, 2.5], [2.25, 2.4], [1.67, 1.75], [2.5, 2.8], [1.17, 1.2], [0.83, 1.02], [1.5, 1.55], [1, 1.05], [1.33, 1.4]] },
      "helper:a1b2c3d4e5f6": { setupMs: [85_000, 82_000], sendMs: [40_000, 42_000], factor: [0.55, 0.56], wants: [2.6, 2.7],
        points: [[1, 1.04], [1.3, 1.35], [0.65, 1], [1, 1.08]] },
    },
  },
}));
shardStats.load(p.shardStats);

// A helper, online, with resources set from the admin UI (Helpers → Resources).
const helperInfo = { system: "Windows 11 · WSL2", arch: "x64", cpus: 8, memoryMb: 12_288, hostCpus: 12, hostMemoryMb: 16_384 };
writeFileSync(path.join(env.dataDir, "helpers.json"), JSON.stringify({ helpers: [
  { id: "a1b2c3d4e5f6", name: "TANYPC", tokenHash: "0".repeat(64), createdAt: new Date(now - 5 * 24 * HOUR).toISOString(), paused: false, external: false, version: env.version, info: helperInfo, lastSeenAt: new Date(now).toISOString(),
    resources: { cpus: 8, memoryMb: 12_288, capacity: null, databaseMemoryMb: 1024 } },
  { id: "b2c3d4e5f6a1", name: "laptop", tokenHash: "1".repeat(64), createdAt: new Date(now - 4 * 24 * HOUR).toISOString(), paused: false, external: false, version: env.version, info: { system: "Ubuntu 24.04", arch: "x64", cpus: 4, memoryMb: 8192 }, lastSeenAt: new Date(now - 3 * HOUR).toISOString() },
] }));
// When they were online (helpers-online.json): TANYPC since this morning with a break at lunch, the laptop for a while.
writeFileSync(path.join(env.dataDir, "helpers-online.json"), JSON.stringify({ from: now - 3 * 24 * HOUR, helpers: {
  a1b2c3d4e5f6: [{ from: now - 30 * HOUR, to: now - 15 * HOUR }, { from: now - 9.5 * HOUR, to: now - 5.2 * HOUR }, { from: now - 4.6 * HOUR }],
  b2c3d4e5f6a1: [{ from: now - 13 * HOUR, to: now - 3 * HOUR }],
} }));
const helperStore = new HelperStore(path.join(env.dataDir, "helpers.json"));
const helperBeat = () => helperStore.heartbeat("a1b2c3d4e5f6", { state: "ready", version: env.version, info: helperInfo, update: "" }, "192.168.1.101");
helperBeat();
setInterval(helperBeat, 10_000).unref();

// ---------- the bot and the updater ----------

const waiting = [
  { repo: "acme/payments-api", number: 221, sha: sha("w221"), reason: "webhook", title: "Partial refunds for split payments", author: "ana-ops" },
  { repo: "acme/storefront", number: 486, sha: sha("w486"), reason: "webhook", title: "Wishlist: share by link", author: "jlee" },
  { repo: "acme/docs-site", number: 62, sha: sha("w62"), reason: "webhook", title: "Changelog for 3.2", author: "mk" },
];
const bot = Object.assign(new EventEmitter(), {
  status: () => ({
    version: env.version,
    paused: config.get().settings.paused,
    maxParallelRuns: config.get().settings.maxParallelRuns,
    running: [running, ...alsoRunning].slice(0, config.get().settings.maxParallelRuns).map((r) => ({ repo: r.repo, number: r.number, sha: r.sha, reason: r.reason, queuedAt: r.queuedAt, runId: r.id, title: r.title, author: r.author })),
    waiting,
    forwarders: config.get().repos.map((r) => ({ repo: r.repo, up: true, since: now - 3 * HOUR })),
  }),
  rerun: async (repo: string, n: number) => `Demo: ${repo}#${n} would be queued again`,
  cancel: (repo: string, n: number) => `Demo: the check of ${repo}#${n} would stop`,
  move: (repo: string, n: number, position: number) => {
    const from = waiting.findIndex((j) => j.repo === repo && j.number === n);
    if (from < 0) return `#${n} is not in the queue`;
    const [job] = waiting.splice(from, 1);
    const at = Math.max(0, Math.min(waiting.length, position - 1));
    waiting.splice(at, 0, job);
    return `#${n} is now ${at + 1} of ${waiting.length} in the queue`;
  },
  offer: () => false,
  shutdown: async () => undefined,
}) as unknown as Bot;

// As the real bot: a settings change (paused, maxParallelRuns) reaches the open pages at once.
config.on("change", () => bot.emit("queue"));

const updater = new Updater(env.updaterDir, config);
updater.start(false);
const image = (id: string, version: string) => ({ id: `sha256:${id.repeat(8)}`, version });
const status = () => ({
  updatedAt: new Date().toISOString(),
  image: "ghcr.io/hakuhonoo/reviewbot:latest",
  state: "waiting-window",
  current: image("1a2b3c4d", env.version.replace("-demo", "")),
  latest: image("5e6f7a8b", "1.5.0"),
  lastCheckAt: new Date(now - 3 * MIN).toISOString(),
  lastCheckOk: true,
  waitingSince: "",
  deadline: "",
  lastError: "",
  handled: "",
});
const log = [
  [26 * HOUR, "info", "watching ghcr.io/hakuhonoo/reviewbot:latest for container reviewbot, every 5 min"],
  [25 * HOUR, "info", "new image 1.4.0 for ghcr.io/hakuhonoo/reviewbot:latest"],
  [24.9 * HOUR, "info", "replacing reviewbot with ghcr.io/hakuhonoo/reviewbot:latest"],
  [24.8 * HOUR, "ok", "updated to 1.4.0"],
  [24.8 * HOUR, "ok", "the updater now runs 1.4.0"],
  [24.7 * HOUR, "info", "removed the old image 0c1d2e3f4a5b"],
  [3 * MIN, "info", "new image 1.5.0 for ghcr.io/hakuhonoo/reviewbot:latest"],
];
writeFileSync(path.join(env.updaterDir, "log.jsonl"), log.map(([ago, level, text]) => JSON.stringify({ at: new Date(now - (ago as number)).toISOString(), level, text })).join("\n") + "\n");
const beat = () => writeFileSync(path.join(env.updaterDir, "status.json"), JSON.stringify(status()));
beat();
setInterval(beat, 5000).unref();

// ---------- the web server ----------

// A stand-in for the database servers: PostgreSQL runs with this run's databases on it.
const databases = Object.assign(new EventEmitter(), {
  views: () => [
    { kind: "postgresql", label: "PostgreSQL", version: "16", state: "running", step: "", error: "", imageSize: 92_000_000, databases: running.databases!.names, ...config.get().settings.databases.postgresql },
  ],
  stopNow: () => {
    throw new Error("Demo: PostgreSQL is in use by the running check");
  },
}) as unknown as DatabaseServers;
const admin = new Admin(config, bot, runs, keys, updater, databases, async (_repo, _ref, file) =>
  ({
    "prisma/schema.prisma": `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
  directUrl = env("DIRECT_URL")
}`,
    ".env.example": `DATABASE_URL=postgresql://localhost/shop
ANALYTICS_DATABASE_URL=postgresql://localhost/analytics
REDIS_URL=redis://localhost:6379`,
  })[file] ?? null
);
admin.attachHelpers(helperStore, { fingerprint: "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01", port: 8481, publicPort: 8481, version: env.version, image: "ghcr.io/hakuhonoo/reviewbot:latest" });
const passwords = new PasswordStore(p.password);
startWebServer({ env, admin, passwords, sessions: new Sessions(passwords), limiter: new LoginLimiter(), tokens: new TokenStore(p.tokens) });
console.log(`ReviewBot demo on http://localhost:${port} (password admin), data in ${dir}`);
setInterval(() => undefined, HOUR);
