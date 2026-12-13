import http from "node:http";
import https from "node:https";
import type { Fetch } from "./provider.js";

/**
 * The HTTP client of the API providers. Node's own fetch (undici) gives up when a server sends no
 * headers for 5 minutes (and no body data for 5 minutes): a model that writes its whole answer
 * before replying (a local model on a large batch, high reasoning) is cut off long before the
 * stage's `timeoutMinutes`, every time. This client has no timeouts of its own: the request's signal
 * (the stage's timeout, a cancel) is the only thing that ends it.
 */
export const apiFetch: Fetch = async (url, init) => {
  // A 307/308 keeps the method and the body (as fetch follows it), a few hops at most, and only to
  // the same host: the request carries the provider's key, which never goes anywhere else.
  for (let hop = 0, target = url; ; hop++) {
    const res = await send(target, init);
    const location = res.headers?.get("location");
    if (!(res.status === 307 || res.status === 308) || !location || hop >= 5) return res;
    const next = new URL(location, target);
    if (next.hostname !== new URL(url).hostname) return res;
    target = next.toString();
  }
};

type Response = Awaited<ReturnType<Fetch>>;

function send(url: string, init: Parameters<Fetch>[1]): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (init.signal?.aborted) {
      reject(abortError(init.signal));
      return;
    }
    const target = new URL(url);
    const client = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
    if (!client) {
      reject(new Error(`unsupported address ${target.protocol}`));
      return;
    }
    const body = Buffer.from(init.body);
    // identity: the body is read as it comes, nothing decompresses it.
    const request = client.request(target, { method: init.method, headers: { ...init.headers, "accept-encoding": "identity", "content-length": String(body.length) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", fail);
      response.on("end", () => {
        init.signal?.removeEventListener("abort", onAbort);
        const text = Buffer.concat(chunks).toString("utf8");
        const status = response.statusCode ?? 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => text,
          headers: {
            get: (name: string) => {
              const value = response.headers[name.toLowerCase()];
              return value === undefined ? null : Array.isArray(value) ? value.join(", ") : value;
            },
          },
        });
      });
    });
    // No idle timeout: only the signal ends a request.
    request.setTimeout(0);
    function fail(error: Error) {
      init.signal?.removeEventListener("abort", onAbort);
      reject(error);
    }
    function onAbort() {
      request.destroy(abortError(init.signal!));
    }
    init.signal?.addEventListener("abort", onAbort, { once: true });
    request.on("error", fail);
    request.end(body);
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("The request was aborted");
}
