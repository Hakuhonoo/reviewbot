import { readFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUN_FILTER_STATUSES, type Admin } from "../admin.js";
import type { RunFilterStatus } from "../core/runs.js";
import { pullRequestFromEvent, verifySignature } from "../core/decisions.js";
import type { Env } from "../env.js";
import { errorMessage, log } from "../util.js";
import type { LoginLimiter, PasswordStore, Sessions } from "./auth.js";
import { handleMcp } from "./mcp.js";
import type { TokenStore } from "./tokens.js";

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public");
const COOKIE = "reviewbot_session";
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

export type WebDeps = { env: Env; admin: Admin; passwords: PasswordStore; sessions: Sessions; limiter: LoginLimiter; tokens: TokenStore };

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

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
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
    if (k) out[k] = decodeURIComponent(v.join("="));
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

export function startWebServer(deps: WebDeps): Server {
  const { env, admin, passwords, sessions, limiter, tokens } = deps;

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
      return send(res, 200, { ok: true, version: env.version, busy: !!status.running, paused: status.paused, waiting: status.waiting.length });
    }

    if (pathname === "/webhook" && method === "POST") return webhook(req, res);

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
    // Only the forwarders inside this container deliver here.
    if (!isLoopback(req.socket.remoteAddress)) return send(res, 403, { error: "Forbidden" });
    const body = await readBody(req, 26 * 1024 * 1024);
    if (!verifySignature(env.webhookSecret, body, req.headers["x-hub-signature-256"] as string | undefined)) return send(res, 401, { error: "Bad signature" });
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
      const wait = limiter.retryAfter(client);
      if (wait > 0) return send(res, 429, { error: `Too many failed logins; try again in ${Math.ceil(wait / 60_000)} min` }, { "retry-after": String(Math.ceil(wait / 1000)) });
      const { password } = await readJsonBody(req);
      if (typeof password !== "string" || !(await passwords.verify(password))) {
        limiter.fail(client);
        return send(res, 401, { error: "Wrong password" });
      }
      limiter.succeed(client);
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
      const wait = limiter.retryAfter(client);
      if (wait > 0) throw new HttpError(429, "Too many failed attempts; try again later");
      if (typeof current !== "string" || !(await passwords.verify(current))) {
        limiter.fail(client);
        throw new HttpError(403, "The current password is wrong");
      }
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
    let m = route.match(/^\/runs\/([\w.-]+)$/);
    if (m && method === "GET") return send(res, 200, admin.getRun(m[1]));
    m = route.match(/^\/runs\/([\w.-]+)\/logs\/([\w.-]+)$/);
    if (m && method === "GET") {
      if (url.searchParams.get("download")) {
        admin.getRun(m[1]);
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": `attachment; filename="${m[1]}-${m[2]}.log"` });
        return res.end(admin.runs.readFullLog(m[1], m[2]));
      }
      return send(res, 200, admin.getLog(m[1], m[2], Number(url.searchParams.get("bytes") || 64 * 1024)));
    }
    if (route === "/prs/rerun" && method === "POST") {
      const { repo, number } = await readJsonBody(req);
      return send(res, 200, { message: await admin.rerun(String(repo), Number(number)) });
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
    if (route === "/updater" && method === "GET") return send(res, 200, admin.getUpdater());
    if (route === "/updater/actions" && method === "POST") return send(res, 200, admin.updaterAction(String((await readJsonBody(req)).action ?? "")));
    if (route === "/ai" && method === "GET") return send(res, 200, admin.listAiProviders());
    if (route === "/ai/providers" && method === "POST") return send(res, 200, admin.upsertAiProvider(await readJsonBody(req)));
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

  /** Server-sent events: status snapshots, run updates and live log output. */
  function events(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const sendEvent = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    sendEvent("status", admin.status());
    let pending: NodeJS.Timeout | null = null;
    const onQueue = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        sendEvent("status", admin.status());
      }, 200);
    };
    const onRun = (run: unknown) => sendEvent("run", run);
    const onLog = (entry: unknown) => sendEvent("log", entry);
    // Changes made elsewhere (MCP, another tab): the configuration, the AI providers with only
    // whether a key is set, and the MCP tokens without their values.
    const onConfig = () => {
      sendEvent("config", admin.getConfig());
      sendEvent("ai", admin.listAiProviders());
    };
    const onKeys = () => sendEvent("ai", admin.listAiProviders());
    const onTokens = () => sendEvent("tokens", tokens.list());
    const onUpdater = (state: unknown) => sendEvent("updater", state);
    admin.bot.on("queue", onQueue);
    admin.runs.on("run", onRun);
    admin.runs.on("log", onLog);
    admin.config.on("change", onConfig);
    admin.keys.on("change", onKeys);
    tokens.on("change", onTokens);
    admin.updater.on("change", onUpdater);
    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
      // The session may end (logout, password change) while the stream is open.
      if (!sessions.valid(cookies(req)[COOKIE])) res.end();
    }, 25_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      if (pending) clearTimeout(pending);
      admin.bot.off("queue", onQueue);
      admin.runs.off("run", onRun);
      admin.runs.off("log", onLog);
      admin.config.off("change", onConfig);
      admin.keys.off("change", onKeys);
      tokens.off("change", onTokens);
      admin.updater.off("change", onUpdater);
    });
  }

  server.listen(env.port, env.host, () => log(`admin UI and MCP on http://${env.host}:${env.port} (MCP at /mcp)`));
  return server;
}
