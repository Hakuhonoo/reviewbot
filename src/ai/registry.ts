import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AiProvider } from "../config/schema.js";
import { apiFetch } from "./http.js";
import type { AiProviderModule, ApiRequest, Completion, Fetch } from "./provider.js";

/**
 * The installed AI providers: every folder of src/ai/providers/ (see provider.ts). They are found
 * once, when this module loads, so the configuration schema already knows them.
 */

const KIND = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROVIDERS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "providers");

function check(module: unknown, folder: string): AiProviderModule {
  const p = module as Partial<AiProviderModule> | undefined;
  const fail = (why: string) => new Error(`AI provider folder "${folder}": ${why}`);
  if (!p || typeof p !== "object") throw fail("its index must export `provider`");
  if (p.kind !== folder) throw fail(`its kind must be the folder name (found ${JSON.stringify(p.kind)})`);
  if (!KIND.test(folder)) throw fail("the folder name must be lowercase letters, digits and dashes");
  for (const key of ["label", "description", "defaultModel", "keyHint"] as const) if (typeof p[key] !== "string" || !p[key]) throw fail(`${key} is missing`);
  if (typeof p.order !== "number") throw fail("order is missing");
  if (!(typeof p.complete === "function") === !(typeof p.tools === "function")) throw fail("it must have exactly one of complete (an HTTP API) or tools (its own reviewer)");
  return p as AiProviderModule;
}

/** Loads every provider folder of `dir`; a folder that is not a valid provider stops the start. */
export async function discoverProviders(dir: string): Promise<AiProviderModule[]> {
  let folders: string[];
  try {
    folders = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"))
      .map((e) => e.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const found: AiProviderModule[] = [];
  for (const folder of folders) {
    // index.js once built; index.ts when run from the sources (tests, development).
    const file = ["index.js", "index.ts"].map((f) => path.join(dir, folder, f)).find((f) => existsSync(f));
    if (!file) throw new Error(`AI provider folder "${folder}" has no index`);
    const loaded = (await import(pathToFileURL(file).href)) as { provider?: unknown };
    found.push(check(loaded.provider, folder));
  }
  return found.sort((a, b) => a.order - b.order || a.kind.localeCompare(b.kind));
}

const installed: AiProviderModule[] = await discoverProviders(PROVIDERS_DIR);
export const PROVIDERS: readonly AiProviderModule[] = installed;

/** Adds a provider module that is not a folder (tests use a fake HTTP API this way). */
export function installProvider(module: AiProviderModule): void {
  if (providerModule(module.kind)) throw new Error(`AI provider kind "${module.kind}" is installed already`);
  installed.push(check(module, module.kind));
  installed.sort((a, b) => a.order - b.order || a.kind.localeCompare(b.kind));
}

export function providerModule(kind: string): AiProviderModule | undefined {
  return PROVIDERS.find((p) => p.kind === kind);
}

/** The configured providers of a fresh installation: the first installed provider that offers itself. */
export function starterProviders(modules: readonly AiProviderModule[] = PROVIDERS): AiProvider[] {
  const first = modules.find((p) => p.starter);
  return first?.starter ? [{ ...first.starter, kind: first.kind, baseUrl: "", maxOutputTokens: 8192, reasoning: first.starter.reasoning ?? "" }] : [];
}

/** Secret env vars of the installed providers (redacted from everything ReviewBot posts). */
export function providerSecretEnv(): string[] {
  return PROVIDERS.flatMap((p) => p.secretEnv ?? []);
}

/** What the UI and MCP show about each installed kind (no functions). */
export function providerKinds() {
  return PROVIDERS.map((p) => ({
    kind: p.kind,
    label: p.label,
    description: p.description,
    defaultModel: p.defaultModel,
    address: p.address,
    needsKey: p.needsKey,
    keyHint: p.keyHint,
    maxOutputTokens: p.maxOutputTokens,
    reasoning: p.reasoning ?? [],
    ownTools: !!p.tools,
  }));
}

/** One request to an HTTP API provider, by default with apiFetch (no 5-minute cut of a slow answer). */
export async function complete(request: ApiRequest, fetchImpl: Fetch = apiFetch): Promise<Completion> {
  const module = providerModule(request.provider.kind);
  if (!module?.complete) throw new Error(`${request.provider.kind} is not an installed HTTP API provider`);
  return module.complete(request, fetchImpl);
}
