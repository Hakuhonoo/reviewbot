import { describe, expect, it, vi } from "vitest";
import { getStatuses, lastOwnReport, lastReport, latestStatuses, setStatus } from "../src/core/github.js";
import { needsRun } from "../src/core/decisions.js";
import { runOk } from "../src/core/run.js";
import { formatMarker } from "../src/core/retry.js";

vi.mock("../src/core/run.js", () => ({ runOk: vi.fn(), run: vi.fn() }));

describe("ReviewBot's last report on a pull request", () => {
  const marker = (stage: string) => formatMarker({ workflow: "0123456789ab", failed: [{ stage }] });
  const review = (login: string, body: string) => ({ user: { login }, body });

  it("is its account's last review with the marker, whoever reviewed after it", () => {
    const reviews = [
      review("bot", `### ReviewBot: Not merged\n\n${marker("old")}`),
      review("bot", `### ReviewBot: Not merged\n\n${marker("unit")}`),
      review("alice", `Looks off\n\n${marker("forged")}`),
      review("some-ai[bot]", "### ReviewBot: a look-alike report"),
      review("bot", "A comment the owner of the account wrote by hand"),
    ];
    expect(lastOwnReport(reviews, "bot")).toContain(`{"s":"unit"}`);
  });

  it("none: no report of its own yet", () => {
    expect(lastOwnReport([review("alice", marker("unit")), { user: null, body: null }], "bot")).toBeNull();
  });
});

describe("reading a pull request's reviews", () => {
  it("keeps all of gh's answer: a long pull request's reports are far over the 200 KB a command keeps", async () => {
    const body = (n: number) => `### ReviewBot: Not merged

${"x".repeat(60_000)} ${n}

${formatMarker({ workflow: "0123456789ab", failed: [{ stage: `s${n}` }] })}`;
    const reviews = Array.from({ length: 10 }, (_, i) => ({ user: { login: "bot" }, body: body(i) }));
    vi.mocked(runOk).mockImplementation(async (_command, args, options) => {
      if (args[0] === "api" && args[1] === "user") return JSON.stringify({ login: "bot" });
      const text = JSON.stringify([reviews]);
      return options?.keepAll ? text : text.slice(-200_000);
    });
    expect(await lastReport("acme/app", 18)).toContain(`{"s":"s9"}`);
  });
});

describe("the statuses of a commit", () => {
  it("reads the combined status, every page: an early stage's final status is found behind 100 progress statuses", async () => {
    vi.mocked(runOk).mockImplementation(async (_command, args, options) => {
      // The combined status: the latest status per context, in pages.
      expect(args).toContain("repos/acme/app/commits/abc/status?per_page=100");
      expect(args).toContain("--paginate");
      expect(options?.timeoutMs).toBeGreaterThan(0);
      return JSON.stringify([{ statuses: [{ context: "reviewbot/review", state: "success" }] }, { statuses: [{ context: "reviewbot/lint", state: "success" }] }]);
    });
    const latest = await getStatuses("acme/app", "abc");
    expect(latest.get("reviewbot/lint")).toBe("success");
    expect(needsRun(latest, ["lint", "review"])).toBe(false);
    // Taken as they come, a context seen twice keeps its first (latest) state.
    expect(latestStatuses([{ statuses: [{ context: "a", state: "failure" }] }, { statuses: [{ context: "a", state: "pending" }] }]).get("a")).toBe("failure");
  });

  it("posts a status with a time limit: a hanging gh call does not hold a stage step", async () => {
    vi.mocked(runOk).mockResolvedValue("");
    await setStatus("acme/app", "abc", "reviewbot/lint", "pending", "Running");
    expect(vi.mocked(runOk).mock.calls.at(-1)?.[2]?.timeoutMs).toBeGreaterThan(0);
  });
});
