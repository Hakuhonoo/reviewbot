import type { AiProvider, ReviewStage } from "../config/schema.js";
import type { Batch, BatchResult } from "../stages/review/plan.js";
import type { StageContext } from "../stages/types.js";

/**
 * An AI provider is a folder in src/ai/providers/ whose index exports `provider` (an
 * AiProviderModule). ReviewBot finds every such folder when it starts (src/ai/registry.ts): adding
 * a folder adds the provider to the settings, the UI, MCP and the review stage; removing it removes
 * the provider. Nothing else names a provider.
 *
 * A provider reviews in one of two ways:
 * - `complete`: an HTTP API. ReviewBot sends each batch of the diff in the request and proves with
 *   checkpoint tokens that all of it reached the model (src/stages/review/api-review.ts).
 * - `tools`: a reviewer with tools of its own (a CLI that reads the diff itself). It must prove its
 *   own coverage; a batch it did not fully read is `fullyRead: false` and nothing merges.
 *
 * A folder may also hold `install.sh` (run when the image is built, e.g. to install a CLI) and its
 * own `*.test.ts`.
 *
 * Keep index.ts light: it is loaded at start, before the configuration. Load heavy parts (the
 * review of a tool provider) lazily from `tools`.
 */

export type Completion = { text: string; complete: boolean; finishReason: string };

export type ApiRequest = {
  provider: AiProvider;
  /** Empty for providers that need none (a local server). */
  key?: string;
  model: string;
  system: string;
  user: string;
  signal?: AbortSignal;
};

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

/** One batch for a provider with its own tools. */
export type ToolReviewInput = {
  ctx: StageContext;
  stage: ReviewStage;
  provider: AiProvider;
  /** The provider's stored key, if any. */
  key?: string;
  model: string;
  /** Where the batch diffs and files.txt are. */
  changeDir: string;
  batches: number;
  batch: Batch & { patch: string; lines: number };
};

export type ToolReviewer = {
  /** Called once per review, after the batch files are written (e.g. to hand them to the reviewer's user). */
  prepare?: (ctx: StageContext, changeDir: string) => void;
  reviewBatch: (input: ToolReviewInput) => Promise<BatchResult>;
};

export type AiProviderModule = {
  /** Stored in the configuration as the provider's `kind`; must equal the folder name. */
  kind: string;
  /** Shown in the UI, e.g. "Google Gemini". */
  label: string;
  /** Position in lists (lower first). */
  order: number;
  /** One sentence for the UI and MCP: what it is and what it needs. */
  description: string;
  /** Placeholder model for a new provider of this kind. */
  defaultModel: string;
  /** The preset address; `required`: the provider needs one (no preset); `none`: it has no address. */
  address: { preset: string } | "required" | "none";
  /** Without a stored key the review does not run. */
  needsKey: boolean;
  /** What key goes in the settings, shown under the key field. */
  keyHint: string;
  /** The answer size limit applies (API providers). */
  maxOutputTokens: boolean;
  /** Container env vars with secrets this provider reads: redacted from everything ReviewBot posts. */
  secretEnv?: readonly string[];
  /**
   * Offered on a fresh installation: the installed provider with the lowest `order` that has this
   * becomes the configured default.
   */
  starter?: { id: string; name: string; model: string };
  /** Older configurations this provider takes over (field names of earlier ReviewBot versions). */
  legacy?: {
    /** `settings.reviewModel` (before providers existed) becomes this provider with that model. */
    reviewModel?: boolean;
    /** Stage kinds that are read as `ai-review`. */
    stageKinds?: readonly string[];
  };
  complete?: (request: ApiRequest, fetchImpl: Fetch) => Promise<Completion>;
  tools?: () => Promise<ToolReviewer>;
};

/** Error text from an API, short and without the request (which carries the key in a header only). */
export async function apiFailure(res: { status: number; text: () => Promise<string> }, name: string): Promise<Error> {
  const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
  return new Error(`${name} answered HTTP ${res.status}${body ? `: ${body}` : ""}`);
}

/** The provider's address: its own, or the preset of its kind. */
export function addressOf(provider: AiProvider, module: Pick<AiProviderModule, "address"> | undefined): string {
  const preset = module && typeof module.address === "object" ? module.address.preset : "";
  return (provider.baseUrl || preset).replace(/\/+$/, "");
}

/** The JSON object in a model's answer: the whole text, or the first {...} in it (some wrap it in prose or a code fence). */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}
