import { createReadStream, readFileSync, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { RUN_FILTER_STATUSES, type Admin } from "../admin.js";
import type { RunFilterStatus } from "../core/runs.js";
import { pullRequestFromEvent, verifySignature } from "../core/decisions.js";
import type { Env } from "../env.js";
import { errorMessage, log, stripAnsi } from "../util.js";
import type { LoginLimiter, PasswordStore, Sessions } from "./auth.js";
import { handleMcp } from "./mcp.js";
import { readSocketTables, socketOwner } from "./peer.js";
import type { TokenStore } from "./tokens.js";

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public");
const COOKIE = "reviewbot_session";
/** Bytes an event stream may hold unsent before the client counts as gone (it connects again). */
const SSE_MAX_BUFFERED = 8 * 1024 * 1024;

type LogEntry = { runId: string; stream: string; text: string };
const logEnds = new WeakMap<LogEntry, number | null>();

/**
 * Where a live log piece ends in its file, in bytes. The runs append the piece and publish it in one
 * synchronous step, so the file's size now is exactly that end. The page compares it with the size the
 * loaded tail reports, to add only what the tail does not hold. Measured once for all connections.
 */
function logEnd(admin: Admin, entry: LogEntry): number | null {
  let end = logEnds.get(entry);
  if (end === undefined) {
    try {
      end = statSync(admin.runs.logFile(entry.runId, entry.stream)).size;
    } catch {
      end = null;
    }
    logEnds.set(entry, end);
  }
  return end;
}
const STATIC: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/app.css": "app.css",
  "/favicon.svg": "favicon.svg",
  // Geist and Geist Mono (SIL Open Font License, fonts/OFL.txt), served from here: the CSP allows no font CDN.
  "/fonts/Geist-Variable.woff2": "fonts/Geist-Variable.woff2",
  "/fonts/GeistMono-Variable.woff2": "fonts/GeistMono-Variable.woff2",
};
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

export type WebDeps = {
  env: Env;
  admin: Admin;
  passwords: PasswordStore;
  sessions: Sessions;
  limiter: LoginLimiter;
  tokens: TokenStore;
  /** The kernel's TCP tables (tests pass their own); see `forwarderConnection`. */
  socketTables?: () => string[];
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function securityHeaders(res: ServerResponse) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", "cache-control": "no-store", ...headers });
  res.end(text);
}

/** Bytes of a refused body read and dropped so its sender gets the 413; past this the connection is cut. */
const DISCARD_MAX = 64 * 1024 * 1024;

/**
 * Reads and drops the rest of a refused body: a connection closed while the client still sends is
 * reset, and the client sees a network error instead of the answer.
 */
function discardBody(req: IncomingMessage) {
  let dropped = 0;
  req.on("data", (c: Buffer) => {
    dropped += c.length;
    if (dropped > DISCARD_MAX) req.destroy();
  });
  req.resume();
}

/** A body over the limit is refused with 413 and not kept. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, "Request body too large");
    if (Number(req.headers["content-length"]) > limit) {
      discardBody(req);
      return reject(tooLarge());
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        req.off("data", onData);
        chunks.length = 0;
        discardBody(req);
        reject(tooLarge());
        return;
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, 2 * 1024 * 1024)).toString("utf8");
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Expected a JSON object");
  return value as Record<string, unknown>;
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (!k) continue;
    // Other sites on the same host (cookies ignore the port) may set values that are not valid
    // percent-encoding: skip those rather than refuse every request.
    try {
      out[k] = decodeURIComponent(v.join("="));
    } catch {
      // Not ours: the session cookie is base64url.
    }
  }
  return out;
}

/** Secure cookies need https; browsers also accept them on http://localhost. */
function secureCookie(req: IncomingMessage): boolean {
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim();
  if (proto === "https" || (req.socket as { encrypted?: boolean }).encrypted) return true;
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

function sessionCookie(req: IncomingMessage, value: string, maxAge: number): string {
  return [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAge}`, ...(secureCookie(req) ? ["Secure"] : [])].join("; ");
}

const isLoopback = (addr: string | undefined) => !!addr && (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1");

/**
 * Whether a webhook delivery comes from one of the bot's forwarders. Pull request code runs in the
 * same network namespace and can reach loopback, and it can read the forwarders' command lines (and
 * so their secrets) from /proc. What it cannot do is own a socket as the bot's user: in the
 * container (`dropPrivileges`) the client socket must belong to the bot's uid. Without dropped
 * privileges (local dev) nothing runs as another user, and loopback is enough.
 */
function forwarderConnection(env: Env, req: IncomingMessage, tables: () => string[]): boolean {
  if (!isLoopback(req.socket.remoteAddress)) return false;
  return !env.dropPrivileges || botsOwnSocket(req, tables);
}

/** Whether the client socket of a loopback connection belongs to the bot's own user (root when `dropPrivileges`). */
function botsOwnSocket(req: IncomingMessage, tables: () => string[]): boolean {
  const { remoteAddress, remotePort, localAddress, localPort } = req.socket;
  if (!remoteAddress || !remotePort || !localAddress || !localPort) return false;
  const owner = socketOwner(tables(), { client: { address: remoteAddress, port: remotePort }, server: { address: localAddress, port: localPort } });
  return owner !== null && owner === (process.getuid?.() ?? 0);
}

/**
 * Whether a request may reach the admin API and MCP. The admin's browser and MCP clients come
 * through the published port (the bridge's address, not loopback). A loopback connection in the
 * container can be pull request code (`runner`) or an AI reviewer's tools (`reviewer`), which could
 * otherwise log in with the default password or guess one: it must be the bot's own user (`docker
 * exec … curl` runs as root and still works). Without dropped privileges (local dev) nothing runs as
 * another user.
 */
function adminConnection(env: Env, req: IncomingMessage, tables: () => string[]): boolean {
  if (!env.dropPrivileges || !isLoopback(req.socket.remoteAddress)) return true;
  return botsOwnSocket(req, tables);
}

export function startWebServer(deps: WebDeps): Server {
  const { env, admin, passwords, sessions, limiter, tokens } = deps;
  const socketTables = deps.socketTables ?? readSocketTables;

  const server = createServer((req, res) => {
    securityHeaders(res);
    handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) send(res, error.status, { error: error.message });
      else send(res, 400, { error: errorMessage(error) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://reviewbot");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/healthz") {
      const status = admin.status();
      // In helper mode: busy while it runs a stage (the updater waits), and whether it joined or its key was
      // refused (the installer waits for it). Not the error text: this route needs no sign-in.
      const helper = admin.helperModeStatus();
      const busy = status.running.length > 0 || (helper?.running.length ?? 0) > 0;
      return send(res, 200, {
        ok: true,
        version: env.version,
        busy,
        running: status.running.length,
        paused: status.paused,
        waiting: status.waiting.length,
        ...(helper ? { helper: { paired: helper.paired, state: helper.state, refused: helper.refused } } : {}),
      });
    }

    if (pathname === "/webhook" && method === "POST") return webhook(req, res);

    // Checked before anything is read: pull request code on loopback gets no further than this.
    if ((pathname === "/mcp" || pathname.startsWith("/api/")) && !adminConnection(env, req, socketTables)) return send(res, 403, { error: "Forbidden" });

    if (pathname === "/mcp") {
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
      if (!tokens.verify(token)) return send(res, 401, { error: "A valid bearer token is required (create one in the admin UI)" }, { "www-authenticate": "Bearer" });
      const body = method === "POST" ? await readJsonBody(req) : undefined;
      return handleMcp(admin, env.version, req, res, body);
    }

    if (method === "GET" && STATIC[pathname]) return serveStatic(res, STATIC[pathname]);

    if (!pathname.startsWith("/api/")) return send(res, 404, { error: "Not found" });
    return api(req, res, url, method);
  }

  function serveStatic(res: ServerResponse, file: string) {
    const full = path.join(PUBLIC_DIR, file);
    if (!existsSync(full)) return send(res, 404, { error: "Not found" });
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(readFileSync(full));
  }

  async function webhook(req: IncomingMessage, res: ServerResponse) {
    // Only the bot's own forwarders deliver here, checked before the body is read.
    if (!forwarderConnection(env, req, socketTables)) return send(res, 403, { error: "Forbidden" });
    const body = await readBody(req, 26 * 1024 * 1024);
    const signature = req.headers["x-hub-signature-256"] as string | undefined;
    if (!admin.bot.webhookSecrets().some((secret) => verifySignature(secret, body, signature))) return send(res, 401, { error: "Bad signature" });
    send(res, 202, { ok: true });
    try {
      const pr = pullRequestFromEvent(req.headers["x-github-event"] as string | undefined, JSON.parse(body.toString("utf8")));
      if (pr) admin.bot.offer(pr, "webhook");
    } catch (error) {
      log(`bad webhook payload: ${errorMessage(error)}`);
    }
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL, method: string) {
    const route = url.pathname.slice("/api".length);
    const sessionId = cookies(req)[COOKIE];
    const client = req.socket.remoteAddress ?? "unknown";
    const mutating = method !== "GET" && method !== "HEAD";
    // Cross-site requests cannot set a custom header without a CORS preflight, which is never allowed.
    if (mutating && req.headers["x-reviewbot"] !== "1") throw new HttpError(403, "Missing X-ReviewBot header");

    if (route === "/session" && method === "GET") {
      return send(res, 200, { authenticated: sessions.valid(sessionId), defaultPassword: passwords.isDefault(), version: env.version });
    }
    if (route === "/login" && method === "POST") {
      const tooMany = (wait: number) =>
        send(res, 429, { error: `Too many failed logins; try again in ${wait < 60_000 ? `${Math.ceil(wait / 1000)} s` : `${Math.ceil(wait / 60_000)} min`}` }, { "retry-after": String(Math.ceil(wait / 1000)) });
      if (limiter.retryAfter(client) > 0) return tooMany(limiter.retryAfter(client));
      const { password } = await readJsonBody(req);
      // Counted from here, with no await before it: parallel attempts cannot all pass the check.
      const wait = limiter.begin(client);
      if (wait > 0) return tooMany(wait);
      let ok = false;
      try {
        ok = typeof password === "string" && (await passwords.verify(password));
      } finally {
        limiter.end(client, ok);
      }
      if (!ok) return send(res, 401, { error: "Wrong password" });
      sessions.destroy(sessionId);
      return send(res, 200, { ok: true, defaultPassword: passwords.isDefault() }, { "set-cookie": sessionCookie(req, sessions.create(), 7 * 24 * 3600) });
    }
    if (route === "/logout" && method === "POST") {
      sessions.destroy(sessionId);
      return send(res, 200, { ok: true }, { "set-cookie": sessionCookie(req, "", 0) });
    }

    if (!sessions.valid(sessionId)) throw new HttpError(401, "Log in first");

    if (route === "/password" && method === "POST") {
      const { current, next } = await readJsonBody(req);
      const wait = limiter.begin(client);
      if (wait > 0) throw new HttpError(429, "Too many failed attempts; try again later");
      let ok = false;
      try {
        ok = typeof current === "string" && (await passwords.verify(current));
      } finally {
        limiter.end(client, ok);
      }
      if (!ok) throw new HttpError(403, "The current password is wrong");
      if (typeof next !== "string") throw new HttpError(400, "New password missing");
      await passwords.set(next);
      return send(res, 200, { ok: true }, { "set-cookie": sessionCookie(req, sessions.renew(sessionId), 7 * 24 * 3600) });
    }

    if (route === "/events" && method === "GET") return events(req, res);
    if (route === "/status" && method === "GET") return send(res, 200, admin.status());
    if (route === "/runs" && method === "GET") {
      const num = (name: string) => (url.searchParams.get(name) ? Number(url.searchParams.get(name)) : undefined);
      const status = (url.searchParams.get("status") || "").split(",").filter((s): s is RunFilterStatus => (RUN_FILTER_STATUSES as string[]).includes(s));
      return send(
        res,
        200,
        admin.listRuns({ repo: url.searchParams.get("repo") || undefined, number: num("number"), status, query: url.searchParams.get("q") || undefined, limit: num("limit"), offset: num("offset") })
      );
    }
    if (route === "/stats" && method === "GET") {
      const hours = Number(url.searchParams.get("hours") || 24);
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 90) throw new HttpError(400, "hours must be a whole number from 1 to 2160");
      return send(res, 200, admin.runStats(hours));
    }
    if (route === "/activity" && method === "GET") {
      const days = Number(url.searchParams.get("days") || 7);
      if (!Number.isInteger(days) || days < 1 || days > 31) throw new HttpError(400, "days must be a whole number from 1 to 31");
      return send(res, 200, admin.runActivity(days));
    }
    if (route === "/attempts" && method === "GET") {
      const number = Number(url.searchParams.get("number"));
      const repo = url.searchParams.get("repo") || "";
      if (!repo || !Number.isInteger(number) || number < 1) return send(res, 400, { error: "repo and number are required" });
      return send(res, 200, admin.prAttempts(repo, number));
    }
    let m = route.match(/^\/runs\/([\w.-]+)$/);
    if (m && method === "GET") return send(res, 200, admin.getRun(m[1]));
    m = route.match(/^\/runs\/([\w.-]+)\/logs\/([\w.-]+)$/);
    if (m && method === "GET") {
      if (url.searchParams.get("download")) {
        admin.getRun(m[1]);
        return downloadLog(res, m[1], m[2]);
      }
      return send(res, 200, admin.getLog(m[1], m[2], Number(url.searchParams.get("bytes") || 64 * 1024)));
    }
    if (route === "/prs/rerun" && method === "POST") {
      const { repo, number } = await readJsonBody(req);
      return send(res, 200, { message: await admin.rerun(String(repo), Number(number)) });
    }
    if (route === "/prs/move" && method === "POST") {
      const { repo, number, position } = await readJsonBody(req);
      return send(res, 200, { message: admin.move(String(repo), Number(number), Number(position)) });
    }
    if (route === "/prs/cancel" && method === "POST") {
      const { repo, number } = await readJsonBody(req);
      return send(res, 200, { message: admin.cancel(String(repo), Number(number)) });
    }
    if (route === "/config" && method === "GET") return send(res, 200, admin.getConfig());
    if (route === "/settings" && method === "PUT") return send(res, 200, admin.updateSettings(await readJsonBody(req)));
    if (route === "/repos" && method === "POST") return send(res, 200, admin.addRepo(await readJsonBody(req)));
    m = route.match(/^\/repos\/([^/]+\/[^/]+)$/);
    if (m && method === "PUT") return send(res, 200, admin.updateRepo(decodeURIComponent(m[1]), await readJsonBody(req)));
    if (m && method === "DELETE") {
      admin.removeRepo(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true });
    }
    m = route.match(/^\/repos\/([^/]+\/[^/]+)\/stages\/([\w.-]+)\/learned$/);
    if (m && method === "GET") return send(res, 200, admin.shardLearned(decodeURIComponent(m[1]), m[2]));
    m = route.match(/^\/repos\/([^/]+\/[^/]+)\/databases\/detect$/);
    if (m && method === "POST") return send(res, 200, await admin.detectDatabases(decodeURIComponent(m[1])));
    if (route === "/databases" && method === "GET") return send(res, 200, admin.listDatabaseServers());
    m = route.match(/^\/databases\/([a-z]+)\/stop$/);
    if (m && method === "POST") return send(res, 200, admin.stopDatabaseServer(m[1]));
    if (route === "/updater" && method === "GET") return send(res, 200, admin.getUpdater());
    if (route === "/updater/actions" && method === "POST") return send(res, 200, admin.updaterAction(String((await readJsonBody(req)).action ?? "")));
    if (route === "/helpers" && method === "GET") return send(res, 200, admin.listHelpers());
    if (route === "/helpers/busy" && method === "GET") {
      const hours = Number(url.searchParams.get("hours") || 26);
      if (!Number.isInteger(hours) || hours < 1 || hours > 7 * 24) throw new HttpError(400, "hours must be a whole number from 1 to 168");
      return send(res, 200, admin.helpersBusy(hours));
    }
    if (route === "/helper-mode" && method === "GET") return send(res, 200, admin.helperMode());
    if (route === "/helper-mode/activity" && method === "GET") return send(res, 200, admin.helperActivity() ?? { on: false });
    if (route === "/helper-mode" && method === "POST") return send(res, 200, await admin.enterHelperMode(await readJsonBody(req)));
    if (route === "/helper-mode" && method === "DELETE") return send(res, 200, admin.leaveHelperMode());
    if (route === "/helpers/check-address" && method === "POST") return send(res, 200, await admin.checkHelperAddress(await readJsonBody(req)));
    if (route === "/helpers/codes" && method === "POST") return send(res, 200, admin.createHelperCode(await readJsonBody(req)));
    if (route === "/helpers/install" && method === "GET") {
      const file = admin.helperInstallFile(Object.fromEntries(url.searchParams));
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="${file.filename}"` });
      return res.end(file.content);
    }
    m = route.match(/^\/helpers\/([a-f0-9]{12})$/);
    if (m && method === "PUT") return send(res, 200, admin.updateHelper(m[1], await readJsonBody(req)));
    if (m && method === "DELETE") return send(res, 200, admin.removeHelper(m[1]));
    if (route === "/ai" && method === "GET") return send(res, 200, admin.listAiProviders());
    if (route === "/ai/providers" && method === "POST") return send(res, 200, admin.upsertAiProvider(await readJsonBody(req)));
    if (route === "/ai/order" && method === "PUT") return send(res, 200, admin.setAiProviderOrder((await readJsonBody(req)).order));
    if (route === "/ai/default" && method === "PUT") return send(res, 200, admin.setDefaultAiProvider(String((await readJsonBody(req)).id ?? "")));
    m = route.match(/^\/ai\/providers\/([a-z0-9-]+)$/);
    if (m && method === "DELETE") return send(res, 200, admin.deleteAiProvider(m[1]));
    m = route.match(/^\/ai\/providers\/([a-z0-9-]+)\/key$/);
    if (m && method === "PUT") {
      // An explicit "" removes the key; a body without a key is a mistake, not a removal.
      const { key } = await readJsonBody(req);
      if (typeof key !== "string") throw new HttpError(400, 'Send {"key": "..."}; an empty key removes the stored one');
      return send(res, 200, admin.setAiProviderKey(m[1], key));
    }
    if (route === "/tokens" && method === "GET") return send(res, 200, tokens.list());
    if (route === "/tokens" && method === "POST") {
      const { name } = await readJsonBody(req);
      return send(res, 200, tokens.create(String(name ?? "")));
    }
    m = route.match(/^\/tokens\/([a-f0-9]+)$/);
    if (m && method === "DELETE") return send(res, 200, { ok: tokens.revoke(m[1]) });
    throw new HttpError(404, "Not found");
  }

  /**
   * A whole log as a file, streamed: pull request code decides its size, so it is never read into
   * memory at once. Escape sequences of logs written before they were stripped are dropped on the way.
   */
  async function downloadLog(res: ServerResponse, runId: string, stream: string) {
    const file = admin.runs.logFile(runId, stream);
    const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="${runId}-${stream}.log"` };
    if (!existsSync(file)) {
      res.writeHead(200, headers);
      return res.end();
    }
    const input = createReadStream(file, { encoding: "utf8" });
    // The answer starts only once the file is open, so a read error is an error, not an empty "log".
    await new Promise<void>((resolve, reject) => {
      input.once("open", () => resolve());
      input.once("error", reject);
    });
    res.writeHead(200, headers);
    // Escape sequences never span lines: each chunk goes out up to its last line end, the rest waits
    // for the next chunk. A line longer than 64 KB goes out in parts, cut before its last escape.
    let rest = "";
    const stripper = new Transform({
      decodeStrings: false,
      transform(chunk: string, _encoding, done) {
        const text = rest + chunk;
        let cut = text.lastIndexOf("\n") + 1;
        if (!cut && text.length >= 64 * 1024) {
          const esc = text.lastIndexOf("\u001b");
          cut = esc >= text.length - 256 ? esc : text.length;
        }
        rest = text.slice(cut);
        done(null, stripAnsi(text.slice(0, cut)));
      },
      flush(done) {
        done(null, stripAnsi(rest));
      },
    });
    try {
      await pipeline(input, stripper, res);
    } catch {
      // The client went away; pipeline has closed the file.
    }
  }

  /** Server-sent events: status snapshots, run updates and live log output. */
  function events(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    let closed = false;
    /** Ends the stream at once; the page's EventSource connects again and gets a fresh snapshot. */
    const close = () => {
      cleanup();
      res.destroy();
    };
    const write = (text: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      res.write(text);
      // A client that stopped reading (a sleeping laptop, a stuck proxy) would keep every event in memory.
      if (res.writableLength > SSE_MAX_BUFFERED) close();
    };
    const sendEvent = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let pending: NodeJS.Timeout | null = null;
    const onQueue = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        sendEvent("status", admin.status());
      }, 200);
    };
    const onRun = (run: unknown) => sendEvent("run", run);
    const onLog = (entry: LogEntry) => sendEvent("log", { ...entry, end: logEnd(admin, entry) });
    // Changes made elsewhere (MCP, another tab): the configuration, the AI providers with only
    // whether a key is set, and the MCP tokens without their values.
    const onConfig = () => {
      sendEvent("config", admin.getConfig());
      sendEvent("ai", admin.listAiProviders());
    };
    const onKeys = () => sendEvent("ai", admin.listAiProviders());
    const onTokens = () => sendEvent("tokens", tokens.list());
    const onUpdater = (state: unknown) => sendEvent("updater", state);
    // A server started, stopped, or a run made or dropped a database: Settings → Databases is live.
    const onDatabases = () => sendEvent("databases", admin.listDatabaseServers());
    admin.bot.on("queue", onQueue);
    admin.runs.on("run", onRun);
    admin.runs.on("log", onLog);
    admin.config.on("change", onConfig);
    admin.keys.on("change", onKeys);
    tokens.on("change", onTokens);
    admin.updater.on("change", onUpdater);
    admin.databases?.on("change", onDatabases);
    // A helper paired, reported a change, or was paused or removed: Helpers is live.
    let helpersPending: NodeJS.Timeout | null = null;
    const onHelpers = () => {
      helpersPending ??= setTimeout(() => {
        helpersPending = null;
        sendEvent("helpers", admin.listHelpers());
      }, 300);
    };
    admin.helperStore?.on("change", onHelpers);
    const heartbeat = setInterval(() => {
      // The session may end (logout, password change, idle) while the stream is open. An open page is
      // not use: `check` does not keep the session from going idle.
      if (!sessions.check(cookies(req)[COOKIE])) return close();
      write(": ping\n\n");
    }, 25_000);
    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (pending) clearTimeout(pending);
      admin.bot.off("queue", onQueue);
      admin.runs.off("run", onRun);
      admin.runs.off("log", onLog);
      admin.config.off("change", onConfig);
      admin.keys.off("change", onKeys);
      tokens.off("change", onTokens);
      admin.databases?.off("change", onDatabases);
      admin.updater.off("change", onUpdater);
      admin.helperStore?.off("change", onHelpers);
      if (helpersPending) clearTimeout(helpersPending);
    }
    req.on("close", cleanup);
    res.on("close", cleanup);
    // A write to a broken connection: the stream is over, not the process.
    res.on("error", cleanup);

    // The snapshot, once the listeners are in place.
    const status = admin.status();
    sendEvent("status", status);
    // The running checks as they are now: the page shows each at once, not only after its next change.
    for (const job of status.running) {
      const run = job.runId ? admin.runs.get(job.runId) : undefined;
      if (run) sendEvent("run", run);
    }
    // After a restart (an update) the open page learns at once what the updater did meanwhile.
    sendEvent("updater", admin.getUpdater());
    // After a reconnect (a sleeping laptop, a restart) the page may hold an old configuration: it gets
    // the current one, so an editor open meanwhile learns what changed elsewhere before it saves.
    sendEvent("config", admin.getConfig());
    sendEvent("ai", admin.listAiProviders());
  }

  server.listen(env.port, env.host, () => log(`admin UI and MCP on http://${env.host}:${env.port} (MCP at /mcp)`));
  return server;
}
