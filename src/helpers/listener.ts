import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { errorMessage, log } from "../util.js";
import { LoginLimiter } from "../web/auth.js";
import { createReadStream, statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { HELPER_API, heartbeatSchema, jobEventsSchema, pairRequestSchema, workRequestSchema, type ComingStage, type HeartbeatResponse } from "./protocol.js";
import type { HelperPool } from "./pool.js";
import type { HelperStore } from "./store.js";
import type { HelperTls } from "./tls.js";

/**
 * The helper port: TLS (src/helpers/tls.ts), only the helper API, nothing of the admin UI or MCP.
 * Pairing takes a one-time code (failed attempts are limited per address and overall, like logins);
 * everything else takes the helper's bearer token.
 */

export type ListenerDeps = {
  store: HelperStore;
  tls: HelperTls;
  /** This ReviewBot's version and image (without tag): what every helper must run. */
  version: string;
  image: string;
  /** Helpers are off in the settings: they are told they are paused. */
  enabled: () => boolean;
  limiter?: LoginLimiter;
  /** The stages handed to helpers (src/helpers/pool.ts); without it helpers only pair and report. */
  pool?: HelperPool;
  /** A download of a job's file took this long (the helper's rate). */
  measured?: (helperId: string, bytes: number, ms: number) => void;
  /** A helper reported this version (src/helpers/version-check.ts: another one makes ReviewBot check for an update). */
  versionSeen?: (version: string) => void;
  /** The stages on their way to a helper (packed for it now), told in its heartbeat answer. */
  coming?: (helperId: string) => ComingStage[];
};

const MAX_BODY = 64 * 1024;
/** How often a job whose file is being sent is kept alive, and how long a send may make no progress. */
const TOUCH_MS = 10_000;
const SEND_STALL_MS = 60_000;

function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The request handler, apart from the server so tests can call it over plain HTTP. */
export function helperHandler(deps: ListenerDeps) {
  const limiter = deps.limiter ?? new LoginLimiter(10, 15 * 60_000, 100);
  /** A job's file, streamed; a large one teaches the helper's download rate. */
  async function sendFile(res: ServerResponse, helperId: string, jobId: string, kind: "bundle" | "deps" | "changed-files") {
    // The job stays alive while its file is still being packed here, and then only while bytes leave:
    // a helper that stopped reading (asleep, off the network) must not hold its stage for minutes.
    let sending = false;
    let written = 0;
    let stalledSince = Date.now();
    const touch = setInterval(() => {
      if (!sending) return deps.pool!.touch(helperId, jobId);
      const now = res.socket?.bytesWritten ?? written;
      if (now > written) {
        written = now;
        stalledSince = Date.now();
        deps.pool!.touch(helperId, jobId);
      } else if (Date.now() - stalledSince >= SEND_STALL_MS) res.destroy();
    }, TOUCH_MS);
    try {
      let file: string;
      try {
        file = await deps.pool!.file(helperId, jobId, kind);
      } catch (error) {
        return send(res, 404, { error: errorMessage(error) });
      }
      let size: number;
      try {
        size = statSync(file).size;
      } catch {
        // Gone (the job ended meanwhile), or a stage left no list of changed files.
        return kind === "changed-files" ? (res.writeHead(200, { "content-type": "text/plain" }), res.end("")) : send(res, 404, { error: "Not found" });
      }
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(size), "cache-control": "no-store" });
      written = res.socket?.bytesWritten ?? 0;
      stalledSince = Date.now();
      sending = true;
      const started = Date.now();
      await pipeline(createReadStream(file), res);
      deps.measured?.(helperId, size, Date.now() - started);
    } catch {
      // The helper went away: its job ends as lost when it stays silent.
    } finally {
      clearInterval(touch);
    }
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const address = req.socket.remoteAddress ?? "unknown";
    try {
      // A request-target that is not a URL (`//[`) is a bad request, never an exception out of here.
      const url = new URL(req.url ?? "/", "https://reviewbot");
      const fileRoute = /^\/helper\/v1\/jobs\/([a-f0-9]{16})\/(bundle|deps|changed-files)$/.exec(url.pathname);
      if (req.method !== "POST" && !(req.method === "GET" && fileRoute)) return send(res, 404, { error: "Not found" });
      // helpers.json could not be read: every helper is told to wait (it keeps its token), nothing pairs.
      if (deps.store.unavailable) return send(res, 503, { error: "ReviewBot cannot read its list of helpers right now; it keeps trying" });
      if (url.pathname === `${HELPER_API}/pair`) {
        // The attempt counts from before its body is read: many slow requests at once cannot all get through.
        const wait = limiter.begin(address);
        if (wait > 0) return send(res, 429, { error: `Too many failed pairings; try again in ${Math.max(1, Math.ceil(wait / 60_000))} min` });
        let ok = false;
        try {
          const parsed = pairRequestSchema.safeParse(await readJson(req));
          if (!parsed.success) return send(res, 400, { error: "Not a pairing request" });
          try {
            const paired = deps.store.pair(parsed.data, address);
            ok = true;
            return send(res, 200, paired);
          } catch (error) {
            return send(res, 403, { error: errorMessage(error) });
          }
        } finally {
          limiter.end(address, ok);
        }
      }
      // Not limited like pairing: a token is 256 random bits, nothing to guess within any number of tries.
      const auth = req.headers.authorization ?? "";
      const id = deps.store.verify(auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
      if (!id) return send(res, 401, { error: "Not paired: this helper's token is not known here (it was removed, or pair it again)" });
      if (url.pathname === `${HELPER_API}/heartbeat`) {
        const parsed = heartbeatSchema.safeParse(await readJson(req));
        if (!parsed.success) return send(res, 400, { error: "Not a heartbeat" });
        const { paused, resources } = deps.store.heartbeat(id, parsed.data, address);
        const answer: HeartbeatResponse = {
          version: deps.version,
          image: deps.image,
          paused: paused || !deps.enabled(),
          coming: deps.coming?.(id) ?? [],
          resources,
        };
        // Only a shortcut to an update check (it reads the updater's files): never what fails a report.
        try {
          deps.versionSeen?.(parsed.data.version);
        } catch (error) {
          log(`a helper's version could not be compared with the updater's: ${errorMessage(error)}`);
        }
        return send(res, 200, answer);
      }
      if (!deps.pool) return send(res, 404, { error: "Not found" });
      if (url.pathname === `${HELPER_API}/work`) {
        const parsed = workRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) return send(res, 400, { error: "Not a work request" });
        // A helper that is paused, on another version, or with helpers off gets nothing new (it still hears of cancels).
        const view = deps.store.list(deps.version).find((h) => h.id === id);
        const take = view && !view.paused && view.sameVersion && deps.enabled();
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        const answer = await deps.pool.work(id, { ...parsed.data, free: take ? parsed.data.free : 0 }, gone.signal);
        // The helper went away after the jobs were taken: they go back in its queue, not lost for 45 s.
        if (res.destroyed) return deps.pool.giveBack(id, [...answer.jobs.map((j) => j.id), ...answer.cancel]);
        return send(res, 200, answer);
      }
      if (fileRoute) return await sendFile(res, id, fileRoute[1], fileRoute[2] as "bundle" | "deps" | "changed-files");
      const events = /^\/helper\/v1\/jobs\/([a-f0-9]{16})\/events$/.exec(url.pathname);
      if (events) {
        const parsed = jobEventsSchema.safeParse(await readJson(req, 12 * 1024 * 1024));
        if (!parsed.success) return send(res, 400, { error: "Not job events" });
        try {
          return send(res, 200, deps.pool.events(id, events[1], parsed.data));
        } catch (error) {
          // Ended here meanwhile (lost, cancelled): the helper stops it.
          return send(res, 410, { error: errorMessage(error), cancel: true });
        }
      }
      return send(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) send(res, 400, { error: errorMessage(error) });
    }
  };
}

export function startHelperListener(deps: ListenerDeps, port: number, host = "0.0.0.0", onError?: (error: Error) => void): Server {
  const handler = helperHandler(deps);
  // Nothing a request does may end the process: whatever escapes the handler answers this request only.
  const server = createServer({ key: deps.tls.key, cert: deps.tls.cert, minVersion: "TLSv1.2" }, (req, res) => {
    handler(req, res).catch((error: unknown) => {
      if (!res.headersSent) send(res, 400, { error: errorMessage(error) });
      else res.destroy();
    });
  });
  server.on("tlsClientError", () => undefined);
  // An optional port must never take ReviewBot down: a port in use (or any listen error) turns helpers off.
  server.on("error", (error) => {
    log(`helpers are off: the helper port ${port} could not open (${errorMessage(error)})`);
    server.close();
    onError?.(error);
  });
  server.listen(port, host, () => log(`helper port on https://${host}:${port} (certificate ${deps.tls.fingerprint})`));
  return server;
}
