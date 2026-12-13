"use strict";
/* ReviewBot admin UI: plain DOM, no build step. Untrusted text (PR titles, logs) is only ever set
   through textContent, never as HTML. The CSP forbids inline style attributes, so positions are
   set through the CSSOM (h()'s `style` object) and everything else is a class in app.css. */

const state = {
  status: null,
  config: null,
  session: null,
  runs: {},
  liveRunId: null,
  /** The running pull request shown on the overview (its jobKey), when several run. */
  selectedJob: null,
  /** Pull requests that just left "Now running", kept on the overview a moment ({ job, until }). */
  held: [],
  holdTimer: null,
  selectedStream: null,
  logView: null,
  events: null,
  connected: false,
  /** Live log on the overview: keep scrolled to the newest output. */
  follow: true,
  stats: null,
  /** The overview's activity map: the runs that ended over the last days (GET /api/activity). */
  activity: null,
};

// ---------- helpers ----------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "style") Object.assign(el.style, value);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value") el.value = value;
    else if (key === "checked") el.checked = !!value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const OFFLINE = "ReviewBot is not responding: the server is stopped or restarting. Try again in a moment.";
const SIGNED_OUT = "You were signed out. Your unsaved changes are still here: sign in again in another tab, then save.";

/** fetch, with a readable error when the server cannot be reached at all (the browser only says "Failed to fetch"). */
async function request(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    throw new Error(OFFLINE);
  }
}

async function api(method, path, body) {
  const res = await request(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", "x-reviewbot": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login" && path !== "/password") {
    // Unsaved changes on the page stay: signing in again in another tab (the cookie is shared) lets them be saved.
    if (live.unsaved && live.unsaved()) throw new Error(SIGNED_OUT);
    showLogin();
    throw new Error("Log in first");
  }
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

function toast(message, isError) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.className = isError ? "toast error" : "toast";
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), isError ? 7000 : 3500);
}

async function act(fn, success) {
  try {
    const result = await fn();
    if (success) toast(typeof success === "function" ? success(result) : success);
    return result;
  } catch (error) {
    toast(error.message, true);
    return undefined;
  }
}

const short = (sha) => (sha || "").slice(0, 7);
const prUrl = (repo, n) => `https://github.com/${repo}/pull/${n}`;
const commitUrl = (repo, sha) => `https://github.com/${repo}/commit/${sha}`;
const external = (href, text, cls) => h("a", { href, target: "_blank", rel: "noopener", class: cls }, text);

function ago(ms) {
  if (!ms) return "";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** A relative time that stays current: the ticker below rewrites it. */
const agoText = (ms) => h("span", { "data-ago": String(ms) }, ago(ms));
/** The running time of something not finished yet, also kept current. */
const durationText = (start) => h("span", { "data-since": String(start) }, duration(start));

/** The hour the overview's activity map was last drawn for, and when its numbers were last loaded. */
let activityHour = "";
let statsLoadedAt = 0;
/** How often an open overview loads the day's numbers again, so "Last 24 h" moves on without runs ending. */
const STATS_REFRESH_MS = 10 * 60_000;

setInterval(() => {
  for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(Number(el.dataset.ago));
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = duration(Number(el.dataset.since));
  // An overview left open (overnight, a weekend): a new hour or day moves the map, and the numbers are reloaded now and then.
  if (currentPage() !== "dashboard" || !state.session || !state.session.authenticated) return;
  const now = new Date();
  const hour = `${dayKey(now)}-${now.getHours()}`;
  if (Date.now() - statsLoadedAt > STATS_REFRESH_MS) refreshStats();
  else if (activityHour && hour !== activityHour) renderActivity();
  activityHour = hour;
}, 15000);

/**
 * Copies text. The clipboard API exists only on https and localhost; on plain http elsewhere the
 * text is copied through a selection, or the person is told to copy it by hand.
 */
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.opacity = "0";
  // Inside an open modal dialog everything else is inert: the selection must be made in the dialog.
  const active = document.activeElement;
  (active && active.closest("dialog[open]") || document.body).append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    // Not allowed here.
  }
  area.remove();
  if (!copied) throw new Error("This browser copies only on https or localhost: select the text and press Ctrl+C.");
}

/**
 * What the open page wants to hear about live changes (set by the page, cleared on navigation):
 * history() reloads the run list, config(cfg), ai(data) and tokens(list) take changes made
 * elsewhere (MCP, another tab), updater(state) takes what the self-updater reports.
 */
const live = {};
const debounced = (fn, ms) => {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
};
/** Whether the person is typing in this page: a refresh then waits, so no keystroke is lost. */
const editing = () => {
  const el = document.activeElement;
  return !!el && el.closest("main") && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
};

function duration(start, end) {
  if (!start) return "";
  const s = Math.max(0, Math.round(((end || Date.now()) - start) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

const LABELS = { success: "passed", failure: "failed", not_reviewed: "not reviewed" };
const label = (status) => LABELS[status] || status;
/** The database types ReviewBot can make (Settings → Databases). */
const DB_KINDS = [["postgresql", "PostgreSQL"]];
const dbKindLabel = (kind) => (DB_KINDS.find(([k]) => k === kind) || [kind, kind])[1];
/** How a stage uses a database: command stages get every database of the run unless they say otherwise. */
const dbMode = (stage, id) => (stage.kind === "command" ? (stage.databases || {})[id] || "run" : "none");
/** A database's id from its name (rb_<owner>_<repo>_pr<N>[_<stage>]_<id>), for short labels. */
const dbSlug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const badge = (text, cls) => h("span", { class: `badge ${cls || text}` }, label(text));
const chip = (text, cls) => h("span", { class: `chip ${cls || ""}` }, text);
const dot = (cls) => h("span", { class: `dot ${cls || ""}`, "aria-hidden": "true" });
const switchInput = (attrs) => h("input", { type: "checkbox", class: "switch", ...attrs });
/** Stroke icons for icon-only buttons (their buttons carry the aria-label). */
const ICONS = {
  up: ["M12 19V5", "M6 11l6-6 6 6"],
  down: ["M12 5v14", "M6 13l6 6 6-6"],
  expand: ["M6 9l6 6 6-6"],
  collapse: ["M6 15l6-6 6 6"],
  x: ["M6 6l12 12", "M18 6L6 18"],
  grip: ["M9 6h.01", "M15 6h.01", "M9 12h.01", "M15 12h.01", "M9 18h.01", "M15 18h.01"],
  more: ["M6 12h.01", "M12 12h.01", "M18 12h.01"],
  pause: ["M9 5v14", "M15 5v14"],
  play: ["M7 5l12 7-12 7z"],
  alert: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7v6", "M12 16.5v.5"],
  check: ["M5 12l5 5 9-10"],
  arrow: ["M3 12h16", "M14 7l5 5-5 5"],
  computer: ["M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z", "M8 21h8", "M12 17v4"],
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: "18", height: "18", fill: "none", stroke: "currentColor", "stroke-width": name === "grip" || name === "more" ? "3" : "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "icon-svg" })) svg.setAttribute(k, v);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}
let segmentedId = 0;
/** A labelled set of radio buttons drawn as a segmented switch: options are [value, text, hint]. */
function segmented(title, value, onchange, options) {
  const name = `seg-${++segmentedId}`;
  return h("fieldset", { class: "seg-field" },
    h("legend", {}, title),
    h("div", { class: "seg" }, options.map(([v, text, hint]) =>
      h("label", { title: hint },
        h("input", { type: "radio", name, value: v, checked: v === value, onchange }),
        h("span", {}, text)))));
}

/**
 * The databases Detect found: each with where it was found; the ones ReviewBot can make are checked.
 * Resolves with the chosen ones ([] on Cancel); nothing is saved here.
 */
function chooseDetected(data, current) {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "confirm detect-dialog", "aria-label": "Databases found" });
    const done = (answer) => {
      dialog.close();
      dialog.remove();
      resolve(answer);
    };
    const usable = (d) => !!d.kind && d.env.length > 0 && !d.env.every((v) => current.some((x) => x.env.includes(v)));
    const boxes = data.found.map((d) => h("input", { type: "checkbox", checked: usable(d), disabled: !usable(d) }));
    const apply = h("button", { type: "button", class: "primary" });
    const count = () => {
      const n = boxes.filter((b) => b.checked).length;
      apply.textContent = n ? `Apply ${n} database${n > 1 ? "s" : ""}` : "Apply";
      apply.disabled = !n;
    };
    boxes.forEach((b) => b.addEventListener("change", count));
    apply.addEventListener("click", () => done(data.found.filter((_, i) => boxes[i].checked)));
    dialog.append(h("div", { class: "confirm-box stack" },
      h("h2", {}, `Databases found in ${data.repo}`),
      h("p", { class: "muted small" }, `Read from ${data.branch}. Check what to use; nothing changes until you save the repository.`),
      data.found.length
        ? data.found.map((d, i) => h("label", { class: `check found${usable(d) ? "" : " off"}` }, boxes[i],
            h("span", {}, h("strong", {}, d.id), ` · ${d.label}`, d.env.length ? [" → ", d.env.map((v, j) => [j ? ", " : "", h("span", { class: "mono" }, v)])] : "",
              h("br"), h("span", { class: "muted small" }, d.kind ? d.source : `${d.source} · ${d.label} is not in Settings → Databases yet`))))
        : h("div", { class: "empty" }, "Nothing found: no Prisma schema, env example or compose service names a database. Add one with + Database."),
      h("div", { class: "row confirm-actions" },
        h("button", { type: "button", class: "ghost", onclick: () => done([]) }, data.found.length ? "Cancel" : "Close"),
        data.found.length ? apply : null)));
    count();
    dialog.addEventListener("cancel", (e) => { e.preventDefault(); done([]); });
    dialog.addEventListener("click", (e) => { if (e.target === dialog) done([]); });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * Asks before a destructive action, in the page itself: browsers may suppress window.confirm (embedded
 * browsers answer "no" at once without showing it), which made such buttons do nothing.
 */
function askConfirm(message, confirmText = "Confirm") {
  return new Promise((resolve) => {
    const dialog = h("dialog", { class: "confirm", "aria-label": confirmText });
    const done = (answer) => {
      dialog.close();
      dialog.remove();
      resolve(answer);
    };
    // The padding is on this inner box: a click on the dialog element itself is then only ever the backdrop.
    dialog.append(h("div", { class: "confirm-box" },
      h("p", {}, message),
      h("div", { class: "row confirm-actions" },
        h("button", { type: "button", class: "ghost", onclick: () => done(false) }, "Cancel"),
        h("button", { type: "button", class: "primary danger-fill", onclick: () => done(true) }, confirmText))));
    // Escape and a click outside the box count as Cancel.
    dialog.addEventListener("cancel", (e) => { e.preventDefault(); done(false); });
    dialog.addEventListener("click", (e) => { if (e.target === dialog) done(false); });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector(".danger-fill").focus();
  });
}

/** A "more" button that opens a short list of actions (each { text, onclick, danger, disabled }). */
function menu(labelText, items, options = {}) {
  const details = h("details", { class: `menu ${options.className || ""}` });
  // A menu with a visible label (options.summary) needs no aria-label; the ⋯ icon does.
  const summary = options.summary ? h("summary", {}, options.summary) : h("summary", { "aria-label": labelText, title: labelText }, icon("more"));
  const list = h("div", { class: "menu-list", role: "menu", "aria-label": labelText }, items.filter(Boolean).map((item) =>
    h("button", { type: "button", role: "menuitem", class: item.danger ? "danger" : null, disabled: item.disabled, onclick: () => { details.open = false; item.onclick(); } },
      item.hint ? [h("span", {}, item.text), h("span", { class: "menu-hint" }, item.hint)] : item.text)));
  details.append(summary, list);
  // Placed against the window, not its box: inside a scrolling table (overflow) it would be cut off.
  // Below the button, or above it when there is no room below; a scroll or resize closes it.
  const close = (e) => {
    if (e && e.type === "scroll" && list.contains(e.target)) return;
    details.open = false;
  };
  details.addEventListener("toggle", () => {
    if (!details.open) {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      return;
    }
    const r = summary.getBoundingClientRect();
    list.style.position = "fixed";
    list.style.left = "auto";
    list.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    const height = list.offsetHeight;
    const above = window.innerHeight - r.bottom < height + 12 && r.top > height + 12;
    list.style.top = `${above ? r.top - height - 4 : r.bottom + 4}px`;
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
  });
  return details;
}

/** What the server says about an installed provider kind (a folder of src/ai/providers/), or null. */
const kindInfo = (kind) => ((state.ai && state.ai.kinds) || []).find((k) => k.kind === kind) || null;
/** Providers a review stage can use right now: installed, and with a stored key when their kind needs one. */
const providerReady = (p) => {
  const kind = kindInfo(p.kind);
  return !!kind && p.installed !== false && (!kind.needsKey || (p.key && p.key.set));
};
// One open menu at a time; a click elsewhere closes it.
document.addEventListener("click", (e) => {
  for (const d of document.querySelectorAll("details.menu[open]")) if (!d.contains(e.target)) d.open = false;
});

const tick = (ok) => (ok ? "✓" : "✕");

// ---------- session ----------

async function boot() {
  document.getElementById("logout").addEventListener("click", async () => {
    await act(() => api("POST", "/logout"));
    showLogin();
  });
  window.addEventListener("hashchange", route);
  try {
    state.session = await request("/api/session").then((r) => r.json());
  } catch {
    return startFailed();
  }
  document.getElementById("version").textContent = `build ${state.session.version}`;
  // Said once after the reload that follows an update.
  let updated = null;
  try {
    const note = JSON.parse(sessionStorage.getItem(UPDATED_KEY) || "null");
    sessionStorage.removeItem(UPDATED_KEY);
    if (note && typeof note.text === "string") updated = note;
  } catch {
    // Storage blocked, or a note of an older version: nothing to say.
  }
  if (!state.session.authenticated) return showLogin(updated && `${updated.text}. Sign in to continue.`);
  if (updated) toast(`${updated.text}.`, !!updated.error);
  start().catch(startFailed);
}

/**
 * The page could not load what it needs (ReviewBot restarting, a proxy's error): it says so instead of
 * staying blank, and tries again by itself every few seconds.
 */
function startFailed() {
  // Signed out meanwhile: the sign-in form is what the page shows.
  if (state.session && !state.session.authenticated) return;
  stopEvents();
  const main = document.getElementById("main");
  main.replaceChildren(h("div", { class: "panel", role: "alert" }, OFFLINE, " ", h("button", { type: "button", class: "small", onclick: () => location.reload() }, "Retry")));
  clearTimeout(startFailed.timer);
  startFailed.timer = setTimeout(async () => {
    if (!state.session) return location.reload();
    if (!(await serverVersion())) return startFailed();
    start().catch(startFailed);
  }, 5000);
}

/** `note`: why the sign-in is asked for again (after an update). */
function showLogin(note) {
  stopEvents();
  // Not signed in any more: routing and the reconnect polling stop until the next sign-in.
  if (state.session) state.session.authenticated = false;
  document.getElementById("side").hidden = true;
  document.getElementById("banner").hidden = true;
  const main = document.getElementById("main");
  main.classList.add("bare");
  const error = h("div", { class: "error-text small", role: "alert" });
  const input = h("input", { type: "password", autocomplete: "current-password", required: true, autofocus: true });
  main.replaceChildren(
    h("div", { class: "login-wrap" },
      h("div", { class: "login" },
        h("div", { class: "logo" },
          h("img", { src: "/favicon.svg", alt: "", width: "44", height: "44" }),
          h("h1", {}, "Sign in to ReviewBot")),
        note ? h("div", { class: "callout", role: "status" }, icon("check"), h("div", {}, note)) : null,
        h("form", {
          onsubmit: async (e) => {
            e.preventDefault();
            error.textContent = "";
            try {
              const res = await api("POST", "/login", { password: input.value });
              state.session = { ...state.session, authenticated: true, defaultPassword: res.defaultPassword };
              // Signed in: a page that cannot load now says so and tries again, as at boot.
              start().catch(startFailed);
            } catch (err) {
              error.textContent = err.message;
            }
          },
        },
          h("label", {}, "Admin password", input),
          error,
          h("button", { class: "primary", type: "submit" }, "Sign in")),
        h("p", { class: "hint" }, "Forgot it? Run ", h("code", {}, "docker exec reviewbot reviewbot reset-password"), " to go back to the default.")))
  );
  input.focus();
}

async function start() {
  document.getElementById("side").hidden = false;
  document.getElementById("main").classList.remove("bare");
  const session = await request("/api/session").then((r) => r.json());
  state.session = session;
  const banner = document.getElementById("banner");
  banner.hidden = !session.defaultPassword;
  banner.replaceChildren("The admin password is still the default ", h("code", {}, "admin"), ". ", h("a", { href: "#/settings" }, "Change it now"), ".");
  await Promise.all([loadStatus(), loadConfig(), loadHelperMode()]);
  startEvents();
  route();
}

async function loadStatus() {
  state.status = await api("GET", "/status");
}

async function loadConfig() {
  state.config = await api("GET", "/config");
  renderSideRepos();
}

async function loadStats() {
  statsLoadedAt = Date.now();
  const data = await act(() => api("GET", "/stats?hours=24"));
  if (!data) return;
  state.stats = data.counts;
  renderSummary();
}

// ---------- live events ----------

function setConn(up) {
  state.connected = up;
  renderSideFoot();
}

/** The connection to the bot and, once connected, whether GitHub webhooks reach it. */
function renderSideFoot() {
  const up = !!state.connected;
  const forwarders = state.status ? state.status.forwarders : [];
  const down = forwarders.filter((f) => !f.up).length;
  document.getElementById("conn").classList.toggle("up", up && !down);
  document.getElementById("conn").classList.toggle("degraded", up && !!down);
  document.getElementById("conn-text").textContent = !up ? "Reconnecting…" : !forwarders.length ? "Live" : down ? `Live · ${down} webhook${down > 1 ? "s" : ""} down` : "Live · webhooks up";
}

/** The repositories under "Repositories" in the sidebar, the open one highlighted. */
function renderSideRepos() {
  const el = document.getElementById("side-repos");
  if (!el || !state.config) return;
  const hash = hashPath("");
  el.replaceChildren(...state.config.repos.map((r) => {
    const active = hash.toLowerCase() === `#/repos/${r.repo}`.toLowerCase();
    return h("a", { href: `#/repos/${r.repo}`, class: active ? "active" : null, "aria-current": active ? "page" : null, title: r.repo }, r.repo.split("/").pop());
  }));
}

/** Whether the page already said it was signed out while it keeps unsaved changes (said once, not at every retry). */
let signedOutSaid = false;

function startEvents(reconnect = false) {
  stopEvents();
  const es = new EventSource("/api/events");
  state.events = es;
  let opened = reconnect;
  es.onopen = () => {
    setConn(true);
    signedOutSaid = false;
    // A reconnect may reach a ReviewBot that was updated meanwhile, and the page missed what happened
    // while it was away (the configuration comes with the connection).
    if (opened) {
      checkVersionAfterReconnect();
      reloadAfterReconnect();
    }
    opened = true;
  };
  es.onerror = () => {
    setConn(false);
    connectionLost();
    // The browser reconnects by itself after a dropped connection, but gives up for good after an
    // error answer (a proxy's 502 while ReviewBot restarts, or 401 once the session ended): then this
    // page asks whether it is still signed in, and starts over if so.
    if (es.readyState === EventSource.CLOSED) {
      checkVersionAfterReconnect();
      setTimeout(async () => {
        if (state.events !== es) return;
        let session = null;
        try {
          session = await request("/api/session").then((r) => r.json());
        } catch {
          // Not answering: try again below.
        }
        if (state.events !== es) return;
        if (session && session.authenticated === false) {
          if (!(live.unsaved && live.unsaved())) return showLogin();
          // Unsaved changes stay on the page; it keeps asking until the person signs in again (in another tab).
          if (!signedOutSaid) toast(SIGNED_OUT, true);
          signedOutSaid = true;
        }
        startEvents(true);
      }, 3000);
    }
  };
  es.addEventListener("status", (e) => {
    const before = state.status;
    state.status = JSON.parse(e.data);
    holdFinished(before, state.status);
    forgetRuns();
    renderSideFoot();
    const page = currentPage();
    if (page === "dashboard") renderDashboardParts();
    if (page === "repos") renderReposList();
    if (live.status) live.status();
  });
  es.addEventListener("run", (e) => {
    const run = JSON.parse(e.data);
    const before = state.runs[run.id];
    state.runs[run.id] = run;
    // A run started or ended: the recent runs, the day's numbers and the history changed.
    if (!before || before.status !== run.status) {
      if (currentPage() === "dashboard") {
        refreshRecent();
        if (run.status !== "running") refreshStats();
      }
      if (live.history) refreshHistory();
    }
    const job = state.status && state.status.running.find((j) => run.repo === j.repo && run.number === j.number);
    if (job && run.status === "running") job.runId = run.id;
    const page = currentPage();
    if (page === "dashboard") renderRunning();
    if (page === "run" && location.hash.endsWith(run.id)) renderRunStages(run);
  });
  // Changes made elsewhere: in another tab, or by an agent over MCP.
  es.addEventListener("config", (e) => {
    const config = JSON.parse(e.data);
    const page = currentPage();
    if (live.config) live.config(config);
    else state.config = config;
    renderSideRepos();
    if (page === "dashboard") renderDashboardParts();
    if (page === "repos") renderReposList();
  });
  es.addEventListener("ai", (e) => {
    const data = JSON.parse(e.data);
    state.ai = data;
    if (live.ai) live.ai(data);
  });
  es.addEventListener("updater", (e) => {
    const updater = JSON.parse(e.data);
    watchUpdate(updater);
    if (live.updater) live.updater(updater);
  });
  es.addEventListener("databases", (e) => {
    if (live.databases) live.databases(JSON.parse(e.data));
  });
  es.addEventListener("tokens", (e) => {
    if (live.tokens) live.tokens(JSON.parse(e.data));
  });
  es.addEventListener("helpers", (e) => {
    if (live.helpers) live.helpers(JSON.parse(e.data));
  });
  es.addEventListener("log", (e) => {
    const entry = JSON.parse(e.data);
    const view = state.logView;
    if (view && view.runId === entry.runId && view.stream === entry.stream) appendLog(view, entry.text, entry.end);
  });
}

// ---------- restart after an update ----------

/**
 * An update restarts ReviewBot. From the moment it is coming (the updater announces the switch a few
 * seconds before it stops ReviewBot, or Update now was confirmed on this page) until the new version
 * answers, the whole page is dimmed under a card with a moving progress bar, and nothing behind it can
 * be used. The page also covers itself when ReviewBot stops answering for another reason (an update
 * it did not see coming). Once ReviewBot answers again the page reloads, as F5 does, so the new
 * version's UI runs, and a toast then says how it went. It asks /healthz, which needs no session.
 */
/** `distinct`: the switch goes to a version other than the running one, so that version answering proves it. */
/**
 * `dismissed`: `{ key }` of the switch (its image) the page stopped waiting for, by the user's choice
 * or the time limit, or null; it does not cover the page again while the updater still reports it,
 * also when the image has no id or version (an empty key). stopRestart keeps it.
 */
const restart = { requested: false, active: false, down: false, misses: 0, target: "", key: "", distinct: false, awaitingStatus: false, awaitingSince: 0, since: 0, timer: 0, reloading: false, dismissed: null };
/** Which switch a status is about: the image it goes to. */
const switchKey = (s) => (s && s.latest && (s.latest.id || s.latest.version)) || "";
const UPDATED_KEY = "reviewbot-updated";
const SLOW_RESTART_MS = 5 * 60_000;

/**
 * How long the restart has taken, for the overlay's text: it ticks every second by itself (the
 * polling only every few). Hidden from screen readers, which would otherwise hear it every second.
 */
const restartClock = () => h("span", { class: "restart-clock", "aria-hidden": "true" }, duration(restart.since));
let overlayKey = "";
let overlayTimer = 0;

/** `text` may hold a restartClock(). The card is redrawn only when what it says changes. */
function showOverlay(title, text, actions = []) {
  let el = document.getElementById("update-overlay");
  if (!el) {
    el = h("div", { id: "update-overlay", class: "update-overlay" },
      h("div", { class: "update-card", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "update-title", "aria-describedby": "update-text" }));
    document.body.append(el);
  }
  const content = h("span", { id: "update-text", role: "status", "aria-live": "polite" }, text);
  const key = JSON.stringify([title, content.textContent.replace(/\d+(h|m|s)/g, ""), actions.map((a) => a.textContent)]);
  if (el.hidden || key !== overlayKey) {
    overlayKey = key;
    el.firstChild.replaceChildren(
      h("strong", { id: "update-title" }, title),
      content,
      h("div", { class: "update-progress", "aria-hidden": "true" }, h("span")),
      ...(actions.length ? [h("div", { class: "update-actions" }, actions)] : []));
  }
  el.hidden = false;
  document.querySelector(".shell").inert = true;
  if (!overlayTimer) {
    overlayTimer = setInterval(() => {
      for (const clock of document.querySelectorAll(".restart-clock")) clock.textContent = duration(restart.since);
    }, 1000);
  }
}

function hideOverlay() {
  const el = document.getElementById("update-overlay");
  if (el) el.hidden = true;
  overlayKey = "";
  clearInterval(overlayTimer);
  overlayTimer = 0;
  document.querySelector(".shell").inert = false;
}

function startPolling() {
  if (restart.timer) return;
  restart.since = restart.since || Date.now();
  restart.timer = setInterval(pollRestart, 2000);
}

function stopRestart() {
  clearInterval(restart.timer);
  Object.assign(restart, { requested: false, active: false, down: false, misses: 0, target: "", key: "", distinct: false, awaitingStatus: false, awaitingSince: 0, since: 0, timer: 0 });
  hideOverlay();
}

/** Reloads the page like F5; the toast after it says `note`. */
function reloadPage(note) {
  if (restart.reloading) return;
  restart.reloading = true;
  clearInterval(restart.timer);
  showOverlay(note.error ? "ReviewBot is running again" : note.text, "Reloading the page…");
  try {
    sessionStorage.setItem(UPDATED_KEY, JSON.stringify(note));
  } catch {
    // Storage blocked: the page reloads without the toast.
  }
  setTimeout(() => location.reload(), 600);
}

const updatedTo = (version) => ({ text: `ReviewBot updated to ${version}` });
/** Whether this page already runs the image the updater switches to. */
const runsTarget = (s) => newVersion(s) && !!state.session && s.latest.version === state.session.version;
/**
 * Whether the switch goes to another version than the running one. An image rebuilt with the same
 * version string (or one without a version) cannot be told from the old one by the version it
 * answers with: how such a switch ended comes from the updater's final status ("error" or not).
 */
const newVersion = (s) => !!(s && s.latest && s.current && s.latest.version && s.current.version && s.latest.version !== s.current.version);
const UPDATE_FAILED = { text: "The update failed and the previous version runs again: see Updates", error: true };

/** Takes every state the updater reports: the coming switch covers the page and starts watching. */
function watchUpdate(u) {
  const s = u && u.status;
  if (restart.reloading || !u) return;
  // Only a switch the updater still reports on: a status left at "updating" by an updater that went
  // silent would otherwise cover every page, Updates (which explains it) included.
  if (s && s.state === "updating" && u.connection === "online") {
    // This page already runs the new version: it reloaded once that version answered, while the
    // updater still waits for it to be healthy before it reports the switch done. Nothing to wait for.
    if (!restart.active && runsTarget(s)) return;
    // The page stopped waiting for this switch (Stop waiting, or the time limit): it stays usable.
    if (!restart.active && restart.dismissed && restart.dismissed.key === switchKey(s)) return;
    restart.active = true;
    restart.target = imageText(s.latest);
    restart.distinct = newVersion(s);
    restart.key = switchKey(s);
    startPolling();
    // Back after a same-version switch and still told "updating": the wait for its outcome goes on, leavable.
    if (restart.awaitingStatus) return awaitOutcome("Waiting for the updater to report how the switch ended.");
    if (!restart.down) showOverlay(`Updating ReviewBot to ${restart.target}`, `${s.step ? `${capital(s.step)}. ` : ""}This page reloads by itself once the new version answers.`);
    return;
  }
  // Once a reporting updater says the switch is over (a settled state), the next one covers the page
  // again. A silent updater or a missing status says nothing about it and keeps the dismissal.
  if (s && u.connection === "online" && s.state !== "updating" && s.state !== "starting") restart.dismissed = null;
  if (restart.active) {
    // The switch ended while ReviewBot kept answering: a restart faster than the poll (another
    // version answers), or a failure before ReviewBot was stopped (the same one).
    if (!restart.down) {
      // How the switch ended, from a reporting updater that has settled: "error" is a failure, any
      // other settled state a done switch. A silent updater, no status or one still starting says nothing.
      const settled = !!s && u.connection === "online" && s.state !== "updating" && s.state !== "starting";
      const failedSwitch = settled && s.state === "error";
      serverVersion().then((version) => {
        if (!version || restart.down || restart.reloading) return;
        if (version !== state.session.version) return reloadPage(updatedTo(version));
        if (!restart.distinct) {
          // The same version string before and after: what answers proves nothing, the updater's status does.
          if (!settled) {
            // Not known yet: keep waiting, and ask the updater again at every poll.
            return awaitOutcome("Waiting for the updater to report how the switch ended.");
          }
          if (failedSwitch) {
            stopRestart();
            return toast(`${UPDATE_FAILED.text}.`, true);
          }
          return reloadPage(updatedTo(version));
        }
        // The same version as this page, and it is the one the switch went to: it succeeded.
        const succeeded = version === restart.target;
        stopRestart();
        if (!succeeded) toast(`${UPDATE_FAILED.text}.`, true);
      });
    }
    return;
  }
  if (!restart.requested) return;
  // Update now was confirmed here: the page is covered from the request on, while the updater reports.
  // Until the switch itself the page can always be used again; the switch covers it anyway.
  const keepWorking = [h("button", { type: "button", class: "small ghost", onclick: () => { restart.requested = false; hideOverlay(); } }, "Keep working meanwhile")];
  if (u.connection !== "online") {
    stopRestart();
    toast("The updater is not reporting, so the update cannot start now: see Updates.", true);
  } else if (u.pending || (s && s.state === "checking")) {
    showOverlay("Updating ReviewBot", s && s.state === "checking" && !u.pending ? `${capital(s.step || "checking the registry")}…` : "The updater picks up the request within seconds…", keepWorking);
  } else if (s && s.state === "waiting-idle") {
    showOverlay(`Updating ReviewBot to ${imageText(s.latest)}`, updaterLine(u), keepWorking);
  } else {
    stopRestart();
    if (s && s.state === "error") toast("The update did not start: see Updates.", true);
    else toast("ReviewBot is already up to date.");
  }
}

/** The version ReviewBot answers with now, or "" while it does not answer. */
async function serverVersion() {
  try {
    const res = await fetch("/healthz", { cache: "no-store" });
    const body = await res.json();
    if (res.ok && body.ok) return String(body.version || "?");
  } catch {
    // Not answering: it is restarting.
  }
  return "";
}

/** The live events dropped: ReviewBot may be restarting, which the polling finds out. */
function connectionLost() {
  if (state.session && state.session.authenticated) startPolling();
}

/**
 * After the live events reconnect: another version answers (an update this page never saw start),
 * so the page reloads to run that version's UI.
 */
async function checkVersionAfterReconnect() {
  if (restart.reloading || !state.session) return;
  const version = await serverVersion();
  if (version && version !== state.session.version) reloadPage(updatedTo(version));
}

/**
 * A page back after a same-version switch waits for the updater to say how it ended. The wait can
 * always be left, and ends by itself after SLOW_RESTART_MS with the outcome unknown.
 */
function awaitOutcome(text) {
  // The limit counts from when the wait for the outcome began (ReviewBot answering again), not from
  // the start of the switch: a long restart must not end the wait before the updater was asked.
  if (!restart.awaitingStatus) restart.awaitingSince = Date.now();
  restart.awaitingStatus = true;
  if (outcomeTimedOut()) return;
  showOverlay(`Updating ReviewBot to ${restart.target}`, text, [h("button", { type: "button", class: "small ghost", onclick: dismissSwitch }, "Stop waiting")]);
}

/** Stops waiting for this switch for good: later "updating" reports of it no longer cover the page. */
function dismissSwitch() {
  const key = restart.key;
  stopRestart();
  restart.dismissed = { key };
}

/** The wait for the outcome took too long: it stops, and the page says the outcome is unknown. */
function outcomeTimedOut() {
  if (!restart.awaitingStatus || Date.now() - restart.awaitingSince <= SLOW_RESTART_MS) return false;
  dismissSwitch();
  toast("ReviewBot runs again, but the updater did not report how the update ended: see Updates.", true);
  return true;
}

/** The updater's status as it is now, for a page that waits for how a switch ended. */
async function askUpdater() {
  try {
    watchUpdate(await api("GET", "/updater"));
  } catch {
    // Not answering this time: the next poll asks again.
  }
}

async function pollRestart() {
  if (restart.reloading) return;
  const version = await serverVersion();
  if (!version) {
    // One missed answer is not a restart yet.
    if (++restart.misses < 2 && !restart.active) return;
    restart.down = true;
    const slow = Date.now() - restart.since > SLOW_RESTART_MS;
    showOverlay(restart.active ? `Updating ReviewBot to ${restart.target}` : "ReviewBot is not answering", slow
      ? ["This takes longer than usual (", restartClock(), "). The page keeps waiting; if it lasts, see docker logs reviewbot-updater on the server."]
      : [`${restart.active ? "ReviewBot is restarting" : "It is probably restarting for an update"} (`, restartClock(), "). This page reloads by itself once it answers."],
    slow ? [h("button", { type: "button", class: "small ghost", onclick: dismissSwitch }, "Stop waiting")] : []);
    return;
  }
  restart.misses = 0;
  if (version !== state.session.version) return reloadPage(updatedTo(version));
  // Still the old process, before the updater stopped it; or back after a same-version switch and
  // waiting for how it ended, asked at every poll (its final status may have come before the wait).
  if (restart.active && !restart.down) {
    if (restart.awaitingStatus && !outcomeTimedOut()) await askUpdater();
    return;
  }
  // The version this page runs is the one the switch went to: it succeeded, nothing to reload.
  if (restart.active && restart.distinct && version === restart.target) return stopRestart();
  if (restart.active && !restart.distinct) {
    // The same version string before and after: what answers cannot tell a done switch from a
    // rollback. ReviewBot is back, so the page asks the updater how the switch ended (watchUpdate).
    restart.down = false;
    awaitOutcome("ReviewBot answers again; waiting for the updater to report how the switch ended.");
    if (!outcomeTimedOut()) await askUpdater();
    return;
  }
  // The previous version is back: the update was rolled back.
  if (restart.active) return reloadPage(UPDATE_FAILED);
  // It answers again (or never stopped): a dropped connection, not an update.
  const wasDown = restart.down;
  stopRestart();
  if (wasDown) toast("ReviewBot answers again.");
}

// Bursts of events (a stage finishing posts several) cause one reload, not many.
const refreshRecent = debounced(() => loadRecent(), 500);
const refreshStats = debounced(() => { loadStats(); loadActivity(); }, 500);
const refreshHistory = debounced(() => live.history && live.history(), 800);

/**
 * After the live events come back: what the open page shows may have changed meanwhile (a run ended,
 * output was written), so a page without anything typed into it is drawn again.
 */
function reloadAfterReconnect() {
  const page = currentPage();
  if ((page === "run" || page === "dashboard") && !editing()) route();
}

/** The address after `#`, decoded; as typed when it does not decode (`#/runs/%E9`), so a bad link never throws. */
function hashPath(empty) {
  const hash = location.hash || empty;
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

/** Runs kept for the page: the running and held ones and the open run; finished ones the page no longer shows are dropped. */
function forgetRuns() {
  const keep = new Set();
  for (const job of [...state.status.running, ...state.held.map((x) => x.job)]) if (job.runId) keep.add(job.runId);
  if (currentPage() === "run") keep.add(hashPath("").slice("#/runs/".length));
  for (const id of Object.keys(state.runs)) if (!keep.has(id) && state.runs[id].status !== "running") delete state.runs[id];
}

function stopEvents() {
  if (state.events) state.events.close();
  state.events = null;
}

/** Lines that explain a failure, for "Errors only". */
const ERROR_LINE = /error|fail|✗|✕|exception|panic|fatal|timed out|ERR!|denied|not found|exit code [1-9]/i;

function logText(view) {
  if (!view.errorsOnly) return view.text;
  const lines = view.text.split("\n").filter((l) => ERROR_LINE.test(l));
  return lines.length ? `${lines.join("\n")}\n` : "No error lines.";
}

/**
 * Live output for the shown log, drawn once per frame however many pieces arrive: a busy stage sends
 * dozens a second, and each draw lays out the whole log. With Follow on (or already at the bottom) it
 * stays scrolled down.
 */
function appendLog(view, text, end) {
  if (view.loading) {
    view.during.push({ text, end });
    return;
  }
  view.text += text;
  view.pending += text;
  // Keeps the page fast during long runs.
  if (view.text.length > 400000) view.text = view.text.slice(-300000);
  if (!view.frame) view.frame = requestAnimationFrame(() => drawLog(view));
}

function drawLog(view) {
  view.frame = 0;
  const el = view.el;
  const text = view.pending;
  view.pending = "";
  if (!text || state.logView !== view || !el.isConnected) return;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  // The first output replaces "No output yet."; a log grown too long is redrawn from its kept end.
  if (view.placeholder || view.errorsOnly || view.shown + text.length > 400000) {
    view.placeholder = false;
    // Cut well below the limit, or every next piece would redraw it all again.
    if (view.shown + text.length > 400000) view.text = view.text.slice(-300000);
    const shown = logText(view);
    el.textContent = shown;
    view.shown = shown.length;
  } else {
    el.append(document.createTextNode(text));
    view.shown += text.length;
  }
  if ((state.follow && el.id === "live-log-pre") || atBottom) el.scrollTop = el.scrollHeight;
}

// ---------- routing ----------

function currentPage() {
  const hash = location.hash || "#/";
  if (hash.startsWith("#/runs/")) return "run";
  if (hash.startsWith("#/history")) return "history";
  if (hash.startsWith("#/repos/")) return "repo";
  if (hash.startsWith("#/repos")) return "repos";
  if (hash.startsWith("#/settings")) return "settings";
  if (hash.startsWith("#/updates")) return "updates";
  if (hash.startsWith("#/helpers")) return "helpers";
  return "dashboard";
}

/** Counts the pages drawn: a page drawn after an await checks it is still the current one (`stale`). */
let routeGen = 0;
const stale = (gen) => gen !== routeGen;

function route() {
  if (!state.session || !state.session.authenticated) return;
  routeGen++;
  state.logView = null;
  for (const key of Object.keys(live)) delete live[key];
  const page = currentPage();
  renderSideRepos();
  for (const a of document.querySelectorAll("[data-nav]")) {
    const active = a.dataset.nav === page || (page === "repo" && a.dataset.nav === "repos") || (page === "run" && a.dataset.nav === "history");
    a.classList.toggle("active", active);
    if (active) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const main = document.getElementById("main");
  main.classList.remove("bare");
  main.replaceChildren();
  const hash = hashPath("#/");
  if (state.helperMode?.on && page !== "settings" && page !== "updates") renderHelperOverview(main);
  else if (page === "dashboard") renderDashboard(main);
  else if (page === "history") renderHistory(main);
  else if (page === "run") renderRun(main, hash.slice("#/runs/".length));
  else if (page === "repos") renderRepos(main);
  else if (page === "repo") renderRepo(main, hash.slice("#/repos/".length));
  else if (page === "settings") renderSettings(main);
  else if (page === "updates") renderUpdates(main);
  else if (page === "helpers") renderHelpers(main);
}

function pageHead(title, sub, ...actions) {
  return h("header", { class: "page-head" },
    h("div", { class: "titles" }, h("h1", {}, title), sub ? h("div", { class: "sub" }, sub) : null),
    actions);
}

// ---------- dashboard ----------

function renderDashboard(main) {
  main.append(
    pageHead("Overview", h("span", { id: "overview-sub" }, overviewSub()), h("div", { class: "actions" }, h("div", { class: "actions", id: "controls" }), runForm())),
    h("section", { class: "tiles", id: "summary", "aria-label": "Summary" }),
    h("div", { class: "cols" },
      h("div", { class: "col-main" },
        h("section", { class: "panel", id: "running" }),
        h("section", { class: "panel flush", id: "live-log", "aria-label": "Live log", hidden: true },
          h("div", { class: "log-head" },
            h("span", { class: "kicker" }, "Live log"),
            h("div", { class: "tabs", id: "live-tabs" }),
            h("span", { class: "spacer" }),
            h("label", { class: "check small" }, h("input", { type: "checkbox", checked: state.follow, onchange: (e) => {
              state.follow = e.target.checked;
              const pre = document.getElementById("live-log-pre");
              if (state.follow && pre) pre.scrollTop = pre.scrollHeight;
            } }), "Follow"),
            h("a", { id: "live-log-download", class: "small" }, "Download"),
            h("a", { id: "live-log-link", class: "small" }, "Open run")),
          h("pre", { class: "log", id: "live-log-pre" }))),
      h("aside", { class: "col-side" },
        h("section", { class: "panel", id: "queue", "aria-labelledby": "queue-h" },
          h("div", { class: "panel-head" }, h("h2", { id: "queue-h" }, "Queue ", h("span", { class: "muted", id: "queue-count" }))),
          h("div", { id: "queue-list" })),
        h("section", { class: "panel activity", id: "activity", "aria-labelledby": "activity-h" }),
        h("section", { class: "panel", id: "recent" }),
        h("section", { class: "panel", id: "repos-mini" })))
  );
  renderDashboardParts();
  loadRecent();
  loadStats();
  loadActivity();
}

/** Which check of its pull request a run is ("attempt 3"), or null for a run without one (stale). */
const attemptChip = (run) => (run && run.attempt ? h("span", { class: "attempt", title: `The ${ordinal(run.attempt)} check of this pull request` }, `attempt ${run.attempt}`) : null);
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;

async function loadRecent() {
  const data = await act(() => api("GET", "/runs?limit=8"));
  if (!data || currentPage() !== "dashboard") return;
  const el = document.getElementById("recent");
  el.replaceChildren(
    h("div", { class: "panel-head" }, h("h2", {}, "Recent runs"), h("a", { href: "#/history", class: "small" }, "All runs")),
    data.runs.length
      ? h("ul", { class: "list" }, data.runs.map((r) =>
          h("li", {},
            h("div", { class: "grow" },
              h("div", { class: "pr-line" }, h("a", { href: `#/runs/${r.id}` }, `${r.repo.split("/").pop()}#${r.number}`), attemptChip(r)),
              r.title ? h("div", { class: "title" }, r.title) : null,
              h("div", { class: "meta" }, h("span", { class: "mono" }, short(r.sha)), " · ", agoText(r.startedAt), " · ", r.finishedAt ? duration(r.startedAt, r.finishedAt) : durationText(r.startedAt))),
            runBadge(r))))
      : h("div", { class: "empty" }, "No runs yet.")
  );
}

// ---------- activity map ----------

/** How many days the activity map on the overview shows, one row each (today on top). */
const ACTIVITY_DAYS = 7;

async function loadActivity() {
  const data = await act(() => api("GET", `/activity?days=${ACTIVITY_DAYS}`));
  if (!data || currentPage() !== "dashboard") return;
  state.activity = data;
  renderActivity();
}

/** A local day's key, so runs fall into the browser's own days and hours. */
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const pad2 = (n) => String(n).padStart(2, "0");

/**
 * The runs that ended over the last days, by local day and hour: merged, not merged (failed,
 * conflict, error, not reviewed) and the rest that ended without a verdict on the code (passed
 * but not merged, cancelled). Superseded, stale and requeued runs are not outcomes and are left out.
 */
function activityGrid(data, now = new Date()) {
  const days = [];
  for (let i = 0; i < ACTIVITY_DAYS; i++) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    days.push({ date, key: dayKey(date), hours: Array.from({ length: 24 }, () => ({ merged: 0, failed: 0, conflict: 0, error: 0, notReviewed: 0, passed: 0, cancelled: 0 })) });
  }
  const byKey = new Map(days.map((d) => [d.key, d]));
  for (const run of data.runs) {
    const at = new Date(run.at);
    const day = byKey.get(dayKey(at));
    if (!day) continue;
    const cell = day.hours[at.getHours()];
    if (run.notReviewed) cell.notReviewed++;
    else if (run.status in cell) cell[run.status]++;
  }
  for (const day of days) for (const cell of day.hours) cell.not = cell.failed + cell.conflict + cell.error + cell.notReviewed;
  return days;
}

/** How bright a cell is for its number of pull requests, in four steps like a contribution map. */
const activityLevel = (n, max) => (n <= 0 || !max ? 0 : n / max <= 0.25 ? 0.35 : n / max <= 0.5 ? 0.55 : n / max <= 0.75 ? 0.78 : 1);

function renderActivity() {
  const el = document.getElementById("activity");
  const data = state.activity;
  if (!el || !data) return;
  const now = new Date();
  const days = activityGrid(data, now);
  let max = 0;
  let merged = 0;
  let not = 0;
  const byHour = Array.from({ length: 24 }, () => ({ merged: 0, not: 0 }));
  for (const day of days) day.hours.forEach((c, hour) => {
    max = Math.max(max, c.merged + c.not);
    merged += c.merged;
    not += c.not;
    byHour[hour].merged += c.merged;
    byHour[hour].not += c.not;
  });
  const maxHour = Math.max(0, ...byHour.map((x) => x.merged + x.not));
  const tip = h("div", { class: "activity-tip", role: "tooltip", id: "activity-tip", hidden: true });
  const grid = h("div", { class: "activity-grid", onmouseleave: () => (tip.hidden = true) });

  const show = (cellEl, lines) => {
    tip.replaceChildren(...lines);
    tip.hidden = false;
    const left = cellEl.offsetLeft + cellEl.offsetWidth / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(-8, Math.min(grid.clientWidth - tip.offsetWidth + 8, left))}px`;
    const below = cellEl.offsetTop + cellEl.offsetHeight + 6;
    tip.style.top = `${below + tip.offsetHeight <= grid.clientHeight + 60 ? below : cellEl.offsetTop - tip.offsetHeight - 6}px`;
  };
  const tipLines = (day, hour, c) => {
    const when = `${day.date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} · ${pad2(hour)}:00–${pad2((hour + 1) % 24)}:00`;
    const head = h("div", { class: "activity-tip-when" }, when);
    const start = new Date(day.date.getFullYear(), day.date.getMonth(), day.date.getDate(), hour).getTime();
    if (start > now.getTime()) return [head, h("div", { class: "muted" }, "Not yet.")];
    if (data.historyFrom && start + 3600_000 <= data.historyFrom) return [head, h("div", { class: "muted" }, "Not in the history: older runs were deleted (Settings, run history).")];
    const why = [c.failed && `${c.failed} failed`, c.conflict && `${c.conflict} conflict`, c.error && `${c.error} error`, c.notReviewed && `${c.notReviewed} not reviewed`].filter(Boolean);
    const other = [c.passed && `${c.passed} passed, not merged`, c.cancelled && `${c.cancelled} cancelled`].filter(Boolean);
    if (!c.merged && !c.not && !other.length) return [head, h("div", { class: "muted" }, "No pull requests finished.")];
    return [
      head,
      h("div", { class: "activity-tip-row" }, h("span", { class: "ok-text" }, "Merged"), h("span", { class: "mono" }, String(c.merged))),
      h("div", { class: "activity-tip-row" }, h("span", { class: "fail-text" }, "Not merged"), h("span", { class: "mono" }, String(c.not))),
      why.length ? h("div", { class: "activity-tip-why" }, why.join(" · ")) : null,
      other.length ? h("div", { class: "activity-tip-other" }, other.join(" · ")) : null
    ].filter(Boolean);
  };

  days.forEach((day, i) => {
    const rowMerged = day.hours.reduce((s, c) => s + c.merged, 0);
    const rowNot = day.hours.reduce((s, c) => s + c.not, 0);
    const label = i === 0 ? "Today" : day.date.toLocaleDateString("en-US", { weekday: "short" });
    grid.append(
      h("div", { class: `activity-day${i === 0 ? " today" : ""}`, title: day.date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) }, label),
      ...day.hours.map((c, hour) => {
        const start = new Date(day.date.getFullYear(), day.date.getMonth(), day.date.getDate(), hour).getTime();
        const future = start > now.getTime();
        const lost = !future && data.historyFrom && start + 3600_000 <= data.historyFrom;
        const total = c.merged + c.not;
        const cls = `activity-cell${future ? " future" : ""}${lost ? " lost" : ""}`;
        const lines = tipLines(day, hour, c);
        const cell = h("button", {
          type: "button",
          class: cls,
          "aria-label": `${lines[0].textContent}: ${c.merged} merged, ${c.not} not merged`,
          "aria-describedby": "activity-tip",
          onmouseenter: (e) => show(e.currentTarget, tipLines(day, hour, c)),
          onfocus: (e) => show(e.currentTarget, tipLines(day, hour, c)),
          onblur: () => (tip.hidden = true)
        },
        total ? h("span", { class: "ok-part", style: { height: `${(c.merged / total) * 100}%`, opacity: String(activityLevel(total, max)) } }) : null,
        total ? h("span", { class: "fail-part", style: { height: `${(c.not / total) * 100}%`, opacity: String(activityLevel(total, max)) } }) : null);
        return cell;
      }),
      h("div", { class: "activity-sum mono" }, h("span", { class: "ok-text" }, String(rowMerged)), h("span", { class: "muted" }, "/"), h("span", { class: "fail-text" }, String(rowNot))));
  });

  const barH = (n) => (maxHour ? Math.round((n / maxHour) * 22) : 0);
  el.replaceChildren(
    h("div", { class: "panel-head" },
      h("h2", { id: "activity-h" }, "Activity ", h("span", { class: "muted" }, `· ${ACTIVITY_DAYS} days`)),
      h("span", { class: "activity-total" }, h("span", { class: "ok-text" }, `${merged} merged`), " · ", h("span", { class: "fail-text" }, `${not} not merged`))),
    h("div", { class: "activity-wrap" }, grid, tip),
    h("div", { class: "activity-grid activity-hours", "aria-hidden": "true" },
      h("div", { class: "activity-day" }, "by hour"),
      ...byHour.map((x) => {
        const total = barH(x.merged + x.not);
        const ok = x.merged + x.not ? Math.round((total * x.merged) / (x.merged + x.not)) : 0;
        return h("div", { class: "activity-bar", title: `${x.merged} merged, ${x.not} not merged` },
          h("span", { class: "ok-part", style: { height: `${ok}px` } }),
          h("span", { class: "fail-part", style: { height: `${total - ok}px` } }));
      }),
      h("div", { class: "activity-day right" }, "per day")),
    h("div", { class: "activity-grid activity-axis", "aria-hidden": "true" },
      h("div", {}),
      ...Array.from({ length: 24 }, (_, hour) => h("div", { class: "mono" }, hour % 6 === 0 ? pad2(hour) : "")),
      h("div", {})),
    h("div", { class: "activity-legend" },
      h("span", { class: "activity-key" }, h("span", { class: "swatch ok" }), "merged"),
      h("span", { class: "activity-key" }, h("span", { class: "swatch fail" }), "not merged"),
      h("span", { class: "spacer" }),
      h("span", {}, "brighter = more PRs")),
    ...(data.historyFrom ? [h("div", { class: "activity-note" }, "The run history is full: hatched hours are older than the oldest run kept.")] : [])
  );
}

/** How many pull requests run at once (the setting), and the merge rule. */
function overviewSub() {
  const max = state.status ? state.status.maxParallelRuns : state.config ? state.config.settings.maxParallelRuns : 0;
  const parallel = max === 1 ? "One pull request at a time." : max ? `Up to ${max} pull requests at a time.` : "";
  return `${parallel} Each merges only when every stage passed.`.trim();
}

const jobKey = (j) => `${j.repo.toLowerCase()}#${j.number}`;
const jobName = (j) => `${j.repo.split("/").pop()}#${j.number}`;

function renderDashboardParts() {
  const sub = document.getElementById("overview-sub");
  if (sub) sub.textContent = overviewSub();
  renderRunning();
  renderControls();
  renderSummary();
  renderQueue();
  renderReposMini();
}

function renderSummary() {
  const status = state.status;
  const el = document.getElementById("summary");
  if (!status || !el) return;
  const jobs = status.running;
  const job = jobs[0];
  const run = job && job.runId ? state.runs[job.runId] : null;
  const up = status.forwarders.filter((f) => f.up).length;
  const names = jobs.slice(0, 3).map(jobName).join(", ") + (jobs.length > 3 ? ` +${jobs.length - 3}` : "");
  const settings = state.config ? state.config.settings : null;
  const tile = (kicker, value, note) => h("div", { class: "tile" }, h("div", { class: "kicker" }, kicker), h("div", { class: "value" }, value), h("div", { class: "note" }, note));
  el.replaceChildren(
    tile("Now", jobs.length ? `${jobs.length} / ${status.maxParallelRuns} running` : status.paused ? "Paused" : "Idle",
      jobs.length === 1 ? `${jobName(job)}${run ? ` · ${duration(run.startedAt)}` : ""}${status.paused ? " · paused" : ""}`
        : jobs.length ? `${names}${status.paused ? " · paused" : ""}`
        : status.paused ? "nothing new starts" : "waiting for pull requests"),
    tile("Queue", `${status.waiting.length} waiting`, status.waiting.length ? `next: ${status.waiting[0].repo.split("/").pop()}#${status.waiting[0].number}` : "empty"),
    dayTile(tile),
    tile("Webhooks", status.forwarders.length ? `${up} / ${status.forwarders.length} live` : "—",
      settings && settings.fallbackPollMinutes ? `catch-up scan every ${settings.fallbackPollMinutes} min` : "catch-up scan off"));
}

/** The last 24 hours: merged, and what did not make it. */
function dayTile(tile) {
  const c = state.stats;
  if (!c) return tile("Last 24 h", "…", "");
  const merged = c.merged || 0;
  const failed = Math.max(0, (c.failed || 0) + (c.conflict || 0) + (c.error || 0) - (c.not_reviewed || 0));
  const rest = [failed ? `${failed} failed` : null, c.not_reviewed ? `${c.not_reviewed} not reviewed` : null, c.passed ? `${c.passed} passed, not merged` : null, c.cancelled ? `${c.cancelled} cancelled` : null].filter(Boolean);
  return tile("Last 24 h", `${merged} merged`, rest.length ? rest.join(" · ") : "nothing failed");
}

/** How long a finished pull request stays under "Now running", so its end (the databases dropped) shows. */
const HOLD_MS = 5000;

/** The pull requests that left the running ones with a run: held on the overview for HOLD_MS. */
function holdFinished(before, now) {
  if (!before) return;
  const running = new Set(now.running.map(jobKey));
  const until = Date.now() + HOLD_MS;
  for (const j of before.running) {
    if (!j.runId || running.has(jobKey(j))) continue;
    state.held = state.held.filter((x) => jobKey(x.job) !== jobKey(j));
    state.held.push({ job: j, until });
  }
}

/** The pull requests shown under "Now running": the running ones, then the ones held after they finished. */
function shownJobs(status) {
  const now = Date.now();
  const running = new Set(status.running.map(jobKey));
  state.held = state.held.filter((x) => x.until > now && !running.has(jobKey(x.job)));
  clearTimeout(state.holdTimer);
  if (state.held.length) state.holdTimer = setTimeout(renderRunning, Math.min(...state.held.map((x) => x.until)) - now + 50);
  return [...status.running, ...state.held.map((x) => x.job)];
}

/** A job of shownJobs that finished: it is only shown, it no longer runs. */
const isHeld = (j) => state.held.some((x) => x.job === j);

function renderRunning() {
  const status = state.status;
  if (!status || !document.getElementById("running")) return;
  const running = document.getElementById("running");
  const jobs = shownJobs(status);
  // The pull request shown: the one picked, else the one that started first.
  const job = jobs.find((j) => jobKey(j) === state.selectedJob) || jobs[0];
  state.selectedJob = job ? jobKey(job) : null;
  if (!job) {
    running.replaceChildren(
      h("h2", {}, "Now running"),
      h("div", { class: "idle" }, dot(status.paused ? "cancelled" : ""), status.paused ? "Paused: nothing new starts. The queue keeps collecting pull requests." : "Idle. A pull request starts here as soon as it is opened or pushed."));
    document.getElementById("live-log").hidden = true;
    state.logView = null;
    state.liveRunId = null;
    return;
  }
  const run = job.runId ? state.runs[job.runId] : null;
  const held = isHeld(job);
  // replaceChildren, unlike h(), would show a null as the text "null".
  running.replaceChildren(...[
    jobs.length > 1 ? runningPicker(jobs, job) : h("h2", {}, "Now running"),
    h("div", { class: "row between" },
      h("div", { class: "row" }, badge(held && run ? run.status : "running"),
        h("span", { class: "muted small row-inline" }, job.reason, run && run.attempt ? [" · ", attemptChip(run)] : null, run ? ` · started ${ago(run.startedAt)}` : "")),
      h("div", { class: "row" },
        run ? h("a", { class: "button small", href: `#/runs/${run.id}` }, "Open run") : null,
        held ? null : h("button", { class: "small danger", onclick: () => cancelPr(job.repo, job.number) }, "Cancel"))),
    h("h2", { class: "now-title" }, job.title || `${job.repo}#${job.number}`),
    h("div", { class: "muted small" },
      external(prUrl(job.repo, job.number), `${job.repo}#${job.number}`), " · head ",
      external(commitUrl(job.repo, job.sha), short(job.sha), "mono"),
      run && run.baseSha ? ` · base ${short(run.baseSha)}` : ""),
    run ? timeline(run, (stream) => selectLiveStream(run, stream), state.selectedStream) : h("div", { class: "empty" }, "Preparing…"),
    run ? gate(run) : null,
  ].filter(Boolean));
  if (run) renderLiveTabs(run);
  if (run && state.liveRunId !== run.id) {
    state.liveRunId = run.id;
    const active = run.stages.find((s) => s.state === "running");
    selectLiveStream(run, active ? active.id : "job");
  }
}

/** The running pull requests as tabs; the picked one is shown below with its live log. */
function runningPicker(jobs, selected) {
  const pick = (j) => {
    state.selectedJob = jobKey(j);
    renderRunning();
  };
  return h("div", { class: "now-picker" },
    h("div", { class: "panel-head" }, h("h2", {}, "Now running ", h("span", { class: "muted" }, `${state.status.running.length} / ${state.status.maxParallelRuns}`))),
    h("div", { class: "tabs", role: "tablist", "aria-label": "Running pull requests" }, jobs.map((j) => {
      const run = j.runId ? state.runs[j.runId] : null;
      const active = run && run.stages.find((s) => s.state === "running");
      const on = j === selected;
      const held = isHeld(j) && run;
      return h("button", { type: "button", role: "tab", "aria-selected": on ? "true" : "false", class: `tab now-tab${on ? " active" : ""}`, title: j.title || `${j.repo}#${j.number}`, onclick: () => pick(j) },
        dot(held ? run.status : "running"),
        h("span", {}, jobName(j)),
        h("span", { class: "muted" }, held ? label(run.status) : run ? `${active ? `${active.name} · ` : ""}${duration(run.startedAt)}` : "preparing"));
    })));
}

const num = (n) => Number(n || 0).toLocaleString("en-US");
const METHODS = { merge: "merge commit", squash: "squash", rebase: "rebase" };

/** A run's stage as configured now (the run record keeps only what the UI needs live). */
function stageConfig(repo, id) {
  const r = state.config && state.config.repos.find((x) => x.repo === repo);
  return r ? r.stages.find((s) => s.id === id) : undefined;
}

/** Short facts next to a stage's name: what kind of work it is. */
/** The mark of a stage that stops when another stage fails (`stopIfOthersFail`). */
function stopChip(short) {
  const c = chip(short ? "⊘ stops" : "⊘ stops if another fails", "stop-chip");
  c.title = "Stops as soon as another stage fails";
  return c;
}

/**
 * The chips under a stage's name on a run's timeline (its only caller). Its group is not among them:
 * the timeline draws the groups as brackets at the left. The stage cards add groupChip themselves.
 */
function stageChips(repo, s) {
  const cfg = stageConfig(repo, s.id);
  const chips = [];
  if (cfg && cfg.stopIfOthersFail) chips.push(stopChip(true));
  if (s.kind === "command") {
    const steps = s.steps ? s.steps.length : cfg && cfg.steps ? cfg.steps.length : 0;
    const repoCfg = state.config && state.config.repos.find((x) => x.repo === repo);
    const own = cfg && repoCfg ? (repoCfg.databases || []).filter((d) => dbMode(cfg, d.id) === "own").map((d) => d.id) : [];
    if (own.length) chips.push(chip(`own ${own.join(", ")}`));
    if (cfg && cfg.workspace === "own") chips.push(chip("own checkout"));
    else if (steps) chips.push(chip(`${steps} step${steps === 1 ? "" : "s"}`));
  } else {
    const chain = stageProvidersOf(cfg);
    chips.push(chain.length > 1 ? orderChip(chain) : nameChip((cfg && cfg.model) || (chain[0] ? chain[0].model : "AI")));
  }
  return chips;
}

/** A chip whose text is cut with an ellipsis when the column is narrow; the whole text is its tooltip. */
function nameChip(text, more) {
  return h("span", { class: "chip name-chip", title: text }, h("span", { class: "chip-name" }, text), more || null);
}

/** A review order in one chip of fixed shape: the first provider and how many follow ("Claude API +2"). */
function orderChip(chain, suffix) {
  const order = chain.map((p, i) => `${i + 1}. ${p.name}`).join("\n");
  const el = nameChip(chain[0].name, h("span", { class: "chip-more" }, `+${chain.length - 1}`));
  if (suffix) el.append(h("span", { class: "chip-suffix" }, suffix));
  el.title = `Review order:\n${order}`;
  return el;
}

/** A review's batches: how many are done, and which run now (records from before parallel batches have `batch`). */
function batchText(r) {
  if (r.batchesDone === undefined) return `batch ${r.batch || 1} / ${r.batches}`;
  const now = r.reviewing && r.reviewing.length ? ` · reviewing ${r.reviewing.join(", ")}` : "";
  // The first part of an incremental retry: only the batches that failed last time, the others later.
  if (r.retry) return `${r.batchesDone} / ${r.retry.batches} that failed last time (of ${r.batches} batches)${now}`;
  // The rest of it: the other batches, counted on their own.
  if (r.earlier) return `${r.batchesDone - r.earlier} / ${r.batches - r.earlier} other batches done (${r.earlier} reviewed first)${now}`;
  return `${r.batchesDone} / ${r.batches} batches done${now}`;
}

/** What a running stage is doing, in a few words. */
function runningText(s) {
  if (s.review && s.review.batches) {
    const r = s.review;
    return `${batchText(r)} · ${num(r.linesRead)} / ${num(r.retry ? r.retry.lines : r.lines)} lines read`;
  }
  if (s.steps && s.steps.length) {
    const i = s.steps.findIndex((x) => x.state === "running");
    if (i >= 0) return `${s.steps[i].name} · step ${i + 1} / ${s.steps.length} · ${duration(s.startedAt)}`;
  }
  return `running · ${duration(s.startedAt)}`;
}

/**
 * A stage's bar text in as few words as possible, the count first (the full text is its tooltip):
 * "3/47 batches", "3/19 batches (retry)", "7/8 Unit tests", or how long a finished stage took.
 */
/** A stage stopped because another stage failed ("Cancelled: <id> failed"), not by a person or a timeout. */
const stoppedByOther = (s) => s.state === "cancelled" && /^Cancelled: \S+ failed$/.test(s.description || "");
/** The bar's classes: a stage stopped by another's failure is drawn quieter than one that failed. */
const barState = (s) => (stoppedByOther(s) ? "cancelled stopped" : s.state);

function barText(s) {
  const r = s.review;
  if ((s.state === "running" || s.state === "pending") && r && r.batches) {
    if (r.batchesDone === undefined) return `${r.batch || 1}/${r.batches} batches`;
    if (r.retry) return `${r.batchesDone}/${r.retry.batches} batches (retry)`;
    return r.earlier ? `${r.batchesDone - r.earlier}/${r.batches - r.earlier} batches` : `${r.batchesDone}/${r.batches} batches`;
  }
  if (s.state === "running") {
    const i = s.steps ? s.steps.findIndex((x) => x.state === "running") : -1;
    return i >= 0 ? `${i + 1}/${s.steps.length} ${s.steps[i].name}` : "running";
  }
  if (s.state === "pending") return s.description;
  const took = duration(s.startedAt, s.finishedAt || Date.now());
  if (stoppedByOther(s)) return `${took} · stopped`;
  return s.state === "success" || s.state === "failure" || s.state === "error" ? took : `${label(s.state)} · ${took}`;
}

/**
 * Keeps every bar's text readable: one that does not fit its bar is drawn next to it in the lane,
 * after it or, near the end of the lane, before it. Run after the timeline is laid out and on resize.
 */
function fitBarTexts(root) {
  for (const lane of root.querySelectorAll(".lane")) {
    for (const old of lane.querySelectorAll(".bar-out")) old.remove();
    const bars = [...lane.querySelectorAll(".bar")].sort((a, b) => a.offsetLeft - b.offsetLeft);
    for (const [i, bar] of bars.entries()) {
      bar.classList.remove("tight");
      const text = bar.querySelector(".bar-text");
      if (!text || text.scrollWidth <= text.clientWidth) continue;
      if (bar.classList.contains("drop-slot")) {
        // The drop keeps to its slot: without room its text goes, its title still says it.
        bar.classList.add("tight");
        continue;
      }
      const out = h("span", { class: "bar-out", "aria-hidden": "true" }, text.textContent);
      lane.append(out);
      const gap = 6;
      // The free room around the bar: up to its neighbours in the lane (an incremental retry draws two bars).
      const right = i + 1 < bars.length ? bars[i + 1].offsetLeft : lane.clientWidth;
      const left = i > 0 ? bars[i - 1].offsetLeft + bars[i - 1].offsetWidth : 0;
      const after = bar.offsetLeft + bar.offsetWidth + gap;
      if (after + out.offsetWidth + gap <= right) out.style.left = `${after}px`;
      else if (bar.offsetLeft - gap - out.offsetWidth >= left + gap) out.style.left = `${bar.offsetLeft - gap - out.offsetWidth}px`;
      else {
        // No room on either side: it stays in the bar, cut.
        out.remove();
        continue;
      }
      bar.classList.add("tight");
    }
  }
}

/**
 * A flow that wraps reads like text: where a line ends, a line runs from its last node to the right,
 * down, back to the left and into the first node of the next line. The arrows at the ends of a line
 * are hidden (kept in the layout, so nothing moves). Redrawn whenever the flow changes size.
 */
function snakeFlow(flow) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "flow-wrap");
  svg.setAttribute("aria-hidden", "true");
  flow.append(svg);
  const draw = () => {
    if (!flow.isConnected) return observer.disconnect();
    const items = [...flow.children].filter((el) => el !== svg);
    const box = flow.getBoundingClientRect();
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left - box.left, right: r.right - box.left, top: r.top - box.top, bottom: r.bottom - box.top };
    };
    // Lines: an item starts a new one when it begins below everything of the current line.
    const lines = [];
    for (const el of items) {
      const r = rect(el);
      const line = lines[lines.length - 1];
      if (line && r.top < line.bottom - 1) {
        line.items.push({ el, r });
        line.bottom = Math.max(line.bottom, r.bottom);
        line.top = Math.min(line.top, r.top);
      } else lines.push({ items: [{ el, r }], top: r.top, bottom: r.bottom });
    }
    for (const el of items) if (el.classList.contains("arrow")) el.style.visibility = "";
    svg.replaceChildren();
    svg.setAttribute("width", String(box.width));
    svg.setAttribute("height", String(box.height));
    const nodes = (line) => line.items.filter((x) => !x.el.classList.contains("arrow"));
    for (let i = 0; i + 1 < lines.length; i++) {
      const from = nodes(lines[i]).pop();
      const to = nodes(lines[i + 1])[0];
      if (!from || !to) continue;
      // The arrows at the break would point at nothing: the line below replaces them.
      for (const x of [...lines[i].items.slice(-1), ...lines[i + 1].items.slice(0, 1)]) if (x.el.classList.contains("arrow")) x.el.style.visibility = "hidden";
      const y1 = (from.r.top + from.r.bottom) / 2;
      const y2 = (to.r.top + to.r.bottom) / 2;
      const right = Math.min(box.width - 2, from.r.right + 14);
      const gap = (lines[i].bottom + lines[i + 1].top) / 2;
      const left = 4;
      const r = 6;
      const d = [
        `M ${from.r.right + 2} ${y1}`,
        `H ${right - r}`, `Q ${right} ${y1} ${right} ${y1 + r}`,
        `V ${gap - r}`, `Q ${right} ${gap} ${right - r} ${gap}`,
        `H ${left + r}`, `Q ${left} ${gap} ${left} ${gap + r}`,
        `V ${y2 - r}`, `Q ${left} ${y2} ${left + r} ${y2}`,
        `H ${to.r.left - 3}`,
      ].join(" ");
      const path = document.createElementNS(NS, "path");
      path.setAttribute("d", d);
      svg.append(path);
      const head = document.createElementNS(NS, "path");
      head.setAttribute("d", `M ${to.r.left - 9} ${y2 - 5} L ${to.r.left - 3} ${y2} L ${to.r.left - 9} ${y2 + 5}`);
      svg.append(head);
    }
  };
  const observer = new ResizeObserver(() => draw());
  observer.observe(flow);
  requestAnimationFrame(draw);
  return flow;
}

/** The narrowest bar: wide enough for its icon, which then sits in its middle. */
const BAR_MIN = "24px";

/**
 * A bar from `from` to `to` (percentages of the lane). A short one keeps BAR_MIN and, near the end
 * of the lane, moves left, so it never sticks out of the lane. Its text is cut where the bar ends.
 */
function bar(state, from, to, icon, text, title) {
  const style = { left: `min(${from}, calc(100% - ${BAR_MIN}))`, width: `max(calc(${to} - ${from}), ${BAR_MIN})` };
  return h("span", { class: `bar ${state}`, style, title },
    icon ? h("span", { class: "bar-icon", "aria-hidden": "true" }, icon) : null,
    text ? h("span", { class: "bar-text" }, text) : null);
}

/** The run's databases on the time axis: made at the start, dropped at the end (their log is the job's). */
function databasesLane(run, pct, t0, onSelect, selected, dropAt) {
  const d = run.databases;
  const ids = d.names.map((n) => n.split(/_pr\d+_/).pop());
  const bars = [];
  const made = d.finishedAt || Date.now();
  const from = pct(d.startedAt - t0);
  const to = pct(made - t0);
  if (d.state === "success") bars.push(bar("success", from, to, "✓", duration(d.startedAt, d.finishedAt), `Made in ${duration(d.startedAt, d.finishedAt)}`));
  else if (d.state === "error") bars.push(bar("error", from, to, "✕", "not made"));
  else bars.push(bar(d.state, from, to, null, d.description));
  if (dropAt) {
    // The drop fills the slot the timeline keeps for it at its end (DROP_SLOT), whatever it takes.
    const slot = (state, mark, text, title) => h("span", { class: `bar ${state} drop-slot`, style: { left: `min(calc(${dropAt} + 4px), calc(100% - ${BAR_MIN} - 4px))`, right: "4px" }, title },
      mark ? h("span", { class: "bar-icon", "aria-hidden": "true" }, mark) : null, h("span", { class: "bar-text" }, text));
    if (d.dropFinishedAt) bars.push(slot("success", "✓", "dropped", `Dropped in ${duration(d.dropStartedAt, d.dropFinishedAt)}`));
    else if (d.dropStartedAt) bars.push(slot("running", null, "dropping", "Dropping"));
    else bars.push(slot("pending", null, "drop", "Dropped after the last stage"));
  }
  const pick = () => onSelect("job");
  return [
    h("button", { type: "button", class: `lane-label${selected === "job" ? " selected" : ""}`, onclick: pick, title: d.description },
      h("strong", {}, "Databases"), h("span", { class: "chips" }, chip(ids.join(", ")))),
    h("button", { type: "button", class: `lane${selected === "job" ? " selected" : ""}`, onclick: pick, title: d.names.join(", "), "aria-label": `Databases: ${d.description}. Show the job log.` }, bars),
  ];
}

/** The share of the time axis kept at its end for dropping the run's databases. */
const DROP_SLOT = 0.08;

/** A time in ms as the UI writes durations ("1m 25s"); "—" when there is none. */
const msText = (ms) => (ms === null || ms === undefined ? "—" : duration(1, 1 + Math.max(0, ms)));

/** The log stream of a stage's shard k (src/core/executor.ts, runSplit). */
const shardStream = (stageId, k) => `${stageId}--${k}`;

/** A shard's bar text: its running step, or how long it took. */
function shardBarText(sh) {
  if (sh.state === "running") {
    const steps = sh.steps || [];
    const i = steps.findIndex((x) => x.state === "running");
    return i >= 0 ? `${i + 1}/${steps.length} ${steps[i].name} · ${duration(steps[i].startedAt)}` : `${sh.description} · ${duration(sh.startedAt)}`;
  }
  if (!sh.startedAt) return sh.description;
  const took = duration(sh.startedAt, sh.finishedAt || Date.now());
  return ["success", "failure", "error"].includes(sh.state) ? took : `${label(sh.state)} · ${took}`;
}

/**
 * The rows of a stage split into shards, under the stage's own row: each shard where it runs, its
 * part, its bars (sending to a helper, then its steps), the time it is still expected to take and
 * the planned finish of the stage.
 */
function shardLanes(s, pct, t0, onSelect, selected) {
  const started = s.startedAt || t0;
  const live = s.state === "running";
  const together = groupPlanOf(s);
  const planned = s.split ? started + (together ? together.plannedMs : s.split.plannedMs) : null;
  const now = Date.now();
  return s.shards.map((sh) => {
    const id = shardStream(s.id, sh.index);
    const remote = sh.where && !sh.where.fellBack;
    const stop = sh.finishedAt || now;
    const mark = sh.state === "success" ? "✓" : sh.state === "failure" || sh.state === "error" ? "✕" : null;
    const bars = [];
    if (!sh.startedAt) {
      bars.push(bar("pending", pct(started - t0), pct(now - t0), null, sh.description || "waiting"));
    } else if (remote) {
      const ran = (sh.steps || []).find((x) => x.startedAt);
      const ranAt = ran ? ran.startedAt : null;
      if (!ranAt && sh.state === "running") {
        bars.push(bar("sending", pct(sh.startedAt - t0), pct(stop - t0), icon("arrow"), sh.description, sh.description));
      } else {
        if (ranAt && ranAt > sh.startedAt) bars.push(bar("sending", pct(sh.startedAt - t0), pct(ranAt - t0), null, "sent", `Sending its files to ${sh.where.helper}: ${duration(sh.startedAt, ranAt)}`));
        const b = bar(sh.state, pct((ranAt || sh.startedAt) - t0), pct(stop - t0), mark, shardBarText(sh), `${sh.description} · on the helper ${sh.where.helper}`);
        b.classList.add("on-helper");
        bars.push(b);
      }
    } else {
      bars.push(bar(sh.state, pct(sh.startedAt - t0), pct(stop - t0), mark, shardBarText(sh), sh.description));
    }
    // What is still to come, as planned: dashed, from now to the shard's planned end.
    const end = started + sh.plannedMs;
    if ((sh.state === "running" || sh.state === "pending") && end > now) {
      const tail = bar("expected", pct(now - t0), pct(end - t0), null, `about ${msText(end - now)} left`, "Expected, from the plan");
      if (remote) tail.classList.add("helper");
      bars.push(tail);
    }
    if (live && planned) bars.push(h("span", { class: "planned-line", style: { left: pct(planned - t0) }, title: together ? `Planned finish of the group: ${msText(together.plannedMs)} after it started` : `Planned finish of the stage: ${msText(s.split.plannedMs)} after it started` }));
    const pick = () => onSelect(id);
    return [
      h("button", { type: "button", class: `lane-label shard-label${selected === id ? " selected" : ""}`, onclick: pick, title: sh.description },
        h("span", { class: "shard-where" }, `${sh.index} ·`, sh.where ? whereChip(sh) : h("span", {}, "here"),
          h("span", { class: "muted" }, `${Math.round(sh.share * 100)}% · ${sh.files} file${sh.files === 1 ? "" : "s"}`))),
      h("button", { type: "button", class: `lane shard-lane${selected === id ? " selected" : ""}`, onclick: pick, title: sh.description, "aria-label": `Shard ${sh.index} of ${s.name}: ${label(sh.state)}. Show its log.` }, bars),
    ];
  });
}

/** The plan a split stage shares with the other split stages of its group (src/core/shards.ts planGroup), or null. */
const groupPlanOf = (s) => (s.split && s.split.group && s.split.group.stages.length > 1 ? s.split.group : null);

/** What a stage waits for while the other split stages of its group still list their files (src/core/executor.ts). */
const GROUP_WAIT = "Waiting for the group's other stages to list their test files";

/** The shards of a group's chosen layout per place, as text: "4 here", "4 here, 2 on mini-pc". */
function groupPlacesText(plan, members) {
  const chosen = plan.layouts.find((l) => l.chosen);
  if (!chosen) return "";
  const per = new Map();
  for (const counts of Object.values(chosen.counts)) for (const [k, n] of Object.entries(counts)) if (n) per.set(k, (per.get(k) || 0) + n);
  const nameOf = (k) => {
    if (k === "here") return "here";
    for (const m of members) for (const p of (m.split && m.split.places) || []) if (p.helperId && `helper:${p.helperId}` === k) return `on ${p.where}`;
    return `on ${k.slice("helper:".length)}`;
  };
  const total = [...per.values()].reduce((a, b) => a + b, 0);
  return `${total} shard${total === 1 ? "" : "s"}: ${[...per].map(([k, n]) => `${n} ${nameOf(k)}`).join(", ")}`;
}

/**
 * The row of a group whose split stages are planned together, above its stages: while they list,
 * how many have; then when the group should end, and where its shards run; at the end, what it took.
 * Null for a group without such a plan.
 */
function groupRow(members, number) {
  const planned = members.find((m) => groupPlanOf(m));
  let text = null;
  let cls = "";
  if (planned) {
    const plan = groupPlanOf(planned);
    const inPlan = members.filter((m) => plan.stages.includes(m.id));
    const started = Math.min(...inPlan.map((m) => m.startedAt || Infinity));
    const running = inPlan.some((m) => m.state === "running" || m.state === "pending");
    if (running) {
      text = h("span", {}, "Planned together: ", h("strong", {}, `ends at about ${msText(plan.plannedMs)}`), ` · ${groupPlacesText(plan, inPlan)}`);
      cls = " planned";
    } else {
      const end = Math.max(...inPlan.map((m) => m.finishedAt || 0));
      const passed = inPlan.every((m) => m.state === "success");
      text = h("span", {}, h("span", { class: passed ? "ok-text" : "bad-text" }, passed ? `✓ Passed in ${duration(started, end)}` : `${label(inPlan.find((m) => m.state !== "success").state)} after ${duration(started, end)}`),
        h("span", { class: "muted" }, ` (planned ${msText(plan.plannedMs)}) · ${inPlan.map((m) => `${m.name} ${m.shards ? m.shards.length : 0} shard${m.shards && m.shards.length === 1 ? "" : "s"}`).join(" · ")}`));
    }
  } else {
    const waiting = members.filter((m) => m.state === "running" && m.description === GROUP_WAIT).length;
    if (!waiting) return null;
    const listing = members.filter((m) => m.state === "running" && m.description === "Listing the test files").length;
    text = `Listing the test files: ${waiting} of ${waiting + listing} stages listed · the group is planned once every split stage has listed`;
  }
  return [
    h("div", { class: `lane-label group-row${cls}` }, h("strong", {}, `Group ${number}`)),
    h("div", { class: `lane group-row${cls}`, role: "note" }, h("span", { class: "lane-note" }, text)),
  ];
}

/** The stages of a run on one time axis: the stages of a group overlap, a group starts after the ones above it. */
function timeline(run, onSelect, selected) {
  const t0 = run.startedAt;
  const d = run.databases;
  // The databases are dropped after the run finished: until they are, the timeline goes on to now.
  const drops = d && (d.dropStartedAt || (run.status === "running" && d.state === "success"));
  const dropping = drops && !d.dropFinishedAt;
  const end = dropping || !run.finishedAt ? Date.now() : Math.max(run.finishedAt, (d && d.dropFinishedAt) || 0);
  // The drop comes last: the stages end before the last DROP_SLOT of the axis, the drop takes it.
  const stagesEnd = d && d.dropStartedAt ? d.dropStartedAt : end;
  // A stage split into shards that runs: the axis reaches its planned finish.
  const ahead = Math.max(0, ...run.stages.filter((s) => s.state === "running" && s.split && s.startedAt).map((s) => (s.startedAt + Math.max(s.split.plannedMs, groupPlanOf(s) ? groupPlanOf(s).plannedMs : 0) - t0) * 1.04));
  const total = drops
    ? Math.max(60000 / (1 - DROP_SLOT), (stagesEnd - t0) / (1 - DROP_SLOT), ahead / (1 - DROP_SLOT), end - t0)
    : Math.max(60000, end - t0, ahead);
  const pct = (ms) => `${Math.max(0, Math.min(100, (ms / total) * 100))}%`;
  // Where the drop's slot starts: a dashed line through every lane and a tick on the axis.
  const dropAt = !drops ? null : d.dropStartedAt ? pct(d.dropStartedAt - t0) : `${(1 - DROP_SLOT) * 100}%`;
  const axis = [0, 1, 2, 3, 4].map((i) => h("span", {}, i === 0 ? "0s" : duration(t0, t0 + (total * i) / 4)));
  if (dropAt) axis.push(h("span", { class: "drop-tick", style: { left: dropAt } }));
  // Every row has its place: the axis, the databases, then each stage and its shards. Column 1 holds
  // the groups (a bracket over the rows of a group that runs in parallel, a number for a lone stage).
  let row = 2;
  const at = (els, r) => {
    const [label, lane] = els;
    label.style.gridArea = `${r} / 2`;
    lane.style.gridArea = `${r} / 3`;
    return els;
  };
  const dbLane = run.databases ? at(databasesLane(run, pct, t0, onSelect, selected, dropAt), row++) : [];
  const numbers = groupNumbers(run.stages);
  const groups = [];
  const lanes = run.stages.map((s, index) => {
    let line;
    // An incremental retry's first part (the batches that failed last time): a bar of its own, closed
    // before the rest of the review opens the next one.
    const first = s.firstPart
      ? bar("success", pct(s.firstPart.startedAt - t0), pct(s.firstPart.finishedAt - t0), "✓", `${s.firstPart.batches} batches (retry)`,
          `The ${s.firstPart.batches} batches that failed last time pass · ${duration(s.firstPart.startedAt, s.firstPart.finishedAt)}`)
      : null;
    if (s.shards && s.shards.length && s.split) {
      // Split into shards: its row says the plan, the shards' rows below it show them.
      const together = groupPlanOf(s);
      const groupShards = together ? Object.values((together.layouts.find((l) => l.chosen) || { counts: {} }).counts).reduce((a, c) => a + Object.values(c).reduce((x, y) => x + y, 0), 0) : 0;
      const text = s.state === "running"
        ? together
          ? `${s.shards.length} of the group's ${groupShards} shards · ${s.shards.length === 1 ? "its shard ends" : "its shards end"} at about ${msText(s.split.plannedMs)}`
          : `planned to finish together at about ${msText(s.split.plannedMs)}`
        : `${label(s.state)} · ${duration(s.startedAt, s.finishedAt)} (planned ${msText(s.split.plannedMs)})`;
      line = h("span", { class: "lane-note" }, text);
    } else if (first && !s.startedAt) {
      // Between the parts: the rest starts with the other stages.
      const from = pct(s.firstPart.finishedAt - t0);
      line = [first, h("span", { class: `bar ${s.state}`, style: { left: from, right: "0" }, title: s.description }, h("span", { class: "bar-text" }, s.state === "pending" ? "other batches next" : label(s.state)))];
    } else if (s.startedAt) {
      const stop = s.finishedAt || Date.now();
      const mark = s.state === "success" ? "✓" : s.state === "failure" || s.state === "error" ? "✕" : stoppedByOther(s) ? "⊘" : null;
      // Pending after a start: a review between its failing batches and the others (incremental retry),
      // drawn as the one stage it is, going on.
      const between = s.state === "pending";
      const full = s.state === "running" || (between && s.review) ? runningText(s) : between ? s.description : `${label(s.state)} · ${duration(s.startedAt, stop)}`;
      const remote = onHelper(s);
      if (remote && remote.sending) {
        line = [first, bar("sending", pct(s.startedAt - t0), pct(stop - t0), icon("arrow"), s.description, s.description)];
      } else if (remote) {
        const text = s.state === "running" ? `${barText(s)} · on ${remote.name}` : barText(s);
        const b = bar(between ? "running" : barState(s), pct(s.startedAt - t0), pct(stop - t0), mark, text, `${full} · on the helper ${remote.name}`);
        b.classList.add("on-helper");
        b.prepend(h("span", { class: "bar-icon helper-icon", "aria-hidden": "true" }, icon("computer")));
        line = [first, b];
      } else {
        line = [first, bar(between ? "running" : barState(s), pct(s.startedAt - t0), pct(stop - t0), mark, barText(s), full)];
      }
    } else {
      // A pending stage waits for the group right before its own.
      const groups = flowGroups(run.stages.map((x) => ({ ...x, enabled: true })));
      const g = groups.findIndex((group) => group.some((x) => x.id === s.id));
      const before = g > 0 ? groups[g - 1].map((x) => x.name) : [];
      const text = s.state === "pending" ? (before.length ? `waits for ${before.join(" + ")}` : "waiting") : label(s.state);
      line = h("span", { class: `bar ${s.state}`, style: { left: "0%", right: "0" } }, h("span", { class: "bar-text" }, text));
    }
    const pick = () => onSelect(s.id);
    // The first stage of a group planned together: the group's own row comes first, inside its bracket.
    const top = row;
    const firstOfGroup = index === 0 || numbers[index - 1] !== numbers[index];
    const head = firstOfGroup ? groupRow(run.stages.filter((_, k) => numbers[k] === numbers[index]), numbers[index]) : null;
    if (head) at(head, row++);
    const own = [
      h("button", { type: "button", class: `lane-label${selected === s.id ? " selected" : ""}`, onclick: pick, title: s.description },
        h("strong", {}, s.name),
        h("span", { class: "chips" }, s.shards && s.shards.length ? [chip(`${s.shards.length} shard${s.shards.length === 1 ? "" : "s"}`)] : s.where ? [whereChip(s)] : stageChips(run.repo, s))),
      h("button", { type: "button", class: `lane${selected === s.id ? " selected" : ""}`, onclick: pick, title: s.description, "aria-label": `${s.name}: ${label(s.state)}. Show its log.` }, line),
    ];
    at(own, row++);
    const shards = s.shards && s.shards.length ? shardLanes(s, pct, t0, onSelect, selected).map((x) => at(x, row++)) : [];
    const g = groups[groups.length - 1];
    if (g && g.number === numbers[index]) {
      g.stages.push(s);
      g.last = row - 1;
    } else groups.push({ number: numbers[index], stages: [s], first: top, last: row - 1 });
    return [head || [], own, shards];
  });
  const marks = groups.map((g) => {
    const state = groupState(g.stages);
    if (g.stages.length === 1) {
      return h("span", { class: `group-single ${state}`, style: { gridArea: `${g.first} / 1` }, title: `Group ${g.number}: runs alone, the groups after it wait for it` }, String(g.number));
    }
    return h("span", { class: `group-bracket ${state}`, style: { gridArea: `${g.first} / 1 / ${g.last + 1} / 2` }, title: `Group ${g.number}: ${g.stages.map((x) => x.name).join(", ")} run in parallel` },
      h("span", {}, String(g.number)));
  });
  const el = h("div", { class: "timeline" }, h("span", { style: { gridArea: "1 / 1 / 2 / 3" } }), h("div", { class: "axis", "aria-hidden": "true", style: { gridArea: "1 / 3" } }, axis), dbLane, lanes, marks);
  if (dropAt) for (const lane of el.querySelectorAll(".lane")) lane.append(h("span", { class: "drop-line", "aria-hidden": "true", style: { left: dropAt } }));
  const split = run.stages.some((s) => s.shards && s.shards.length);
  if (split || run.stages.some((s) => s.where)) {
    const swatch = (cls) => h("span", { class: `legend-swatch ${cls}`, "aria-hidden": "true" });
    el.append(h("div", { class: "timeline-legend", style: { gridRow: String(row) } },
      h("span", {}, swatch("here"), "here"),
      h("span", {}, swatch("helper"), "on a helper"),
      h("span", {}, swatch("sending"), "sending to a helper"),
      split ? h("span", {}, swatch("expected"), "expected") : null,
      split ? h("span", {}, h("span", { class: "legend-planned", "aria-hidden": "true" }), run.stages.some((s) => groupPlanOf(s)) ? "planned finish of the stage or its group" : "planned finish of the stage") : null,
      h("span", {}, h("span", { class: "chip where-back" }, "→ here"), "the helper dropped it: ran again here")));
  }
  // Once laid out, and whenever its width changes: texts that do not fit their bar go next to it.
  const observer = new ResizeObserver(() => (el.isConnected ? fitBarTexts(el) : observer.disconnect()));
  observer.observe(el);
  return el;
}

/**
 * The merge gate of a run, condition by condition. Head, base and label are checked right before
 * the merge; until then (or when a stage failed) they show as not checked.
 */
function gateItems(run) {
  const passed = run.stages.filter((s) => s.state === "success").length;
  const all = run.stages.length > 0 && passed === run.stages.length;
  const failed = run.stages.some((s) => ["failure", "error", "cancelled", "skipped"].includes(s.state));
  const g = run.gate;
  const later = (text) => ({ cls: "wait", icon: "○", text, title: "Checked right before the merge" });
  const check = (ok, text) => ({ cls: ok ? "ok" : "bad", icon: tick(ok), text });
  return [
    { cls: failed ? "bad" : all ? "ok" : "wait", icon: failed ? tick(false) : all ? tick(true) : "○", text: `${passed} / ${run.stages.length} stages passed` },
    g ? check(g.headUnchanged && g.open, g.open ? "head unchanged" : "pull request no longer open") : later("head unchanged"),
    g ? check(g.baseUnchanged, "base unchanged") : later("base unchanged"),
    g ? check(g.noLabel, "no do-not-merge label") : later("no do-not-merge label"),
  ];
}

/** What happens when the gate passes. */
function mergePlan(run) {
  const repo = state.config && state.config.repos.find((r) => r.repo === run.repo);
  const settings = state.config ? state.config.settings : null;
  if (!repo || !settings) return "";
  if (!repo.merge || !settings.mergeEnabled) return "report only: merging is off";
  const method = run.mergeMethod || repo.mergeMethod;
  return `will merge (${METHODS[method] || method})`;
}

function gate(run) {
  return h("div", { class: "gate" },
    h("strong", {}, "Merge gate"),
    gateItems(run).map((i) => h("span", { class: i.cls, title: i.title }, `${i.icon} ${i.text}`)),
    h("span", { class: "muted push" }, mergePlan(run)));
}

/** A run's logs: the job's, each stage's and, after a stage split into shards, each shard's. */
function logStreams(run) {
  return [{ id: "job" }, ...run.stages.flatMap((s) => [{ id: s.id, state: s.state }, ...(s.shards || []).map((sh) => ({ id: shardStream(s.id, sh.index), state: sh.state }))])];
}

function renderLiveTabs(run) {
  const tabs = document.getElementById("live-tabs");
  if (!tabs) return;
  tabs.replaceChildren(...logStreams(run).map(({ id, state: st }) =>
    h("button", { type: "button", class: `tab${state.selectedStream === id ? " active" : ""}`, onclick: () => selectLiveStream(run, id) },
      st ? dot(st) : null, id)));
}

/** Queue a pull request by number. Built once per page, so live updates never clear what is typed. */
function runForm() {
  const repoSelect = h("select", { "aria-label": "Repository" }, (state.config ? state.config.repos : []).map((r) => h("option", { value: r.repo }, r.repo)));
  const number = h("input", { type: "number", min: "1", placeholder: "PR #", "aria-label": "Pull request number", required: true });
  return h("form", {
    class: "run-form",
    onsubmit: async (e) => {
      e.preventDefault();
      if (await act(() => api("POST", "/prs/rerun", { repo: repoSelect.value, number: Number(number.value) }), (r) => r.message)) number.value = "";
    },
  }, repoSelect, number, h("button", { type: "submit", class: "primary" }, "Run PR"));
}

function renderControls() {
  const status = state.status;
  const controls = document.getElementById("controls");
  if (!status || !controls) return;
  controls.replaceChildren(
    status.paused ? badge("Queue paused", "warn") : badge("Queue running", "ok"),
    h("button", {
      class: status.paused ? "primary" : "",
      onclick: () => act(async () => {
        await api("PUT", "/settings", { paused: !status.paused });
        await Promise.all([loadStatus(), loadConfig()]);
        renderDashboardParts();
      }, status.paused ? "Resumed" : "Paused"),
    }, icon(status.paused ? "play" : "pause"), status.paused ? "Resume queue" : "Pause queue")
  );
}

/**
 * The pull request being dragged ({repo, number}), or null. A live update waits until the drag
 * ends, but `state.status` may change meanwhile: a drop finds both pull requests by who they are.
 */
let queueDragged = null;
let queueRenderWaiting = false;

const sameJob = (a, b) => a.repo === b.repo && a.number === b.number;

/**
 * Moves a waiting pull request, found by who it is in the current list, to the index `place`
 * returns for its current index (0 = next to start; null = do nothing): at once on the page, then
 * on the server. A pull request no longer waiting is left alone.
 */
function moveQueued(job, place) {
  const waiting = state.status?.waiting;
  if (!waiting) return;
  const from = waiting.findIndex((j) => sameJob(j, job));
  if (from < 0) return;
  const to = place(from, waiting);
  if (to === null || to < 0 || to >= waiting.length || from === to) return;
  const [moved] = waiting.splice(from, 1);
  waiting.splice(to, 0, moved);
  renderQueue();
  act(() => api("POST", "/prs/move", { repo: moved.repo, number: moved.number, position: to + 1 }), (r) => r.message);
}

function renderQueue() {
  const status = state.status;
  const queue = document.getElementById("queue-list");
  if (!status || !queue) return;
  if (queueDragged) {
    queueRenderWaiting = true;
    return;
  }
  document.getElementById("queue-count").textContent = String(status.waiting.length);
  const clearDrop = () => queue.querySelectorAll(".drop-before, .drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
  queue.replaceChildren(
    status.waiting.length
      ? h("ol", { class: "list queue" }, status.waiting.map((j, i) => {
          const name = `${j.repo}#${j.number}`;
          // The actions share the pull request's line and show under the pointer or keyboard focus
          // (always on touch screens), so the title and the line below get the panel's whole width.
          const link = external(prUrl(j.repo, j.number), `${j.repo.split("/").pop()}#${j.number}`);
          link.title = name;
          const li = h("li", {},
            h("span", { class: "mono muted queue-pos" }, String(i + 1)),
            h("div", { class: "queue-head" },
              h("span", { class: "handle", draggable: "true", title: "Drag to reorder", "aria-hidden": "true" }, icon("grip")),
              link),
            h("div", { class: "queue-actions" },
              h("button", { class: "small ghost icon", title: "Move up", "aria-label": `Move ${name} up`, disabled: i === 0, onclick: () => moveQueued(j, (from) => from - 1) }, icon("up")),
              h("button", { class: "small ghost icon", title: "Move down", "aria-label": `Move ${name} down`, disabled: i === status.waiting.length - 1, onclick: () => moveQueued(j, (from) => from + 1) }, icon("down")),
              h("button", { class: "small ghost icon danger", title: "Remove from the queue", "aria-label": `Remove ${name} from the queue`, onclick: () => cancelPr(j.repo, j.number) }, icon("x"))),
            j.title ? h("div", { class: "title queue-title", title: j.title }, j.title) : null,
            h("div", { class: "meta queue-meta" }, h("span", { class: "mono" }, short(j.sha)), ` · ${j.reason} · queued `, agoText(j.queuedAt)));
          const handle = li.querySelector(".handle");
          handle.addEventListener("dragstart", (e) => {
            queueDragged = { repo: j.repo, number: j.number };
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", name);
            e.dataTransfer.setDragImage(li, 20, 20);
            li.classList.add("dragging");
          });
          handle.addEventListener("dragend", () => {
            queueDragged = null;
            li.classList.remove("dragging");
            clearDrop();
            if (queueRenderWaiting) {
              queueRenderWaiting = false;
              renderQueue();
            }
          });
          li.addEventListener("dragover", (e) => {
            if (!queueDragged) return;
            e.preventDefault();
            const below = e.clientY > li.getBoundingClientRect().top + li.offsetHeight / 2;
            clearDrop();
            li.classList.add(below ? "drop-after" : "drop-before");
          });
          li.addEventListener("drop", (e) => {
            e.preventDefault();
            const dragged = queueDragged;
            if (!dragged) return;
            const after = li.classList.contains("drop-after");
            queueDragged = null;
            queueRenderWaiting = false;
            clearDrop();
            // Both by who they are in the list as it is now: it may have changed during the drag.
            moveQueued(dragged, (from, waiting) => {
              const target = waiting.findIndex((x) => sameJob(x, j));
              if (target < 0) return null;
              const to = target + (after ? 1 : 0);
              return from < to ? to - 1 : to;
            });
          });
          return li;
        }))
      : h("div", { class: "empty" }, "Nothing waiting.")
  );
}

function renderReposMini() {
  const el = document.getElementById("repos-mini");
  if (!el || !state.status || !state.config) return;
  const forwarders = state.status.forwarders;
  el.replaceChildren(
    h("div", { class: "panel-head" }, h("h2", {}, "Repositories"), h("a", { href: "#/repos", class: "small" }, "Manage")),
    state.config.repos.length
      ? h("ul", { class: "list" }, state.config.repos.map((r) => {
          const f = forwarders.find((x) => x.repo === r.repo);
          return h("li", {},
            dot(r.enabled && f && f.up ? "up" : r.enabled ? "failure" : ""),
            h("div", { class: "grow" },
              h("a", { href: `#/repos/${r.repo}` }, r.repo),
              h("div", { class: "meta" }, !r.enabled ? "disabled" : f && f.up ? "webhooks live" : "webhooks down: catch-up scans")),
            h("span", { class: "muted small" }, r.merge ? "auto-merge" : "report only"));
        }))
      : h("div", { class: "empty" }, "No repositories yet.")
  );
}

async function cancelPr(repo, number) {
  if (!(await askConfirm(`Cancel ${repo}#${number}? Its running check stops and its statuses become "Cancelled by admin".`, "Cancel the check"))) return;
  act(() => api("POST", "/prs/cancel", { repo, number }), (r) => r.message);
}

async function selectLiveStream(run, stream) {
  const panel = document.getElementById("live-log");
  if (!panel) return;
  panel.hidden = false;
  document.getElementById("live-log-link").href = `#/runs/${run.id}`;
  document.getElementById("live-log-download").href = logDownload(run.id, stream);
  const pre = document.getElementById("live-log-pre");
  state.selectedStream = stream;
  renderRunning();
  await showLog(pre, run.id, stream);
}

/**
 * The log of a stream: its tail from the server, then live output. Output that arrives while the
 * tail loads is kept (`during`) and added after it, without what the tail already holds: each piece
 * says where it ends in the log file (`end`, in bytes) and the tail how long the file was (`size`).
 */
async function showLog(pre, runId, stream, errorsOnly) {
  const view = { runId, stream, el: pre, text: "", errorsOnly: !!errorsOnly, loading: true, during: [], pending: "", shown: 0, placeholder: true, frame: 0 };
  state.logView = view;
  pre.textContent = "Loading…";
  const data = await act(() => api("GET", `/runs/${encodeURIComponent(runId)}/logs/${encodeURIComponent(stream)}?bytes=262144`));
  if (state.logView !== view) return;
  view.loading = false;
  const tail = data ? data.text : "";
  view.text = data ? (data.truncated ? "… (earlier output cut; download the full log)\n" : "") + tail : "";
  const size = data ? data.size || 0 : 0;
  const late = view.during.map((piece) => (piece.end == null ? piece.text : afterBytes(piece.text, size - (piece.end - utf8.encode(piece.text).length)))).join("");
  view.during = [];
  view.text += late;
  view.placeholder = !view.text;
  pre.textContent = view.text ? logText(view) : "No output yet.";
  view.shown = pre.textContent.length;
  pre.scrollTop = pre.scrollHeight;
}

const utf8 = new TextEncoder();

/** `text` without its first `skip` bytes (UTF-8): the part of a live piece the loaded tail does not have yet. */
function afterBytes(text, skip) {
  if (skip <= 0) return text;
  const bytes = utf8.encode(text);
  return skip >= bytes.length ? "" : new TextDecoder().decode(bytes.subarray(skip));
}

const logDownload = (runId, stream) => `/api/runs/${encodeURIComponent(runId)}/logs/${encodeURIComponent(stream)}?download=1`;

// ---------- run page ----------

const GOOD = ["merged", "passed"];
const BAD = ["failed", "error", "conflict"];

const isNotReviewed = (run) => run.stages.some((s) => s.review && s.review.verdict === "not_reviewed");
// Same rule as the server's filter: only a run that ended (failed or error) because of it is "not reviewed".
const runBadge = (run) => ((run.status === "error" || run.status === "failed") && isNotReviewed(run) ? badge("not_reviewed", "warn") : badge(run.status));
const stepIcon = (s) => h("span", { class: `step-icon ${s}`, "aria-hidden": "true" }, s === "success" ? "✓" : ["failure", "error", "cancelled"].includes(s) ? "✕" : s === "running" ? "●" : "○");

async function renderRun(main, id) {
  const gen = routeGen;
  const before = state.runs[id];
  const fetched = await act(() => api("GET", `/runs/${encodeURIComponent(id)}`));
  if (stale(gen)) return;
  if (!fetched) return main.append(h("div", { class: "panel" }, "Run not found."));
  // A live event that came while the request was out is newer than the answer (its last state may be the final one).
  const newer = state.runs[id] !== before ? state.runs[id] : null;
  const run = newer ? { ...fetched, ...newer, logs: fetched.logs } : fetched;
  state.runs[run.id] = run;
  const repo = state.config.repos.find((r) => r.repo === run.repo);
  const pre = h("pre", { class: "log tall" });
  const tabs = h("div", { class: "tabs", id: "run-tabs" });
  const download = h("a", { class: "small" }, "Download full log");
  const errorsOnly = h("input", { type: "checkbox", onchange: () => {
    const view = state.logView;
    if (view && view.el === pre) {
      view.errorsOnly = errorsOnly.checked;
      pre.textContent = view.text ? logText(view) : "No output yet.";
      view.shown = pre.textContent.length;
      // Drawn just now with the rest.
      view.pending = "";
    }
  } });
  const select = (stream) => {
    renderRunStages.selected = stream;
    download.href = logDownload(run.id, stream);
    renderRunStages(state.runs[run.id]);
    showLog(pre, run.id, stream, errorsOnly.checked);
  };
  main.append(
    h("div", { class: "crumbs" }, h("a", { href: "#/history" }, "Runs"), ` / ${run.repo.split("/").pop()}#${run.number}`),
    h("header", { class: "page-head" },
      h("div", { class: "titles" },
        h("div", { class: "row" }, h("h1", {}, `${run.repo.split("/").pop()}#${run.number}`), h("span", { id: "run-status" }, runBadge(run))),
        run.title ? h("div", { class: "sub" }, run.title) : null),
      h("div", { class: "row" },
        h("a", { class: "button", href: prUrl(run.repo, run.number), target: "_blank", rel: "noopener" }, "Pull request ↗"),
        h("button", { class: "primary", onclick: () => act(() => api("POST", "/prs/rerun", { repo: run.repo, number: run.number }), (r) => r.message) }, "Run again"))),
    h("div", { id: "run-outcome", class: "callout" }),
    h("section", { class: "panel", "aria-label": "Run details" },
      h("dl", { class: "facts" },
        h("div", {}, h("dt", {}, "Head"), h("dd", {}, external(commitUrl(run.repo, run.sha), short(run.sha), "mono"))),
        h("div", {}, h("dt", {}, "Base"), h("dd", { class: "mono" }, run.baseSha ? `${short(run.baseSha)}${repo ? ` · ${repo.baseBranch}` : ""}` : "—")),
        h("div", {}, h("dt", {}, "Trigger"), h("dd", {}, run.reason)),
        h("div", {}, h("dt", {}, "Started"), h("dd", {}, new Date(run.startedAt).toLocaleString())),
        h("div", {}, h("dt", {}, "Duration"), h("dd", { id: "run-duration" }, duration(run.startedAt, run.finishedAt))),
        h("div", {}, h("dt", {}, "Merge method"), h("dd", {}, METHODS[run.mergeMethod || (repo && repo.mergeMethod)] || "—")),
        run.attempt ? h("div", {}, h("dt", {}, "Attempt"), h("dd", {}, `${ordinal(run.attempt)} check of this PR`, run.attempt > 1 ? h("div", { class: "muted small", id: "run-earlier", "data-run": run.id }) : null)) : null,
        run.reportPosted ? h("div", {}, h("dt", {}, "PR report"), h("dd", {}, external(prUrl(run.repo, run.number), "posted ↗"))) : null,
        run.mergeSha ? h("div", {}, h("dt", {}, "Test merge"), h("dd", {}, external(commitUrl(run.repo, run.mergeSha), short(run.mergeSha), "mono"))) : null)),
    h("div", { class: "cols" },
      h("section", { class: "panel col-side", "aria-labelledby": "stages-h" },
        h("div", { class: "panel-head" }, h("h2", { id: "stages-h" }, "Stages"), h("span", { class: "muted small", id: "run-passed" })),
        h("div", { id: "run-stages" }),
        h("div", { class: "gate-block" },
          h("h3", { class: "gate-title" }, "Merge gate"),
          h("ul", { class: "checklist", id: "run-gate" }),
          h("div", { class: "muted small", id: "run-plan" }))),
      h("section", { class: "panel flush col-main", "aria-label": "Logs" },
        h("div", { class: "log-head" }, tabs, h("span", { class: "spacer" }), h("label", { class: "check small" }, errorsOnly, "Errors only"), download), pre)),
    h("div", { id: "run-splits", class: "stack" })
  );
  renderRunStages.select = select;
  const active = run.stages.find((s) => s.state === "running");
  const failed = run.stages.find((s) => s.state === "failure" || s.state === "error");
  select(active ? active.id : failed ? failed.id : "job");
  if (run.attempt > 1) loadEarlierChecks(run);
}

/** How many earlier checks the run page links; the rest are counted. */
const EARLIER_SHOWN = 10;

/** The earlier checks of a run's pull request, each with its attempt, commit and how it ended. */
async function loadEarlierChecks(run) {
  let data;
  try {
    // Every numbered check of the pull request the history keeps, so an old run finds its own earlier
    // ones too; only its number, commit and how it ended, not whole run records.
    data = await api("GET", `/attempts?repo=${encodeURIComponent(run.repo)}&number=${run.number}`);
  } catch {
    data = null;
  }
  // Only on the page of the run it was asked for: the page may show another run by now.
  const el = document.getElementById("run-earlier");
  if (!el || el.dataset.run !== run.id) return;
  const earlier = (data ? data.attempts : []).filter((r) => r.attempt && r.attempt < run.attempt).sort((a, b) => b.attempt - a.attempt);
  // None kept (they left the history, or the list could not be read): the field still says which check it is.
  if (!earlier.length) return el.remove();
  const more = earlier.length - EARLIER_SHOWN;
  el.replaceChildren("earlier: ", ...earlier.slice(0, EARLIER_SHOWN).flatMap((r, i) => [
    i ? ", " : "",
    h("a", { href: `#/runs/${r.id}`, class: "mono" }, `#${r.attempt} · ${short(r.sha)}`),
    ` ${r.status}`,
  ]), more > 0 ? ` and ${more} more` : "");
}

/** A review's coverage, verdict and findings. */
function reviewDetail(run, r) {
  const pct = r.lines ? Math.round((r.linesRead / r.lines) * 100) : 0;
  const rows = [
    h("div", { class: "kv-line" }, h("span", { class: "muted" }, "Coverage"), h("span", {}, `${num(r.linesRead)} / ${num(r.lines)} lines read`)),
    h("div", { class: "meter", role: "img", "aria-label": `${pct}% of the diff read` }, h("span", { class: pct === 100 ? "full" : "", style: { width: `${pct}%` } })),
    h("div", { class: "kv-line" }, h("span", { class: "muted" }, "Batches"), h("span", {}, `${batchText(r)}${r.skippedFiles ? ` · ${r.skippedFiles} file${r.skippedFiles > 1 ? "s" : ""} not read line by line` : ""}`)),
  ];
  if (r.verdict) {
    rows.push(
      h("div", { class: "kv-line" }, h("span", { class: "muted" }, "Verdict"), badge(r.verdict === "approve" ? "approve" : r.verdict === "not_reviewed" ? "not_reviewed" : "changes requested", r.verdict === "approve" ? "ok" : r.verdict === "not_reviewed" ? "warn" : "failed")),
      h("div", { class: "kv-line" }, h("span", { class: "muted" }, "Findings"), h("span", {}, `${r.blocking || 0} blocking · ${r.comments || 0} comment${r.comments === 1 ? "" : "s"}`)));
  }
  // With a review order of more than one provider: who reviewed each batch, and who could not first.
  if (r.reviewedBy && r.reviewedBy.length) {
    rows.push(h("div", { class: "kv-line" }, h("span", { class: "muted" }, "Reviewed by"),
      h("div", { class: "reviewed-by" }, r.reviewedBy.map((e) => h("div", {},
        `Batch ${e.batch} · ${e.provider}`,
        e.handedOver && e.handedOver.length ? [" ", badge("fallback", "warn"), h("span", { class: "muted small" }, ` ${e.handedOver.map((x) => `${x.provider}: ${x.reason}`).join("; ")}`)] : null)))));
  }
  return h("div", { class: "review-detail" }, rows);
}

/** How long a stage took; an incremental retry's review in its two parts: "12s + 1m 3s". */
function stageTook(s) {
  const part = s.firstPart ? duration(s.firstPart.startedAt, s.firstPart.finishedAt) : "";
  const rest = s.startedAt ? duration(s.startedAt, s.finishedAt) : "";
  return [part, rest].filter(Boolean).join(" + ");
}

/** Where a command stage ran: a helper, or a helper that dropped it and then here. */
function whereChip(s) {
  if (!s.where) return null;
  return s.where.fellBack
    ? h("span", { class: "chip where-back", title: `${s.where.helper}: ${s.where.fellBack}; it ran again here` }, `${s.where.helper} → here`)
    : h("span", { class: "chip where-helper", title: `Runs on the helper ${s.where.helper}` }, icon("computer"), s.where.helper);
}

/** A stage on a helper (not one that came back here); `sending`: its files are still on their way. */
function onHelper(s) {
  if (!s.where || s.where.fellBack) return null;
  const started = (s.steps || []).some((x) => x.state !== "pending");
  return { name: s.where.helper, sending: s.state === "running" && !started };
}

/** A table of the UI: header cells, then rows of cells (strings or nodes). */
const gridTable = (cls, heads, rows) =>
  h("div", { class: `grid-table ${cls}`, role: "table" },
    h("div", { class: "grid-row head", role: "row" }, heads.map((t) => h("span", { role: "columnheader" }, t))),
    rows.map((cells) => h("div", { class: "grid-row", role: "row" }, cells.map((c) => h("span", { role: "cell" }, c)))));

/** A number of cores, with one decimal when it has one: "3", "2.6". */
const coresText = (n) => String(Math.round(n * 10) / 10);
/** A slowdown: "1.59×". */
const slowText = (x) => `${x.toFixed(2)}×`;

/**
 * The slowdown curve of each place (stage editor, Learned): the shards that ran there as points, the
 * cores wanted per core across and how much slower than quiet up, with the fitted max(1, x)^α.
 */
function slowdownChart(places) {
  const NS = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, text) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    if (text !== undefined) n.textContent = text;
    return n;
  };
  // Read from the page's variables: an SVG attribute takes no var(), and the page's CSP no style attribute.
  const root = getComputedStyle(document.documentElement);
  const colors = [root.getPropertyValue("--accent").trim() || "#8ab4ff", root.getPropertyValue("--helper").trim() || "#a78bfa", "#f0b429", "#4cc38a", "#f97583"];
  const shown = places.filter((p) => p.points && p.points.length);
  const all = shown.flatMap((p) => p.points);
  const xMax = Math.max(2, Math.ceil(Math.max(...all.map(([x]) => x)) * 2) / 2);
  const yMax = Math.max(2, Math.ceil(Math.max(...all.map(([, y]) => y)) * 2) / 2);
  const W = 640, H = 220, l = 40, r = 16, t = 10, b = 26;
  const X = (x) => l + (x / xMax) * (W - l - r);
  const Y = (y) => H - b - ((y - 0.5) / (yMax - 0.5)) * (H - t - b);
  const svg = el("svg", { class: "slowdown-chart", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMinYMin meet", role: "img", "aria-label": "Slowdown against the cores wanted per core, per place" });
  for (let x = 0; x <= xMax; x += 0.5) {
    svg.append(el("line", { class: "grid", x1: X(x), x2: X(x), y1: t, y2: H - b }));
    if (x % 1 === 0) svg.append(el("text", { x: X(x), y: H - 8, "text-anchor": "middle" }, String(x)));
  }
  for (let y = 1; y <= yMax; y += 0.5) {
    svg.append(el("line", { class: "grid", x1: l, x2: W - r, y1: Y(y), y2: Y(y) }));
    svg.append(el("text", { x: l - 6, y: Y(y) + 4, "text-anchor": "end" }, `${y}×`));
  }
  svg.append(el("line", { class: "knee", x1: X(1), x2: X(1), y1: t, y2: H - b }));
  svg.append(el("text", { x: X(1) + 6, y: t + 12 }, "all its cores busy"));
  shown.forEach((p, i) => {
    const color = colors[i % colors.length];
    const alpha = p.alpha ?? p.plannedAlpha ?? 1;
    let d = "";
    for (let k = 0; k <= 60; k++) {
      const x = (k / 60) * xMax;
      d += `${k ? "L" : "M"}${X(x).toFixed(1)},${Y(Math.min(yMax, Math.max(1, x) ** alpha)).toFixed(1)}`;
    }
    // An alpha not fitted there (here's, or 1) is drawn dashed.
    const assumed = p.alpha === null || p.alpha === undefined;
    svg.append(el("path", { d, fill: "none", stroke: color, "stroke-width": assumed ? 1.5 : 2.5, ...(assumed ? { "stroke-dasharray": "6 5" } : {}) }));
    for (const [x, y] of p.points) svg.append(el("circle", { cx: X(x), cy: Y(Math.min(y, yMax)), r: 4, fill: color, "fill-opacity": 0.75 }));
  });
  const legend = h("div", { class: "slowdown-legend" }, shown.map((p, i) => h("span", {},
    h("b", { style: { background: colors[i % colors.length] } }),
    `${p.where}${p.cores ? `, ${coresText(p.cores)} cores` : ""}, α = ${p.alpha ?? p.plannedAlpha ?? 1}${p.alpha === null || p.alpha === undefined ? " (assumed)" : ""} (${p.points.length} shard${p.points.length === 1 ? "" : "s"})`)));
  return h("div", { class: "slowdown" },
    svg, legend,
    h("span", { class: "muted small" }, "Each point is a shard that passed: across, the cores wanted at its place per core (Σd / cores); up, how much slower its tests ran than on a quiet place. The line is the learned max(1, x)^α; until 5 shards wanted more than the cores, α is here's, else 1."));
}

/**
 * "What the plan counted on" of a split planned by cores (src/core/shards.ts): per place its cores,
 * its shards, the cores the stages there already kept busy, the cores wanted with its shards and the
 * slowdown that gives; then the layouts the plan weighed, the chosen one first.
 */
function countedByCores(sp, shards, helperText, learned) {
  const places = sp.places || [];
  const layouts = sp.layouts || [];
  const chosen = layouts.find((l) => l.chosen);
  // Layouts are keyed by place (here, helper:<id>): helper names need not be unique.
  const keyOf = (p) => (p.helperId ? `helper:${p.helperId}` : "here");
  const shardKey = (sh) => (sh.where ? `helper:${sh.where.helperId}` : "here");
  const shardsAt = (p) => (chosen ? chosen.counts[keyOf(p)] ?? 0 : shards.filter((sh) => shardKey(sh) === keyOf(p)).length);
  const rows = places.map((p) => {
    const n = shardsAt(p);
    const busy = p.busy || 0;
    const wanted = busy + n * (p.wants || 0);
    const slowdown = chosen && chosen.slowdown[keyOf(p)] !== undefined ? chosen.slowdown[keyOf(p)] : p.cores ? Math.max(1, wanted / p.cores) ** (p.alpha || 1) : null;
    const none = h("span", { class: "muted" }, "—");
    return [
      p.helperId ? helperText(p.where) : "here",
      p.cores ? coresText(p.cores) : none,
      String(n),
      busy ? `${coresText(busy)} cores` : none,
      n && p.wants ? `${busy ? `${coresText(busy)} + ` : ""}${n}×${coresText(p.wants)} = ${coresText(wanted)}` : none,
      n && slowdown !== null ? h("span", { title: `Wanted ${coresText(wanted)} of ${coresText(p.cores)} cores; α ${p.alpha ?? 1}` }, slowText(slowdown)) : none,
      msText(p.setupMs),
      p.sendMs === null || p.sendMs === undefined ? none : `${msText(p.sendMs)}${n > 1 ? ", once" : ""}`,
      h("span", { title: `Learned from ${learned(p)}` }, p.factor.toFixed(2)),
    ];
  });
  const cols = places.map((p) => ({ key: keyOf(p), name: p.where }));
  const longest = Math.max(1, ...layouts.map((l) => l.finishMs));
  const total = (l) => Object.values(l.counts).reduce((a, b) => a + b, 0);
  const layoutRows = layouts.map((l) => {
    const onHelpers = cols.slice(1).reduce((a, c) => a + (l.counts[c.key] || 0), 0);
    const note = l.chosen
      ? badge("chosen", "ok")
      : cols.length > 1 && !onHelpers
        ? h("span", { class: "muted small" }, "no sending")
        : chosen && l.finishMs >= chosen.finishMs && total(l) > total(chosen)
          ? h("span", { class: "muted small" }, "not sooner, ties up more rooms")
          : "";
    return [
      h(l.chosen ? "strong" : "span", {}, cols.map((c) => l.counts[c.key] || 0).join(" + ")),
      ...cols.map((c) => (l.counts[c.key] && l.slowdown[c.key] !== undefined ? slowText(l.slowdown[c.key]) : h("span", { class: "muted" }, "—"))),
      h("div", { class: "finish-bar", role: "img", "aria-label": `ends in ${msText(l.finishMs)}` }, h("i", { style: { width: `${Math.round((l.finishMs / longest) * 100)}%` } })),
      msText(l.finishMs),
      note,
    ];
  });
  const layoutTable = gridTable("layouts-table", [cols.map((c) => c.name).join(" + "), ...cols.map((c) => `Slowdown ${c.name}`), "Finish", "Ends in", ""], layoutRows);
  layoutTable.style.gridTemplateColumns = `minmax(min-content, 1fr) repeat(${cols.length}, minmax(min-content, 1fr)) minmax(140px, 3fr) minmax(min-content, 1fr) minmax(min-content, 2fr)`;
  const cpus = new Map();
  for (const sh of shards) if (sh.cpus && !cpus.has(shardKey(sh))) cpus.set(shardKey(sh), sh.cpus);
  return [
    h("h3", { class: "split-title" }, "What the plan counted on"),
    gridTable("counted-table cores", ["Where", "Cores", "Shards", "Already running", "Cores wanted", "Slowdown", "Setup", "Sending", "Speed"], rows),
    layouts.length > 1 ? [h("h3", { class: "split-title" }, "Layouts the plan compared"), layoutTable] : null,
    h("p", { class: "muted small" },
      "A shard wants the cores its tests kept busy before (Σd: what the place's stages and shards want together). While that fits in the place's cores they hardly slow each other; past it the tests take (Σd / cores)^α as long, α learned per place. Speed is the time there for the same tests, against here (lower is faster). If a helper drops a shard, it runs here again with the same files.",
      cpus.size ? ` Each shard got REVIEWBOT_SHARD_CPUS, its share of the place's cores: ${[...cpus].map(([k, c]) => `${(cols.find((x) => x.key === k) || { name: k }).name} ${c}`).join(", ")}.` : ""),
  ];
}

/**
 * How a stage was split into shards (run page): where each shard ran, its part and files, what it
 * took against the plan, whether every file ran, and what the plan counted on per machine.
 */
function splitPanel(s) {
  const sp = s.split;
  const shards = s.shards;
  const done = !["running", "pending"].includes(s.state);
  const helperText = (name) => h("span", { class: "helper-text" }, name);
  const places = sp.places || [];
  const free = places.filter((p) => p.rooms > 0).map((p) => `${p.rooms} place${p.rooms === 1 ? "" : "s"} ${p.helperId ? `on ${p.where}` : "here"}`);
  const waited = places.find((p) => !p.helperId && p.waitMs);
  const head = [`split into ${shards.length} shard${shards.length === 1 ? "" : "s"}`, done ? `finished in ${duration(s.startedAt, s.finishedAt)} (planned ${msText(sp.plannedMs)})` : `planned to finish in about ${msText(sp.plannedMs)}`].join(" · ");
  const took = (sh) => {
    if (!sh.startedAt) return h("span", { class: "muted" }, label(sh.state));
    const text = duration(sh.startedAt, sh.finishedAt);
    const cls = sh.state === "success" ? "ok-text" : sh.state === "failure" || sh.state === "error" ? "bad-text" : "";
    return h("span", { class: cls, title: sh.description }, `${sh.state === "success" ? "✓ " : sh.state === "failure" || sh.state === "error" ? "✕ " : ""}${text}`);
  };
  const rows = shards.map((sh) => [
    String(sh.index),
    sh.where ? (sh.where.fellBack ? h("span", { class: "warn-text", title: sh.where.fellBack }, `${sh.where.helper} → here`) : helperText(sh.where.helper)) : "here",
    `${Math.round(sh.share * 100)}%`,
    String(sh.files),
    sh.where && !sh.where.fellBack ? msText(sh.sendMs) : h("span", { class: "muted" }, "—"),
    msText(sh.setupMs),
    msText(sh.testsMs),
    msText(sh.plannedMs),
    took(sh),
  ]);
  const allPassed = shards.every((sh) => sh.state === "success");
  const covered = shards.reduce((a, sh) => a + sh.files, 0);
  const notes = [
    allPassed ? h("span", {}, h("span", { class: "ok-text" }, "✓"), ` Every file ran exactly once: ${covered} of ${sp.files} in the reports.`) : null,
    sp.newFiles
      ? h("span", {}, sp.newFiles === sp.files ? "No file has a time yet: they all count alike." : `${sp.newFiles} new file${sp.newFiles === 1 ? "" : "s"} without a time yet: counted at the median${sp.medianMs ? `, ${msText(sp.medianMs)} each` : ""}.`)
      : null,
    sp.unused ? h("span", {}, `Not used: ${sp.unused} more place${sp.unused === 1 ? "" : "s"} (a shard's setup there would cost more than it saves).`) : null,
  ].filter(Boolean);
  const learned = (p) => (p.measured ? `the last ${p.measured} shard${p.measured === 1 ? "" : "s"} ${p.helperId ? "there" : "here"}` : p.helperId ? "a guess: the helper's speed, nothing learned there yet" : "a guess: nothing learned yet");
  return h("section", { class: "panel split-panel", "aria-label": `How ${s.name} was split` },
    h("div", { class: "panel-head" }, h("h2", {}, s.name), h("span", { class: "muted small" }, head), h("span", { class: "spacer" }), badge(s.state)),
    h("h3", { class: "split-title" }, "How it was split"),
    h("p", { class: "muted" },
      free.length ? `Free when it started: ${free.join(", ")}. ` : "",
      waited ? `No room was free here: it counted on one in about ${msText(waited.waitMs)}. ` : "",
      "Each shard got the part that makes them all finish at about the same time."),
    gridTable("split-table", ["Shard", "Where", "Share", "Files", "Sending", "Setup", "Tests", "Planned", "Took"], rows),
    notes.length ? h("div", { class: "split-notes" }, notes) : null,
    places.length && places.some((p) => p.cores)
      ? countedByCores(sp, shards, helperText, learned)
      : places.length
      ? [
          h("h3", { class: "split-title" }, "What the plan counted on"),
          gridTable("counted-table", ["Machine", "Speed for this stage", "Setup", "Sending the files", "Learned from"], places.map((p) => [
            p.helperId ? helperText(p.where) : "here",
            p.factor.toFixed(2),
            msText(p.setupMs),
            p.sendMs === null || p.sendMs === undefined ? h("span", { class: "muted" }, "—") : msText(p.sendMs),
            h("span", { class: "muted" }, learned(p)),
          ])),
          h("p", { class: "muted small" }, "Speed is the time there for the same tests, against here (lower is faster). If a helper drops a shard, it runs here again with the same files. When no helper has room, the stage is split over the places here only."),
        ]
      : null);
}

/**
 * How the split stages of a group were planned together (src/core/shards.ts planGroup): what was
 * free, the layouts the plan compared (each stage's shards, when the group would end), and every
 * shard of the group with the cores it got.
 */
function groupPanel(run, number, plan) {
  const members = plan.stages.map((id) => run.stages.find((s) => s.id === id)).filter(Boolean);
  const done = members.every((m) => !["running", "pending"].includes(m.state));
  const started = Math.min(...members.map((m) => m.startedAt || Infinity));
  const end = Math.max(...members.map((m) => m.finishedAt || 0));
  const head = done ? `finished in ${duration(started, end)} (planned ${msText(plan.plannedMs)})` : `planned together · ends at about ${msText(plan.plannedMs)}`;
  const state = members.some((m) => m.state === "running") ? "running" : members.every((m) => m.state === "success") ? "success" : (members.find((m) => m.state !== "success") || { state: "pending" }).state;
  const here = members[0].split.places && members[0].split.places.find((p) => !p.helperId);
  const helpers = (members[0].split.places || []).filter((p) => p.helperId && p.rooms > 0);
  const free = [here && here.rooms ? `${here.rooms} place${here.rooms === 1 ? "" : "s"} here` : null, ...helpers.map((p) => `${p.rooms} on ${p.where}`)].filter(Boolean);
  const listed = members.map((m) => `${m.name} ${m.split.files} file${m.split.files === 1 ? "" : "s"}`).join(", ");
  const placeName = (k) => {
    if (k === "here") return "here";
    for (const m of members) for (const p of m.split.places || []) if (p.helperId && `helper:${p.helperId}` === k) return `on ${p.where}`;
    return k;
  };
  const countsText = (counts) => Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${n} ${placeName(k)}`).join(" + ") || "—";
  const longest = Math.max(1, ...plan.layouts.map((l) => l.finishMs));
  const chosen = plan.layouts.find((l) => l.chosen);
  const layoutRows = plan.layouts.map((l) => {
    const total = Object.values(l.counts).reduce((a, c) => a + Object.values(c).reduce((x, y) => x + y, 0), 0);
    const chosenTotal = chosen ? Object.values(chosen.counts).reduce((a, c) => a + Object.values(c).reduce((x, y) => x + y, 0), 0) : 0;
    const last = members.reduce((a, m) => ((l.ends[m.id] || 0) > (l.ends[a.id] || 0) ? m : a), members[0]);
    const note = l.chosen ? badge("chosen", "ok") : chosen && l.finishMs >= chosen.finishMs && total > chosenTotal ? h("span", { class: "muted small" }, "not sooner, ties up more places") : h("span", { class: "muted small" }, `${last.name} ends last`);
    return [
      ...members.map((m) => h(l.chosen ? "strong" : "span", {}, countsText(l.counts[m.id] || {}))),
      h("div", { class: "finish-bar", role: "img", "aria-label": `the group ends in ${msText(l.finishMs)}` }, h("i", { style: { width: `${Math.round((l.finishMs / longest) * 100)}%` } })),
      h(l.chosen ? "strong" : "span", {}, msText(l.finishMs)),
      note,
    ];
  });
  const layoutTable = gridTable("layouts-table", [...members.map((m) => m.name), "Group ends", "Ends in", ""], layoutRows);
  layoutTable.style.gridTemplateColumns = `repeat(${members.length}, minmax(min-content, 1fr)) minmax(140px, 3fr) minmax(min-content, 1fr) minmax(min-content, 2fr)`;
  const took = (sh) => {
    if (!sh.startedAt) return h("span", { class: "muted" }, label(sh.state));
    const cls = sh.state === "success" ? "ok-text" : sh.state === "failure" || sh.state === "error" ? "bad-text" : "";
    return h("span", { class: cls, title: sh.description }, `${sh.state === "success" ? "✓ " : sh.state === "failure" || sh.state === "error" ? "✕ " : ""}${duration(sh.startedAt, sh.finishedAt)}`);
  };
  const shardRows = members.flatMap((m) => (m.shards || []).map((sh) => [
    m.name,
    String(sh.index),
    sh.where ? (sh.where.fellBack ? h("span", { class: "warn-text", title: sh.where.fellBack }, `${sh.where.helper} → here`) : h("span", { class: "helper-text" }, sh.where.helper)) : "here",
    `${Math.round(sh.share * 100)}%`,
    String(sh.files),
    sh.cpus ? String(sh.cpus) : h("span", { class: "muted" }, "—"),
    msText(sh.plannedMs),
    took(sh),
  ]));
  const shardTable = gridTable("group-shards-table", ["Stage", "Shard", "Where", "Share", "Files", "CPUs", "Planned", "Took"], shardRows);
  return h("section", { class: "panel split-panel", "aria-label": `How group ${number} was split` },
    h("div", { class: "panel-head" }, h("h2", {}, `Group ${number}`), h("span", { class: "muted small" }, `${members.map((m) => m.name).join(" + ")} · ${head}`), h("span", { class: "spacer" }), badge(state)),
    h("h3", { class: "split-title" }, "How the group was split"),
    h("p", { class: "muted" },
      free.length ? `Free when the group started: ${free.join(", ")}. ` : "",
      `Each split stage listed its test files first (${listed}). Then one plan dealt the places between the stages so the whole group ends as early as it can, and gave each shard the part that makes the shards of its stage end together.`),
    plan.layouts.length ? [h("h3", { class: "split-title" }, "Layouts the plan compared"), layoutTable] : null,
    h("h3", { class: "split-title" }, "Shards"),
    shardTable,
    h("p", { class: "muted small" }, "CPUs: each shard's REVIEWBOT_SHARD_CPUS is the cores of its computer shared by all the group's shards there, of every stage. A stage of the group that is not split takes its place here for its usual time, and the plan counts the cores it keeps busy."));
}

function renderRunStages(run) {
  const el = document.getElementById("run-stages");
  if (!el) return;
  const selected = renderRunStages.selected;
  const pick = (id) => renderRunStages.select && renderRunStages.select(id);
  el.replaceChildren(...run.stages.map((s) =>
    h("div", { class: `stage-card ${s.state}${selected === s.id ? " selected" : ""}` },
      h("button", { type: "button", class: "head", onclick: () => pick(s.id), "aria-label": `${s.name}: ${label(s.state)}. Show its log.` },
        dot(s.state), h("strong", {}, s.name), groupChip(s, run.stages), whereChip(s), h("span", { class: "mono muted" }, stageTook(s))),
      h("div", { class: "desc" }, s.description || label(s.state)),
      s.steps && s.steps.length
        ? h("ol", { class: "steps" }, s.steps.map((st) => h("li", { class: st.state },
            stepIcon(st.state), h("span", { class: "grow" }, st.name), h("span", { class: "mono muted" }, st.startedAt ? duration(st.startedAt, st.finishedAt) : ""))))
        : null,
      s.review ? reviewDetail(run, s.review) : null,
      s.shards && s.shards.length
        ? h("ol", { class: "steps shard-list" }, s.shards.map((sh) => {
            const id = shardStream(s.id, sh.index);
            return h("li", { class: sh.state },
              stepIcon(sh.state),
              h("button", { type: "button", class: `link grow${selected === id ? " on" : ""}`, onclick: () => pick(id), title: sh.description }, `Shard ${sh.index} · ${sh.where ? (sh.where.fellBack ? `${sh.where.helper} → here` : sh.where.helper) : "here"} · ${sh.files} files`),
              h("span", { class: "mono muted" }, sh.startedAt ? duration(sh.startedAt, sh.finishedAt) : ""));
          }))
        : null)));
  const splits = document.getElementById("run-splits");
  if (splits) {
    // A group planned together gets its own panel first, then each stage's.
    const shown = new Set();
    splits.replaceChildren(...run.stages.filter((s) => s.split && s.shards && s.shards.length).flatMap((s) => {
      const plan = groupPlanOf(s);
      const key = plan ? plan.stages.join(" ") : null;
      const first = plan && !shown.has(key);
      if (first) shown.add(key);
      return first ? [groupPanel(run, s.group, plan), splitPanel(s)] : [splitPanel(s)];
    }));
  }
  const tabs = document.getElementById("run-tabs");
  if (tabs) {
    tabs.replaceChildren(...logStreams(run).map(({ id, state: st }) =>
      h("button", { type: "button", class: `tab${selected === id ? " active" : ""}`, "aria-pressed": String(selected === id), onclick: () => pick(id) }, st ? dot(st) : null, id)));
  }
  const gateList = document.getElementById("run-gate");
  if (gateList) gateList.replaceChildren(...gateItems(run).map((i) => h("li", { class: i.cls, title: i.title }, h("span", { "aria-hidden": "true" }, i.icon), i.text)));
  const plan = document.getElementById("run-plan");
  if (plan) plan.textContent = run.status === "running" ? mergePlan(run) : "";
  const status = document.getElementById("run-status");
  if (status) status.replaceChildren(runBadge(run));
  const outcome = document.getElementById("run-outcome");
  if (outcome) {
    outcome.className = `callout${GOOD.includes(run.status) ? " good" : BAD.includes(run.status) ? " bad" : ""}`;
    const heading = { merged: "Merged.", passed: "Passed, not merged.", failed: "Not merged.", error: "Not merged.", conflict: "Not merged.", cancelled: "Cancelled.", superseded: "Superseded.", stale: "Skipped.", requeued: "Checking again." }[run.status];
    outcome.replaceChildren(icon(GOOD.includes(run.status) ? "check" : "alert"), h("div", {}, heading ? h("strong", {}, heading) : "", run.outcome || (run.status === "running" ? "Running…" : "")));
    outcome.hidden = !run.outcome && run.status !== "running";
  }
  const passed = document.getElementById("run-passed");
  if (passed) passed.textContent = `${run.stages.filter((s) => s.state === "success").length} / ${run.stages.length} passed`;
  const took = document.getElementById("run-duration");
  if (took) took.textContent = duration(run.startedAt, run.finishedAt);
}

// ---------- history ----------

const STATUS_FILTERS = [["", "All"], ["merged", "Merged"], ["passed", "Passed"], ["failed,conflict", "Failed"], ["not_reviewed", "Not reviewed"], ["error", "Errors"], ["cancelled,superseded", "Cancelled"]];

async function renderHistory(main) {
  const params = new URLSearchParams((location.hash.split("?")[1]) || "");
  const repo = params.get("repo") || "";
  const q = params.get("q") || "";
  const status = params.get("status") || "";
  const offset = Number(params.get("offset") || 0);
  const search = h("input", { type: "search", value: q, placeholder: "Search PR number, title or commit", "aria-label": "Search runs", class: "grow" });
  const repoSelect = h("select", { "aria-label": "Repository", onchange: () => go({ offset: 0 }) }, h("option", { value: "" }, "All repositories"), state.config.repos.map((r) => h("option", { value: r.repo, selected: r.repo === repo }, r.repo)));
  const go = (patch) => {
    const next = { repo: repoSelect.value, q: search.value.trim(), status, offset, ...patch };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v) p.set(k, v);
    location.hash = `#/history?${p}`;
  };
  // The filters are built once; only the results below are refreshed (live), so typing is never lost.
  const results = h("section", { class: "panel flush" }, h("div", { class: "empty pad" }, "Loading…"));
  main.append(
    pageHead("Runs", `The last ${state.config.settings.historyLimit} runs are kept. Open one for its stages and logs.`),
    h("form", { class: "row filters", role: "search", onsubmit: (e) => { e.preventDefault(); go({ offset: 0 }); } },
      search, repoSelect,
      h("div", { class: "seg", role: "group", "aria-label": "Status" }, STATUS_FILTERS.map(([value, text]) =>
        h("button", { type: "button", class: value === status ? "on" : null, "aria-pressed": String(value === status), onclick: () => go({ status: value, offset: 0 }) }, text)))),
    results);
  const limit = 50;
  const load = async () => {
    const query = new URLSearchParams({ limit, offset });
    if (repo) query.set("repo", repo);
    if (q) query.set("q", q);
    if (status) query.set("status", status);
    const data = await act(() => api("GET", `/runs?${query}`));
    if (!data || !results.isConnected) return;
    results.replaceChildren(
      data.runs.length
        ? h("div", { class: "table-wrap" }, h("table", { class: "runs-table" },
            h("thead", {}, h("tr", {}, ["Status", "Pull request", "Stages", "Commit", "Started"].map((t, i) => h("th", { class: i === 4 ? "num" : null }, t)))),
            h("tbody", {}, data.runs.map((r) => h("tr", {},
              h("td", {}, runBadge(r)),
              h("td", {},
                h("div", { class: "pr-line" }, h("a", { href: `#/runs/${r.id}` }, `${r.repo.split("/").pop()}#${r.number}`), attemptChip(r)),
                r.title ? h("div", { class: "title" }, r.title) : null,
                r.outcome ? h("div", { class: "muted small" }, r.outcome) : null),
              h("td", {}, h("div", { class: "pips" }, r.stages.map((s) => {
                const warn = s.review && s.review.verdict === "not_reviewed";
                return h("span", { class: `pip ${warn ? "warn" : s.state}`, title: `${s.name}: ${warn ? "not reviewed" : label(s.state)}` }, s.id);
              }))),
              h("td", {}, h("span", { class: "mono" }, short(r.sha)), h("div", { class: "sub-line" }, r.reason)),
              h("td", { class: "num when", title: new Date(r.startedAt).toLocaleString() }, agoText(r.startedAt),
                h("div", { class: "sub-line mono" }, r.finishedAt ? duration(r.startedAt, r.finishedAt) : durationText(r.startedAt))))))))
        : h("div", { class: "empty pad" }, q || status || repo ? "No runs match." : "No runs yet."),
      h("div", { class: "table-foot" },
        h("span", { class: "muted" }, data.runs.length ? `${offset + 1}–${offset + data.runs.length} of ${data.total} run${data.total === 1 ? "" : "s"}` : ""),
        h("div", { class: "row" },
          h("button", { class: "small", type: "button", disabled: offset === 0, onclick: () => go({ offset: Math.max(0, offset - limit) }) }, "Newer"),
          h("button", { class: "small", type: "button", disabled: offset + data.runs.length >= data.total, onclick: () => go({ offset: offset + limit }) }, "Older"))));
  };
  live.history = load;
  await load();
}

// ---------- repositories ----------

/**
 * The stages' group numbers, in list order. A run from before groups has `mode` instead: neighbouring
 * async stages shared a group, a sync stage was alone.
 */
function groupNumbers(stages) {
  let n = 0;
  let previous = null;
  return stages.map((s) => {
    if (typeof s.group === "number") return s.group;
    if (!(s.mode === "async" && previous === "async")) n++;
    previous = s.mode;
    return n;
  });
}

/** A group's state on the timeline: failed, running, passed, or still waiting (or not run). */
function groupState(stages) {
  if (stages.some((s) => s.state === "failure" || s.state === "error")) return "failure";
  if (stages.some((s) => s.state === "running")) return "running";
  if (stages.every((s) => s.state === "success")) return "success";
  return "waiting";
}

/** "group 2": green when the stage runs beside others of its group, blue when it runs alone. */
function groupChip(s, stages) {
  const numbers = groupNumbers(stages);
  const mine = numbers[stages.indexOf(s)];
  const size = numbers.filter((n) => n === mine).length;
  const c = chip(`group ${mine}`, size > 1 ? "async" : "sync");
  c.title = size > 1 ? "Runs in parallel with the other stages of its group" : "Runs alone: the groups after it wait for it";
  return c;
}

/** The steps a pull request goes through: the groups, one after another; the stages of a group run together. */
function flowGroups(stages) {
  const list = stages.filter((x) => x.enabled);
  const numbers = groupNumbers(list);
  const groups = [];
  list.forEach((s, i) => {
    if (i > 0 && numbers[i] === numbers[i - 1]) groups[groups.length - 1].push(s);
    else groups.push([s]);
  });
  return groups;
}

function flowSummary(stages) {
  const groups = flowGroups(stages);
  return groups.length ? groups.map((g) => g.map((s) => s.id).join(" ∥ ")).join(" → ") : "no stages";
}

/** The repository cards: refreshed live (configuration, webhook state); the add form below is not touched. */
function renderReposList() {
  const el = document.getElementById("repos-list");
  if (!el || !state.config) return;
  const forwarders = state.status ? state.status.forwarders : [];
  el.replaceChildren(
    state.config.repos.length
      ? h("div", { class: "stack" }, state.config.repos.map((r) => {
          const f = forwarders.find((x) => x.repo === r.repo);
          return h("section", { class: "panel repo-card" },
            h("div", { class: "grow" },
              h("a", { href: `#/repos/${r.repo}` }, h("strong", {}, r.repo)),
              h("div", { class: "muted small" }, `into ${r.baseBranch} · ${flowSummary(r.stages)}`),
              (state.config.risks[r.repo] || []).map((risk) => h("div", { class: "warn" }, risk))),
            h("div", { class: "badges" },
              r.enabled ? badge("enabled", "ok") : badge("disabled", "idle"),
              chip(r.merge ? "auto-merge" : "report only"),
              r.enabled ? h("span", { class: "row small muted" }, dot(f && f.up ? "up" : "failure"), f && f.up ? "webhooks live" : "webhooks down") : null));
        }))
      : h("div", { class: "panel empty" }, "No repositories yet."));
}

function renderRepos(main) {
  const name = h("input", { placeholder: "owner/name", required: true, pattern: "[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+" });
  const base = h("input", { placeholder: "main", value: "main", required: true });
  main.append(
    pageHead("Repositories", "Each repository has its own pipeline of stages and its own merge rules."),
    h("div", { id: "repos-list" }),
    h("section", { class: "panel" },
      h("h2", {}, "Add a repository"),
      h("p", { class: "muted small" }, "The GitHub token (GH_TOKEN) must have access to it: contents, pull requests, commit statuses and webhooks read and write. A new repository starts disabled; add its stages, then enable it."),
      h("form", {
        class: "fields",
        onsubmit: async (e) => {
          e.preventDefault();
          const created = await act(() => api("POST", "/repos", { repo: name.value.trim(), baseBranch: base.value.trim(), enabled: false }), "Repository added");
          if (created) {
            await loadConfig();
            location.hash = `#/repos/${created.repo}`;
          }
        },
      }, h("label", {}, "Repository", name), h("label", {}, "Base branch", base), h("div", { class: "row" }, h("button", { class: "primary", type: "submit" }, "Add"))))
  );
  renderReposList();
}

function newCommandStage(id) {
  return { id, enabled: true, kind: "command", workspace: "shared", steps: [{ name: "Install", run: "npm ci", timeoutMinutes: 15, env: {} }] };
}

const isReviewKind = (kind) => kind === "ai-review";

/** The AI providers a review stage tries, first to last: its own alone, or the review order. */
function stageProvidersOf(stage) {
  const settings = state.config ? state.config.settings : null;
  if (!settings) return [];
  const ids = stage && stage.provider ? [stage.provider] : settings.aiProviderOrder || [];
  return ids.map((id) => settings.aiProviders.find((p) => p.id === id)).filter(Boolean);
}

/** The first AI provider a review stage tries. */
function stageProviderOf(stage) {
  return stageProvidersOf(stage)[0] || null;
}

/** "Claude API → Claude Code": the review order by name. */
function reviewOrderText() {
  return stageProvidersOf(null).map((p) => p.name).join(" → ") || "none";
}

function newReviewStage(id) {
  const defaults = state.config.repos.flatMap((r) => r.stages).find((s) => isReviewKind(s.kind));
  return {
    id, enabled: true, kind: "ai-review", provider: "", model: "", batchLines: 1500, timeoutMinutes: 40, lockfileCheck: true,
    skip: ["^package-lock\\.json$", "\\.snap$"],
    instructions: defaults ? defaults.instructions : "Read the repository's own standards first when they exist: CLAUDE.md, AGENTS.md, CONTRIBUTING.md and .claude/rules/.",
  };
}

/** "the worktree and the databases main, control", as the server says it (describeShared). */
function describeShared(s, withDatabases) {
  const data = s.databases.length > 0 || s.repoEnv;
  const db = withDatabases ? `the database${s.databases.length > 1 ? "s" : ""} ${s.databases.join(", ")}` : "the database";
  if (s.worktree && data) return `the worktree and ${db}`;
  if (s.worktree) return "the worktree";
  return withDatabases ? db : "the database (same repository env)";
}

const sharesNothing = (s) => !s.worktree && !s.databases.length && !s.repoEnv;

/**
 * Same rule as the server (sharingReport in src/config/schema.ts): two command stages in one group
 * share the worktree, or the database (the repository's databases when there are any; else
 * the repository env). A pair is quiet while the acknowledged groups that hold both stages cover
 * everything it shares. `pairs` has every pair that shares something, `risks` the ones that warn.
 */
function sharingReport(stages, databases = [], groups = []) {
  const list = stages.filter((s) => s.enabled);
  const numbers = groupNumbers(list);
  const withDatabases = databases.length > 0;
  const pairs = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (numbers[i] !== numbers[j] || list[i].kind !== "command" || list[j].kind !== "command") continue;
      const a = list[i];
      const b = list[j];
      const shares = {
        worktree: a.workspace === "shared" && b.workspace === "shared",
        databases: databases.filter((d) => dbMode(a, d.id) === "run" && dbMode(b, d.id) === "run").map((d) => d.id),
        repoEnv: !withDatabases,
      };
      if (sharesNothing(shares)) continue;
      const holding = groups.filter((g) => g.stages.includes(a.id) && g.stages.includes(b.id));
      const known = {
        worktree: shares.worktree && holding.some((g) => g.worktree),
        databases: shares.databases.filter((id) => holding.some((g) => (g.databases || []).includes(id))),
        repoEnv: shares.repoEnv && holding.some((g) => g.repoEnv),
      };
      const open = {
        worktree: shares.worktree && !known.worktree,
        databases: shares.databases.filter((id) => !known.databases.includes(id)),
        repoEnv: shares.repoEnv && !known.repoEnv,
      };
      const names = holding.map((g) => g.name || g.stages.join(", ")).join("; ");
      const text = sharesNothing(open)
        ? ""
        : `${a.id} and ${b.id} can run at the same time and share ${describeShared(open, withDatabases)}${sharesNothing(known) ? "" : ` (${describeShared(known, withDatabases)} acknowledged in ${names})`}`;
      pairs.push({ a: a.id, b: b.id, shares, known, open, holding, text });
    }
  }
  return { pairs, risks: pairs.filter((p) => p.text), quiet: (g) => pairs.filter((p) => !p.text && p.holding.includes(g)) };
}

/** The groups without the stages and databases that are gone (the server would refuse them). */
function pruneSharing(repo) {
  const stages = new Set(repo.stages.map((s) => s.id));
  const dbs = new Set((repo.databases || []).map((d) => d.id));
  return (repo.acknowledgedSharing || [])
    .map((g) => ({ ...g, stages: g.stages.filter((id) => stages.has(id)), databases: (g.databases || []).filter((id) => dbs.has(id)) }))
    .filter((g) => g.stages.length >= 2 && (g.worktree || g.databases.length > 0 || g.repoEnv));
}

const REPO_FIELDS = { enabled: "enabled", merge: "auto-merge", baseBranch: "base branch", mergeMethod: "merge method", doNotMergeLabel: "never-merge label", postReport: "PR report", incrementalRetries: "incremental retries", externalHelpers: "external helpers" };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Ranges of 1-based numbers: [4, 5, 7] -> "4–5, 7". */
function ranges(numbers) {
  const out = [];
  for (const n of numbers) {
    const last = out[out.length - 1];
    if (last && last[1] === n - 1) last[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(", ");
}

/**
 * The shape the other tabs need before JSON text becomes the draft (the server checks everything
 * else when it is saved). Returns a problem, or "".
 */
function jsonShapeProblem(value) {
  const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  if (!isObject(value)) return "expected an object";
  if (!Array.isArray(value.stages)) return "\"stages\" must be a list";
  if (!isObject(value.env)) return "\"env\" must be an object";
  if (value.databases !== undefined && !Array.isArray(value.databases)) return "\"databases\" must be a list";
  if (value.acknowledgedSharing !== undefined && !Array.isArray(value.acknowledgedSharing)) return "\"acknowledgedSharing\" must be a list";
  for (const [i, g] of (value.acknowledgedSharing || []).entries()) if (!isObject(g) || !Array.isArray(g.stages)) return `acknowledgedSharing ${i + 1} needs "stages", a list`;
  for (const [i, stage] of value.stages.entries()) {
    if (!isObject(stage) || typeof stage.id !== "string") return `stage ${i + 1} needs an "id"`;
    if (stage.kind === "command" && !Array.isArray(stage.steps)) return `stage ${stage.id}: "steps" must be a list`;
  }
  return "";
}

/** What differs between the saved repository and the draft, one short phrase per change. */
function draftChanges(original, draft) {
  const out = [];
  for (const [key, text] of Object.entries(REPO_FIELDS)) if (!same(original[key], draft[key])) out.push(text);
  if (!same(original.env, draft.env)) out.push("environment");
  if (!same(original.databases || [], draft.databases || [])) out.push("databases");
  if (!same(original.acknowledgedSharing || [], draft.acknowledgedSharing || [])) out.push("acknowledged sharing");
  const before = new Map(original.stages.map((s) => [s.id, s]));
  const after = new Set(draft.stages.map((s) => s.id));
  for (const s of draft.stages) {
    const old = before.get(s.id);
    const name = s.name || s.id;
    if (!old) { out.push(`${name}: added`); continue; }
    if (same(old, s)) continue;
    const parts = [];
    if (s.kind === "command" && old.kind === "command" && !same(old.steps, s.steps)) {
      const edited = [];
      for (let i = 0; i < Math.max(old.steps.length, s.steps.length); i++) if (!same(old.steps[i], s.steps[i])) edited.push(i + 1);
      parts.push(old.steps.length === s.steps.length ? `step${edited.length > 1 ? "s" : ""} ${ranges(edited)} edited` : `steps ${old.steps.length} → ${s.steps.length}`);
    }
    const { steps: _a, ...restOld } = old;
    const { steps: _b, ...restNew } = s;
    if (!same(restOld, restNew)) parts.push("settings");
    out.push(`${name}: ${parts.join(", ")}`);
  }
  for (const s of original.stages) if (!after.has(s.id)) out.push(`${s.name || s.id}: removed`);
  const order = (list) => list.map((s) => s.id).filter((id) => before.has(id) && after.has(id));
  if (!same(order(original.stages), order(draft.stages))) out.push("stage order");
  return out;
}

const VISIBLE_STEPS = 6;

function renderRepo(main, name) {
  state.ai = null;
  api("GET", "/ai").then((data) => {
    state.ai = data;
    if (live.ai) live.ai(data);
  }).catch(() => undefined);
  let original = state.config.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
  if (!original) return main.append(h("div", { class: "panel" }, "Repository not found."));
  const copy = () => JSON.parse(JSON.stringify(original));
  let draft = copy();
  let tab = "pipeline";
  let jsonError = "";
  // What is typed in the JSON tab while it is not valid, so a re-render does not throw it away.
  let jsonText = "";
  let dragFrom = -1;
  // Groups added with "+ Group" that have no stage yet: shown after the last group, never saved.
  let emptyGroups = 0;
  // Acknowledged as safe: whether the panel is open, and the group being edited ({ index: -1 } for a new one).
  let ackOpen = false;
  let ackForm = null;
  // Keyed by the stage objects of the draft, so they follow a stage when it moves.
  const open = new Set(draft.stages.slice(0, 1));
  const allSteps = new Set();
  const container = h("div", { class: "stack" });
  // The save bar and its buttons are built once and live outside the re-rendered container: a text
  // field's change event fires on the mousedown that blurs it, and a Save button replaced or
  // disabled at that moment would swallow the click.
  const savebarText = h("span", { class: "grow" });
  const saveButton = h("button", { class: "primary", onclick: () => save() }, "Save");
  const savebar = h("div", { class: "savebar clean" },
    dot(),
    savebarText,
    h("button", { class: "ghost", onclick: () => { draft = copy(); jsonError = ""; open.clear(); open.add(draft.stages[0]); render(); } }, "Discard"),
    saveButton);
  // Shown when the repository changed elsewhere while this page has unsaved changes.
  const notice = h("div", { class: "callout warn changed-elsewhere", role: "status", hidden: true });
  main.append(notice, container, savebar);

  /** Takes a newer saved version: keeps the open tab and the expanded stages (by id). */
  const takeVersion = (next) => {
    const openIds = [...open].map((stage) => stage.id);
    original = next;
    draft = copy();
    jsonError = "";
    open.clear();
    for (const id of openIds) {
      const stage = draft.stages.find((x) => x.id === id);
      if (stage) open.add(stage);
    }
    notice.hidden = true;
    render();
  };
  let waiting = null;
  live.config = (config) => {
    state.config = config;
    const next = config.repos.find((r) => r.repo.toLowerCase() === name.toLowerCase());
    if (!next) {
      notice.replaceChildren("This repository was removed elsewhere (in another tab or over MCP). ", h("a", { href: "#/repos" }, "Back to the repositories"));
      notice.hidden = false;
      return;
    }
    if (same(next, original)) return;
    const dirty = !!jsonError || !same(draft, original);
    // Our own save comes back as the same content: just take it.
    if (!dirty || same(next, draft)) {
      // Someone typing here keeps typing; the new version comes in when the field is left.
      if (editing()) {
        waiting = next;
        return;
      }
      return takeVersion(next);
    }
    notice.replaceChildren(
      "This repository was changed elsewhere (in another tab or over MCP) while you have unsaved changes here. ",
      h("button", { class: "small", type: "button", onclick: () => takeVersion(next) }, "Load the new version"),
      " discards them; Save keeps yours.");
    notice.hidden = false;
  };
  // On the page's own container, so it goes with the page (focusout bubbles up to it).
  container.addEventListener("focusout", () => setTimeout(() => {
    if (waiting && !editing() && live.config) {
      const next = waiting;
      waiting = null;
      if (!jsonError && same(draft, original)) takeVersion(next);
      else live.config(state.config);
    }
  }, 0));
  live.ai = () => { if (container.isConnected && !editing()) render(); };
  live.unsaved = () => !!jsonError || !same(draft, original);
  live.status = () => {
    const el = document.getElementById("repo-webhooks");
    if (el) el.replaceChildren(webhooksBadge());
  };
  const webhooksBadge = () => {
    if (!draft.enabled) return "";
    const forwarder = state.status ? state.status.forwarders.find((f) => f.repo === draft.repo) : null;
    return forwarder && forwarder.up ? badge("webhooks live", "ok") : badge("webhooks down", "failed");
  };

  const save = async () => {
    if (jsonError) return toast(`Fix the JSON first: ${jsonError}`, true);
    if (same(draft, original)) return toast("No changes to save");
    const { repo, ...changes } = draft;
    // Stages or databases removed in the draft leave the groups that named them.
    changes.acknowledgedSharing = pruneSharing(draft);
    const saved = await act(() => api("PUT", `/repos/${repo}`, changes), "Saved");
    if (saved) {
      await loadConfig();
      route();
    }
  };

  const refreshSavebar = () => {
    const changes = jsonError ? [] : draftChanges(original, draft);
    savebar.className = `savebar${changes.length || jsonError ? "" : " clean"}`;
    // Like the design: the bar appears only when there is something to save.
    savebar.hidden = !changes.length && !jsonError;
    updateToTop();
    saveButton.textContent = tab === "pipeline" ? "Save pipeline" : "Save";
    if (jsonError) savebarText.textContent = `The JSON is not valid: ${jsonError}`;
    else if (!changes.length) savebarText.textContent = "No changes";
    else {
      const shown = changes.slice(0, 3).join(" · ");
      savebarText.textContent = `${changes.length} unsaved change${changes.length > 1 ? "s" : ""} · ${shown}${changes.length > 3 ? ` · ${changes.length - 3} more` : ""}`;
    }
  };

  /** The last group that has a stage. */
  const lastGroup = () => draft.stages.reduce((m, s) => Math.max(m, s.group || 0), 0);

  /** As the server keeps them (groupStages): the list in group order, the groups numbered 1, 2, 3… without gaps. */
  const normalizeGroups = () => {
    const numbers = groupNumbers(draft.stages);
    const order = new Map(draft.stages.map((s, i) => [s, i]));
    draft.stages.forEach((s, i) => (s.group = numbers[i]));
    draft.stages.sort((a, b) => a.group - b.group || order.get(a) - order.get(b));
    let n = 0;
    let last = null;
    for (const s of draft.stages) {
      if (s.group !== last) n++;
      last = s.group;
      s.group = n;
    }
  };

  /** Puts a stage in group `n` (a number, or "new": a group of its own after the last one). */
  const setGroup = (s, value) => {
    const last = lastGroup();
    let n = value === "new" ? last + 1 : Number(value);
    // A group after the last one with a stage is one of the empty ones (or the new one): it has a
    // stage now. The empty ones are all alike, so the first of them takes it, and the others stay.
    if (n > last) {
      n = last + 1;
      emptyGroups = Math.max(0, emptyGroups - 1);
    }
    s.group = n;
    normalizeGroups();
    render();
  };

  /** Moves a stage to where another one is: into that stage's group, before or after it. */
  const moveStage = (from, to) => {
    if (from === to || from < 0 || to < 0 || from >= draft.stages.length || to >= draft.stages.length) return;
    const target = draft.stages[to];
    const [stage] = draft.stages.splice(from, 1);
    stage.group = target.group;
    draft.stages.splice(to, 0, stage);
    normalizeGroups();
    render();
  };

  const render = () => {
    const field = (text, input) => h("label", {}, text, input);
    const bind = (key, input, parse) => {
      input.addEventListener("change", () => {
        draft[key] = parse ? parse(input) : input.value;
        if (key === "postReport" && !draft.postReport) draft.incrementalRetries = false;
        render();
      });
      return input;
    };
    const [owner, repoName] = draft.repo.split("/");
    const sections = [["pipeline", "Pipeline", null], ["merging", "Merging", null], ["env", "Environment", String(Object.keys(draft.env).length)], ["json", "JSON", null]];
    let body;
    if (tab === "pipeline") body = pipeline();
    else if (tab === "merging") {
      body = h("section", { class: "panel" },
        h("div", { class: "fields" },
          h("label", { class: "check wide" }, bind("merge", switchInput({ checked: draft.merge }), (i) => i.checked), "Merge when every stage passed"),
          field("Base branch", bind("baseBranch", h("input", { value: draft.baseBranch }))),
          field("Merge method", bind("mergeMethod", h("select", {}, ["merge", "squash", "rebase"].map((m) => h("option", { value: m, selected: m === draft.mergeMethod }, METHODS[m]))))),
          field("Never-merge label", bind("doNotMergeLabel", h("input", { value: draft.doNotMergeLabel }))),
          h("label", { class: "check wide" }, bind("postReport", switchInput({ checked: draft.postReport }), (i) => i.checked), "Post a report on the PR after each run"),
          // The failed checks to retry first are read back from the last report: no report, no retries.
          h("label", { class: `check wide${draft.postReport ? "" : " off"}` },
            bind("incrementalRetries", switchInput({ checked: draft.postReport && draft.incrementalRetries, disabled: !draft.postReport }), (i) => i.checked),
            "After a failed run, AI reviews check first their batches that failed, then the others"),
          h("label", { class: "check wide" }, bind("externalHelpers", switchInput({ checked: !!draft.externalHelpers }), (i) => i.checked), "External helpers (outside your network) may run this repository's stages")),
        h("p", { class: "muted small" }, "A pull request merges only when every enabled stage reports success, the head and the base are unchanged since the check, and it has no never-merge label."));
    } else if (tab === "env") {
      const envRows = Object.entries(draft.env);
      body = h("section", { class: "panel" },
        h("h2", {}, "Environment for pull request code"),
        h("p", { class: "muted small" }, "Test values only: the code under test can read them and they are shown here. ${REVIEWBOT_STAGE}, ${REVIEWBOT_PR}, ${REVIEWBOT_PORT} (a port of this run alone, e.g. PORT=${REVIEWBOT_PORT}; ${REVIEWBOT_PORT_1} … _9 for more), ${REVIEWBOT_SLOT}, ${REVIEWBOT_SHA} and ${REVIEWBOT_WORKSPACE} are expanded."),
        envRows.map(([k, v], i) => h("div", { class: "kv" },
          h("input", { value: k, class: "mono", "aria-label": "Name", onchange: (e) => { const entries = Object.entries(draft.env); entries[i][0] = e.target.value.trim(); draft.env = Object.fromEntries(entries.filter(([key]) => key)); render(); } }),
          h("input", { value: v, class: "mono", "aria-label": `Value of ${k}`, onchange: (e) => { draft.env[k] = e.target.value; refreshSavebar(); } }),
          h("button", { class: "small icon danger", "aria-label": `Remove ${k}`, onclick: () => { delete draft.env[k]; render(); } }, icon("x")))),
        h("button", { class: "small", onclick: () => { let n = 1; while (draft.env[`NAME_${n}`] !== undefined) n++; draft.env[`NAME_${n}`] = ""; render(); } }, "Add variable"));
    } else {
      body = jsonEditor();
    }
    container.replaceChildren(
      h("div", { class: "crumbs" }, h("a", { href: "#/repos" }, "Repositories"), ` / ${owner}`),
      h("header", { class: "page-head" },
        h("div", { class: "titles" }, h("h1", {}, repoName)),
        h("label", { class: "check" }, bind("enabled", switchInput({ checked: draft.enabled }), (i) => i.checked), "Enabled"),
        h("span", { id: "repo-webhooks" }, webhooksBadge()),
        menu("Repository actions", [{ text: "Remove from ReviewBot", danger: true, onclick: async () => {
          if (!(await askConfirm(`Remove ${draft.repo} from ReviewBot? Its history stays.`, "Remove repository"))) return;
          if (await act(() => api("DELETE", `/repos/${draft.repo}`), "Removed")) {
            await loadConfig();
            location.hash = "#/repos";
          }
        } }])),
      h("div", { class: "section-tabs", role: "tablist", "aria-label": "Repository sections" }, sections.map(([id, text, count]) =>
        h("button", { type: "button", role: "tab", "aria-selected": String(tab === id), class: tab === id ? "active" : "", onclick: () => { tab = id; render(); } }, text, count ? h("span", { class: "muted count" }, count) : null))),
      body);
    refreshSavebar();
  };

  /**
   * The repository's databases: picked from the types of Settings → Databases; ReviewBot makes fresh
   * ones for each run and drops them afterwards. Detect suggests them from the project's files.
   */
  const databasesPanel = () => {
    const list = draft.databases || (draft.databases = []);
    const uniqueDb = (base) => {
      let id = base;
      for (let n = 2; list.some((d) => d.id === id); n++) id = `${base}-${n}`;
      return id;
    };
    // A stage's choices follow its database: renamed with it, dropped with it.
    const renameDb = (db, id) => {
      if (!id || id === db.id) return;
      for (const st of draft.stages) if (st.databases && st.databases[db.id]) {
        st.databases = { ...st.databases, [id]: st.databases[db.id] };
        delete st.databases[db.id];
      }
      db.id = id;
    };
    const removeDb = (i) => {
      const [db] = list.splice(i, 1);
      for (const st of draft.stages) if (st.databases && st.databases[db.id]) {
        st.databases = { ...st.databases };
        delete st.databases[db.id];
      }
      render();
    };
    const row = (db, i) => {
      const addVar = (value) => {
        const name = value.trim().toUpperCase();
        if (!name || db.env.includes(name)) return;
        db.env = [...db.env, name];
        render();
      };
      const varInput = h("input", { class: "mono var-input", placeholder: "+ VARIABLE", "aria-label": `Add a variable to ${db.id}`, onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); addVar(e.target.value); } }, onchange: (e) => addVar(e.target.value) });
      return h("div", { class: "db-row" },
        h("div", { class: "fields" },
          h("label", {}, "Id", h("input", { value: db.id, class: "mono", onchange: (e) => { renameDb(db, e.target.value.trim()); render(); } })),
          h("label", {}, "Type", h("select", { onchange: (e) => { db.kind = e.target.value; refreshSavebar(); } }, DB_KINDS.map(([k, text]) => h("option", { value: k, selected: db.kind === k }, text)))),
          h("div", { class: "db-vars-field" },
            h("span", { class: "field-label" }, "Variables (get its address)"),
            h("div", { class: "db-vars" },
              db.env.map((v) => h("span", { class: "chip mono var-chip" }, v,
                h("button", { type: "button", class: "chip-x", "aria-label": `Remove ${v} from ${db.id}`, onclick: () => { db.env = db.env.filter((x) => x !== v); render(); } }, "×"))),
              varInput))),
        // createDatabases: its role may create databases (CREATEDB); not sent at all while off.
        h("div", { class: `db-create${db.createDatabases ? " on" : ""}` },
          h("label", { class: "check" },
            switchInput({ checked: !!db.createDatabases, onchange: (e) => {
              if (e.target.checked) db.createDatabases = true;
              else delete db.createDatabases;
              render();
            } }),
            "Tests may create databases"),
          db.createDatabases ? h("span", { class: "small db-create-hint" }, "Its role gets CREATEDB and nothing more. The databases it makes stay this run's: other runs can't reach them, and they are dropped with it.") : null),
        h("div", { class: "muted small" }, "Named ", h("span", { class: "mono" }, `rb_${dbSlug(draft.repo)}_pr<N>_${dbSlug(db.id)}`), " · ",
          h("button", { type: "button", class: "link danger", onclick: () => removeDb(i) }, "Remove")));
    };
    const add = () => {
      const id = uniqueDb(list.length ? "db" : "main");
      list.push({ id, kind: "postgresql", env: [list.length ? `${dbSlug(id).toUpperCase()}_DATABASE_URL` : "DATABASE_URL"] });
      render();
    };
    const detect = async () => {
      const data = await act(() => api("POST", `/repos/${draft.repo}/databases/detect`));
      if (!data) return;
      const chosen = await chooseDetected(data, list);
      if (!chosen.length) return;
      let added = 0;
      for (const d of chosen) {
        // A variable already set by a database (also one added just before) stays with it; a database left without any is skipped.
        const env = d.env.filter((v) => !list.some((x) => x.env.includes(v)));
        if (!env.length) continue;
        list.push({ id: uniqueDb(d.id), kind: d.kind, env });
        added++;
      }
      render();
      toast(added ? `${added} database${added > 1 ? "s" : ""} added. Save to keep ${added > 1 ? "them" : "it"}.` : "Nothing new: their variables are taken already.");
    };
    return h("section", { class: "panel stack", "aria-labelledby": "dbs-h" },
      h("div", { class: "panel-head" },
        h("h2", { id: "dbs-h" }, "Databases ", h("span", { class: "muted" }, String(list.length))),
        h("div", { class: "row" },
          h("button", { class: "small", title: "Look for them in the project's files on its base branch", onclick: detect }, "Detect"),
          h("button", { class: "small", onclick: add }, "+ Database"))),
      h("p", { class: "muted small" }, "Each run gets fresh, empty databases, dropped afterwards (also after a failure or a cancel); the stages find them in these variables. Migrations and seeds stay in your steps. A stage can take one of its own, or none, in its editor below."),
      list.length ? list.map(row) : h("div", { class: "empty" }, "None: the stages use the repository env as it is. Detect looks for them in the project."));
  };

  /** The whole repository as JSON; every valid edit becomes the draft, saved with the save bar. */
  const jsonEditor = () => {
    const { repo, ...rest } = draft;
    const error = h("div", { class: "error-text small", role: "alert" }, jsonError);
    const area = h("textarea", { rows: 30, spellcheck: "false", "aria-label": "Repository configuration as JSON", oninput: () => {
      jsonText = area.value;
      try {
        const parsed = JSON.parse(area.value);
        const problem = jsonShapeProblem(parsed);
        if (problem) throw new Error(problem);
        draft = { ...parsed, repo };
        jsonError = "";
      } catch (e) {
        jsonError = e.message;
      }
      error.textContent = jsonError;
      refreshSavebar();
    } }, jsonError ? jsonText : JSON.stringify(rest, null, 2));
    return h("section", { class: "panel stack" },
      h("p", { class: "muted small" }, "The same configuration as the other tabs. The server checks it as a whole when you save."),
      error, area);
  };

  /** The pairs of parallel stages: what warns, and what the acknowledged groups keep quiet. */
  const report = () => sharingReport(draft.stages, draft.databases || [], draft.acknowledgedSharing || []);

  /** Opens the group form: for a warning, the group that holds both stages (what is missing ticked), else a new one. */
  const markSafe = (pair) => {
    const groups = draft.acknowledgedSharing || [];
    // The group that holds both, else one that holds either (the new stage joins it), else a new group.
    const both = pair ? groups.findIndex((g) => pair.holding.includes(g)) : -1;
    const index = both >= 0 || !pair ? both : groups.findIndex((g) => g.stages.includes(pair.a) || g.stages.includes(pair.b));
    const base = index >= 0 ? groups[index] : { name: "", stages: pair ? [pair.a, pair.b] : [], worktree: false, databases: [], repoEnv: false, reason: "" };
    ackForm = { index, ...JSON.parse(JSON.stringify(base)), databases: [...(base.databases || [])] };
    if (pair) {
      for (const id of [pair.a, pair.b]) if (!ackForm.stages.includes(id)) ackForm.stages.push(id);
      if (pair.open.worktree) ackForm.worktree = true;
      if (pair.open.repoEnv) ackForm.repoEnv = true;
      for (const id of pair.open.databases) if (!ackForm.databases.includes(id)) ackForm.databases.push(id);
    }
    ackOpen = true;
    render();
    const el = document.getElementById("ack-form");
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      const first = el.querySelector("input");
      if (first) first.focus({ preventScroll: true });
    }
  };

  const warningRow = (pair) => {
    const partial = pair.holding.length > 0;
    const missing = [pair.open.worktree ? "the worktree" : null, ...pair.open.databases, pair.open.repoEnv ? "the database" : null].filter(Boolean).join(", ");
    return h("div", { class: "warn ack-warn" },
      h("span", { class: "grow" }, "⚠ ", pair.text, partial
        ? ". Add it to the group if it is safe too."
        : (draft.databases || []).length
          ? ". Give one of them workspace “own” and its own database (in its editor below), make the later one sync, or mark it as safe."
          : ". Give one of them workspace “own” and its own database (Databases below, or a DATABASE_URL with ${REVIEWBOT_STAGE}), make the later one sync, or mark it as safe."),
      h("button", { type: "button", class: "small", onclick: () => markSafe(pair) }, partial ? `Add ${missing}…` : "Mark as safe…"));
  };

  /** The group form, in place of the group it edits (or first, for a new one). */
  const ackFormPanel = () => {
    const f = ackForm;
    const dbs = draft.databases || [];
    const commands = draft.stages.filter((s) => s.kind === "command");
    const toggle = (list, id, on) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id));
    const groups = [...(draft.acknowledgedSharing || [])];
    const candidate = { name: f.name, stages: f.stages, worktree: f.worktree, databases: f.databases, repoEnv: f.repoEnv, reason: f.reason };
    if (f.index >= 0) groups[f.index] = candidate;
    else groups.push(candidate);
    const preview = sharingReport(draft.stages, dbs, groups);
    const covered = preview.quiet(candidate).length;
    const problem = f.stages.length < 2 ? "Tick at least two stages." : !f.worktree && !f.databases.length && !f.repoEnv ? "Tick what they may share." : "";
    const apply = () => {
      if (problem) return toast(problem, true);
      const list = draft.acknowledgedSharing || [];
      if (f.index >= 0) list[f.index] = candidate;
      else list.push(candidate);
      draft.acknowledgedSharing = list;
      ackForm = null;
      render();
    };
    return h("form", { id: "ack-form", class: "ack-form stack", onsubmit: (e) => { e.preventDefault(); apply(); } },
      h("strong", {}, f.index >= 0 ? `Edit ${f.name || "group"}` : "Mark as safe"),
      h("label", {}, "Name", h("input", { value: f.name, placeholder: "e.g. Static checks", maxlength: "80", oninput: (e) => { f.name = e.target.value; } })),
      h("fieldset", { class: "ack-fieldset" },
        h("legend", {}, "Stages that may run at the same time (command stages; at least two)"),
        h("div", { class: "row" }, commands.map((s) => h("label", { class: "check small" },
          h("input", { type: "checkbox", checked: f.stages.includes(s.id), onchange: (e) => { f.stages = toggle(f.stages, s.id, e.target.checked); render(); } }),
          h("span", { class: "mono" }, s.id))))),
      h("fieldset", { class: "ack-fieldset" },
        h("legend", {}, "What they may share"),
        h("div", { class: "row" },
          h("label", { class: "check small" }, h("input", { type: "checkbox", checked: f.worktree, onchange: (e) => { f.worktree = e.target.checked; render(); } }), "the worktree"),
          dbs.length
            ? dbs.map((d) => h("label", { class: "check small" }, h("input", { type: "checkbox", checked: f.databases.includes(d.id), onchange: (e) => { f.databases = toggle(f.databases, d.id, e.target.checked); render(); } }), `database ${d.id}`))
            : h("label", { class: "check small" }, h("input", { type: "checkbox", checked: f.repoEnv, onchange: (e) => { f.repoEnv = e.target.checked; render(); } }), "the database of the repository env")),
        h("div", { class: "muted small" }, "Only what is ticked is acknowledged. If two of these stages later share something else, that pair warns again.")),
      h("label", {}, "Why it is safe (shown with the group)", h("textarea", { rows: 3, maxlength: "1000", oninput: (e) => { f.reason = e.target.value; } }, f.reason)),
      h("div", { class: "callout info small" }, problem || `Covers ${covered} pair${covered === 1 ? "" : "s"} now. Still warning after applying: ${preview.risks.length || "none"}.`),
      h("div", { class: "row end" },
        h("button", { type: "button", onclick: () => { ackForm = null; render(); } }, "Cancel"),
        h("button", { type: "submit", class: "primary" }, "Apply")));
  };

  /** Acknowledged as safe: the groups, collapsed to one line until opened. */
  const acknowledgedPanel = (rep) => {
    const groups = draft.acknowledgedSharing || [];
    if (!groups.length && !ackForm) return null;
    const quietPairs = rep.pairs.filter((p) => !p.text && p.holding.length).length;
    const card = (g, i) => {
      if (ackForm && ackForm.index === i) return ackFormPanel();
      const pairs = rep.quiet(g).length;
      const shares = [g.worktree ? "worktree" : null, ...(g.databases || []), g.repoEnv ? "repository env database" : null].filter(Boolean);
      return h("div", { class: "ack-group stack" },
        h("div", { class: "row" },
          h("strong", {}, g.name || g.stages.join(", ")),
          h("span", { class: "muted small" }, `${pairs} pair${pairs === 1 ? "" : "s"}`),
          h("span", { class: "spacer" }),
          h("button", { type: "button", class: "small", onclick: () => { ackForm = { index: i, ...JSON.parse(JSON.stringify(g)), databases: [...(g.databases || [])] }; render(); } }, "Edit"),
          h("button", { type: "button", class: "small ghost danger", onclick: () => { groups.splice(i, 1); if (ackForm && ackForm.index > i) ackForm.index -= 1; render(); toast("Group removed. Save to keep it that way, Discard to bring it back."); } }, "Remove")),
        h("div", { class: "row small" },
          h("span", { class: "muted" }, "Stages"), g.stages.map((id) => chip(id)),
          h("span", { class: "muted" }, "may share"), shares.map((x) => chip(x, "shared"))),
        g.reason ? h("div", { class: "muted small pre-line" }, g.reason) : null);
    };
    return h("section", { class: "panel stack ack-panel", "aria-labelledby": "ack-h" },
      h("div", { class: "row" },
        h("button", { type: "button", class: "link", id: "ack-h", "aria-expanded": String(ackOpen), onclick: () => { ackOpen = !ackOpen; render(); } },
          `${ackOpen ? "▾" : "▸"} Acknowledged as safe`),
        h("span", { class: "muted small" }, `${groups.length} group${groups.length === 1 ? "" : "s"} · ${quietPairs} pair${quietPairs === 1 ? "" : "s"} · no warnings shown for them`),
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "small", onclick: () => markSafe(null) }, "+ Group")),
      ackOpen
        ? [ackForm && ackForm.index < 0 ? ackFormPanel() : null, groups.map(card),
           h("div", { class: "muted small" }, "A pair stays quiet only while everything it shares is in one of its groups. A new stage, or a database a pair newly shares, warns again.")]
        : null);
  };

  /** In a stage's editor: the stages it runs at the same time as, and whether what they share is acknowledged. */
  const parallelSummary = (s, rep) => {
    if (s.kind !== "command") return null;
    const mine = rep.pairs.filter((p) => p.a === s.id || p.b === s.id);
    if (!mine.length) return null;
    const other = (p) => (p.a === s.id ? p.b : p.a);
    const quiet = mine.filter((p) => !p.text);
    const loud = mine.filter((p) => p.text);
    return h("div", { class: "stage-dbs-block" },
      h("div", { class: "kicker" }, "Runs at the same time as"),
      quiet.length ? h("div", { class: "row small" }, h("span", { class: "ok-text" }, "✓ acknowledged"), quiet.map((p) => chip(other(p))),
        h("span", { class: "muted" }, `in ${[...new Set(quiet.flatMap((p) => p.holding.map((g) => g.name || g.stages.join(", "))))].join("; ")}`)) : null,
      loud.map((p) => h("div", { class: "row small" }, h("span", { class: "warn-text" }, "⚠ not acknowledged"), chip(other(p)),
        h("span", { class: "muted" }, `shares ${describeShared(p.open, (draft.databases || []).length > 0)}`),
        h("button", { type: "button", class: "small", onclick: () => markSafe(p) }, "Mark as safe…"))));
  };

  const pipeline = () => {
    const groups = flowGroups(draft.stages);
    // Each stage in the diagram opens its editor below.
    const dbs = draft.databases || [];
    const node = (s, alone) => {
      const own = dbs.filter((d) => dbMode(s, d.id) === "own").map((d) => d.id);
      return h("button", { type: "button", class: `node${alone ? " gate-node" : ""}`, "aria-label": `Open stage ${s.name || s.id} (group ${s.group}${alone ? ", alone" : ""})`, title: "Open this stage below", onclick: () => showStage(s) },
        h("div", { class: "head" }, h("strong", {}, s.name || s.id), alone ? chip(`group ${s.group} · alone`, "sync") : chip("parallel", "async")),
        h("div", { class: "status-id" }, `reviewbot/${s.id}`),
        s.stopIfOthersFail ? h("div", { class: "small" }, "⊘ stops if another fails") : null,
        own.length ? h("div", { class: "own-db" }, `own: ${own.join(", ")}`) : null);
    };
    // The run's databases: made before the first stage, dropped after the last.
    const runDbs = dbs.filter((d) => draft.stages.some((s) => s.enabled && dbMode(s, d.id) === "run")).map((d) => d.id);
    const dbNode = (text) => h("div", { class: "node db-node" }, h("div", { class: "kicker" }, "Databases"), h("div", { class: "small" }, text));
    const arrow = () => h("span", { class: "arrow", "aria-hidden": "true" }, icon("arrow"));
    const flow = [h("div", { class: "node" }, h("div", { class: "kicker" }, "Trigger"), h("div", { class: "small" }, "PR opened or pushed"))];
    if (runDbs.length) flow.push(arrow(), dbNode(`create ${runDbs.join(", ")}`));
    for (const g of groups) flow.push(arrow(), g.length === 1 ? node(g[0], true) : h("div", { class: "group" }, h("div", { class: "kicker" }, `Group ${g[0].group} · in parallel`), g.map((s) => node(s, false))));
    if (runDbs.length) flow.push(arrow(), dbNode("drop, also after a failure"));
    flow.push(arrow(), h("div", { class: "node merge" }, h("div", { class: "kicker" }, draft.merge ? "Merge" : "Report"), h("div", { class: "small" }, draft.merge ? "if every stage passed" : "statuses only")));
    const disabled = draft.stages.filter((s) => !s.enabled).length;
    const rep = report();
    return h("div", { class: "stack" },
      h("section", { class: "panel", "aria-labelledby": "flow-h" },
        h("div", { class: "panel-head" }, h("h2", { id: "flow-h" }, "How a pull request flows"),
          h("span", { class: "muted small" }, `After a failure: ${state.config.settings.onFailure === "cancel" ? "cancel running stages" : "let running stages finish"} (Settings)`)),
        snakeFlow(h("div", { class: "flow" }, flow)),
        h("p", { class: "muted small" },
          "Groups run one after another. The stages of a group run in parallel (", h("strong", { class: "ok-text" }, "parallel"),
          "), and the next group starts when every stage of this one succeeded. A group of one stage runs ", h("strong", { class: "accent-text" }, "alone"),
          ". After the first failure nothing new starts.",
          draft.stages.some((s) => s.enabled && s.stopIfOthersFail) ? " A stage marked ⊘ stops as soon as another stage fails, in every run." : "",
          runDbs.length ? " The databases are made before the first group and dropped after the last." : "",
          disabled ? ` ${disabled} disabled stage${disabled > 1 ? "s are" : " is"} not shown.` : "")),
      rep.risks.map(warningRow),
      acknowledgedPanel(rep),
      databasesPanel(),
      h("div", { class: "panel-head stages-head" },
        h("h2", {}, "Stages ", h("span", { class: "muted" }, draft.stages.length ? `${draft.stages.length} in ${lastGroup()} group${lastGroup() === 1 ? "" : "s"}` : "0")),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => addStage(newCommandStage(uniqueId("checks"))) }, "+ Command stage"),
          addReviewMenu(),
          h("button", { class: "small", title: "An empty group after the last one: drag stages into it, or pick it in a stage's Group field", onclick: () => { emptyGroups++; render(); } }, "+ Group"))),
      stageGroups());
  };

  /** A new stage: in a group of its own after the last one (or in the first empty group). */
  const addStage = (s) => {
    s.group = lastGroup() + 1;
    if (emptyGroups) emptyGroups--;
    draft.stages.push(s);
    open.add(s);
    render();
  };

  /** The stages in their groups, one frame each, with "then" between them. */
  const stageGroups = () => {
    const total = lastGroup() + emptyGroups;
    if (!total) return h("div", { class: "panel empty" }, "No stages: nothing will merge.");
    const frames = [];
    for (let g = 1; g <= total; g++) {
      const members = draft.stages.map((s, i) => [s, i]).filter(([s]) => s.group === g);
      if (g > 1) frames.push(h("div", { class: "group-then" }, h("span", { "aria-hidden": "true" }, "↓"), `then, when all of group ${g - 1} passed`));
      const frame = h("section", { class: `stage-group${members.length ? "" : " empty"}`, "aria-label": `Group ${g}` },
        h("div", { class: "stage-group-head" },
          h("strong", {}, `Group ${g}`),
          h("span", { class: "muted" }, !members.length ? "empty: drag a stage here, or pick it in a stage's Group field (an empty group is not saved)" : members.length === 1 ? "runs alone" : `${members.length} stages in parallel`)),
        members.map(([s, i]) => stageEditor(s, i)));
      // A stage dropped on the frame (not on another stage) joins the group at its end.
      frame.addEventListener("dragover", (e) => {
        if (dragFrom < 0) return;
        e.preventDefault();
        frame.classList.add("drop-target");
      });
      frame.addEventListener("dragleave", (e) => {
        if (!frame.contains(e.relatedTarget)) frame.classList.remove("drop-target");
      });
      frame.addEventListener("drop", (e) => {
        e.preventDefault();
        const from = dragFrom;
        dragFrom = -1;
        if (from >= 0 && draft.stages[from]) setGroup(draft.stages[from], String(g));
      });
      frames.push(frame);
    }
    return frames;
  };

  const uniqueId = (base) => {
    let id = base;
    for (let n = 2; draft.stages.some((s) => s.id === id); n++) id = `${base}-${n}`;
    return id;
  };

  /** Expands a stage's editor, scrolls to it and marks it for a moment. */
  const showStage = (stage) => {
    // Only the chosen stage stays expanded, so it is not lost among the others.
    open.clear();
    open.add(stage);
    render();
    const editor = container.querySelectorAll(".stage-editor")[draft.stages.indexOf(stage)];
    if (!editor) return;
    editor.scrollIntoView({ behavior: "smooth", block: "start" });
    editor.classList.add("flash");
    setTimeout(() => editor.classList.remove("flash"), 1600);
  };

  /** "+ AI review": one entry per provider that is set up; the new stage uses the one picked. */
  const addReviewMenu = () => {
    const ai = state.ai;
    const ready = ai ? ai.providers.filter(providerReady) : [];
    const items = !ai
      ? [{ text: "Loading providers…", disabled: true, onclick: () => undefined }]
      : ready.length
        ? ready.map((p) => ({
            text: p.name,
            hint: `${p.model}${(ai.order || []).includes(p.id) ? ` · ${ordinal((ai.order || []).indexOf(p.id) + 1)} in order` : ""}`,
            onclick: () => {
              addStage({ ...newReviewStage(uniqueId(`${p.id.slice(0, 30)}-review`)), provider: p.id, name: `${p.name} review` });
            },
          }))
        : [{ text: "No AI provider is set up: open Settings", onclick: () => { location.hash = "#/settings"; } }];
    return menu("Add an AI review stage", items, { summary: "+ AI review", className: "add-menu" });
  };

  /** What a collapsed stage does, in chips. */
  const summary = (s) => {
    if (s.kind === "command") {
      const own = (draft.databases || []).filter((d) => dbMode(s, d.id) === "own").map((d) => d.id);
      return [chip(s.workspace === "own" ? "own checkout" : "shared worktree"), own.length ? chip(`own ${own.join(", ")}`) : null, chip(`${s.steps.length} step${s.steps.length === 1 ? "" : "s"}`), s.split ? chip(`up to ${s.split.maxShards} shards`) : null];
    }
    const extras = s.lockfileCheck ? "lockfile check" : "";
    const chain = stageProvidersOf(s);
    const lines = ` · ${s.batchLines} lines/batch`;
    const who = chain.length > 1 ? orderChip(chain, lines) : chip(`${chain[0] ? chain[0].name : "?"} · ${s.model || (chain[0] ? chain[0].model : "")}${lines}`);
    return [who, h("span", { class: "muted small" }, extras)];
  };

  /** What each split stage learned so far (GET …/stages/<id>/learned), loaded once per stage id. */
  const learnedOf = new Map();
  /** A stage's split as it was before it was switched off, so switching it on again brings it back. */
  const splitOff = new WeakMap();

  /**
   * "Split the tests into shards" of a command stage: the list command, the report path and the
   * most shards; ReviewBot plans the rest. Below, what it learned so far for this stage.
   */
  const splitBlock = (s) => {
    const sp = s.split;
    const toggle = switchInput({ checked: !!sp, "aria-label": "Split the tests into shards", onchange: (e) => {
      if (e.target.checked) s.split = splitOff.get(s) || { maxShards: 4, list: "", report: "test-results/junit-{shard}.xml" };
      else {
        splitOff.set(s, s.split);
        delete s.split;
      }
      render();
    } });
    const headRow = h("label", { class: "check split-head" }, toggle, h("strong", {}, "Split the tests into shards"));
    if (!sp) {
      return h("div", { class: "stage-dbs-block split-block" }, headRow,
        h("span", { class: "muted small" }, "ReviewBot then runs the tests in several shards at once, here and on helpers, and sizes each so they all finish together."));
    }
    const setSplit = (key, parse) => (e) => {
      s.split = { ...s.split, [key]: parse ? parse(e.target) : e.target.value };
      refreshSavebar();
    };
    const learned = h("div", { class: "split-learned" }, h("span", { class: "muted small" }, "Loading what it learned…"));
    const fill = (data) => {
      if (!data || !learned.isConnected) return;
      if (!data.files && !data.places.length) {
        learned.replaceChildren(h("span", { class: "muted small" }, "Nothing learned yet: the first run splits by file count, and every shard's report teaches it the times."));
        return;
      }
      // replaceChildren, unlike h(), would show a null as the text "null".
      learned.replaceChildren(...[
        h("strong", {}, "Learned so far"),
        data.places.some((p) => p.points && p.points.length) ? slowdownChart(data.places) : null,
        data.places.length
          ? gridTable("learned-table cores", ["Place", "Cores", "One shard wants", "α", "Setup", "Sending", "Speed"], data.places.map((p) => [
              p.helperId ? h("span", { class: "helper-text" }, p.where) : "here",
              p.cores ? coresText(p.cores) : h("span", { class: "muted" }, "—"),
              p.wants ? `${coresText(p.wants)} cores` : h("span", { class: "muted" }, "not yet"),
              p.alpha !== null && p.alpha !== undefined
                ? h("span", { title: `Fitted to ${p.points.length} shards` }, String(p.alpha))
                : h("span", { class: "muted", title: "Fewer than 5 shards that wanted more than the cores there: planned with here's α, else 1" }, String(p.plannedAlpha ?? 1)),
              msText(p.setupMs),
              p.helperId ? (p.sendMs === null ? h("span", { class: "muted" }, "not yet") : `about ${msText(p.sendMs)}`) : h("span", { class: "muted" }, "—"),
              p.factor === null ? (p.helperId ? h("span", { class: "muted" }, "not yet") : "1.00") : p.factor.toFixed(2),
            ]))
          : null,
        h("span", { class: "muted small" }, data.files
          ? `${data.files} test file${data.files === 1 ? "" : "s"} with a time${data.medianMs !== null ? ` (a new one counts at the median, ${msText(data.medianMs)})` : ""}. All of them take ${msText(data.totalMs)} on one shard here.`
          : "No file has a time yet."),
      ].filter(Boolean));
    };
    const saved = stageConfig(draft.repo, s.id);
    if (!saved || !saved.split) learned.replaceChildren(h("span", { class: "muted small" }, "Learned after the first run of the saved stage."));
    else if (learnedOf.has(s.id)) queueMicrotask(() => fill(learnedOf.get(s.id)));
    else {
      api("GET", `/repos/${draft.repo}/stages/${encodeURIComponent(s.id)}/learned`)
        .then((data) => {
          learnedOf.set(s.id, data);
          fill(data);
        })
        .catch(() => learned.replaceChildren(h("span", { class: "muted small" }, "What it learned could not be loaded.")));
    }
    return h("div", { class: "stage-dbs-block split-block on" },
      headRow,
      h("span", { class: "muted small" }, "When the stage starts, ReviewBot decides how many shards to make, where each runs and which test files it gets, so that they all finish together. It counts each machine's speed for this stage, the setup every shard does (the steps before the tests) and sending the files to a helper, and learns the time of each test file from the reports."),
      h("div", { class: "split-fields" },
        h("label", {}, "At most", h("span", { class: "row-inline" },
          h("input", { type: "number", min: "2", max: "8", value: sp.maxShards, class: "mono narrow", onchange: setSplit("maxShards", (t) => Number(t.value)) }),
          h("span", { class: "muted small" }, "shards (fewer when a shard's setup costs more than it saves)"))),
        h("label", {}, "List the test files",
          h("input", { value: sp.list, class: "mono", placeholder: "npx vitest list --filesOnly", spellcheck: "false", onchange: setSplit("list", (t) => t.value.trim()) }),
          h("span", { class: "muted small" }, "A command that prints one test file per line. It runs once, here, before the shards.")),
        h("label", {}, "Test report",
          h("input", { value: sp.report, class: "mono", placeholder: "test-results/junit-{shard}.xml", spellcheck: "false", onchange: setSplit("report", (t) => t.value.trim()) }),
          h("span", { class: "muted small" }, "JUnit XML the tests write, with {shard} for the shard's number. It tells how long each file took and proves that each file ran: a shard whose files are missing from it fails."))),
      h("div", { class: "split-env" },
        h("span", { class: "muted small" }, "In the steps, each shard gets:"),
        h("dl", {},
          h("dt", { class: "mono" }, "$REVIEWBOT_SHARD_FILES"), h("dd", { class: "muted small" }, "a file with its test files, one per line"),
          h("dt", { class: "mono" }, "$REVIEWBOT_SHARD_REPORT"), h("dd", { class: "muted small" }, "where its tests write the report"),
          h("dt", { class: "mono" }, "$REVIEWBOT_SHARD"), h("dd", { class: "muted small" }, "which shard it is, e.g. 2/3"),
          h("dt", { class: "mono" }, "$REVIEWBOT_SHARD_PORT"), h("dd", { class: "muted small" }, "a port of its own, for a server its tests start"),
          h("dt", { class: "mono" }, "$REVIEWBOT_SHARD_CPUS"), h("dd", { class: "muted small" }, "its share of the cores where it runs; give it to the test runner, e.g. --workers=$REVIEWBOT_SHARD_CPUS")),
        h("span", { class: "muted small" }, "The steps before the first one that reads $REVIEWBOT_SHARD_FILES count as setup. The shards here run the steps side by side in the shared workspace: install and build in an earlier stage, and keep a shard's setup safe to run at the same time (its own database, its own port).")),
      learned);
  };

  const stageEditor = (s, index) => {
    const isOpen = open.has(s);
    const set = (key, parse) => (e) => {
      s[key] = parse ? parse(e.target) : e.target.value;
      render();
    };
    const editor = h("div", { class: `stage-editor${isOpen ? " open" : ""}${s.enabled ? "" : " off"}` });
    // Drag the handle to reorder; the arrows do the same from the keyboard.
    editor.addEventListener("dragover", (e) => {
      if (dragFrom < 0) return;
      e.preventDefault();
      editor.classList.add("drop-target");
    });
    editor.addEventListener("dragleave", () => editor.classList.remove("drop-target"));
    editor.addEventListener("drop", (e) => {
      e.preventDefault();
      // Onto this stage, not the end of its group's frame.
      e.stopPropagation();
      const from = dragFrom;
      dragFrom = -1;
      moveStage(from, index);
    });
    const handle = h("span", { class: "handle", draggable: "true", title: "Drag to reorder", "aria-hidden": "true" }, icon("grip"));
    handle.addEventListener("dragstart", (e) => {
      dragFrom = index;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", s.id);
      e.dataTransfer.setDragImage(editor, 20, 20);
      editor.classList.add("dragging");
    });
    handle.addEventListener("dragend", () => {
      dragFrom = -1;
      editor.classList.remove("dragging");
      for (const el of document.querySelectorAll(".drop-target")) el.classList.remove("drop-target");
    });
    const head = h("div", { class: "bar-head" },
      handle,
      h("span", { class: "mono muted" }, String(index + 1)),
      h("strong", {}, s.name || s.id),
      chip(s.kind),
      draft.stages.filter((x) => x.group === s.group).length > 1 ? chip("parallel", "async") : chip("alone", "sync"),
      s.stopIfOthersFail ? stopChip(false) : null,
      isOpen ? null : summary(s),
      h("span", { class: "spacer" }),
      h("span", { class: "head-controls" },
        h("label", { class: "check" }, switchInput({ checked: s.enabled, onchange: set("enabled", (t) => t.checked) }), "Enabled"),
        menu(`Actions for ${s.id}`, [
          { text: "Move up", disabled: index === 0, onclick: () => moveStage(index, index - 1) },
          { text: "Move down", disabled: index === draft.stages.length - 1, onclick: () => moveStage(index, index + 1) },
          // Only the draft changes: Discard brings the stage back, Save makes it final.
          { text: "Delete stage", danger: true, onclick: () => { draft.stages.splice(index, 1); open.delete(s); render(); toast(`Stage ${s.id} removed. Save to keep it that way, Discard to bring it back.`); } },
        ]),
        h("button", { class: "small icon ghost", "aria-expanded": String(isOpen), "aria-label": `${isOpen ? "Collapse" : "Expand"} ${s.id}`, onclick: () => { if (isOpen) open.delete(s); else open.add(s); render(); } }, icon(isOpen ? "collapse" : "expand"))));
    if (!isOpen) {
      editor.append(head);
      return editor;
    }
    const common = h("div", { class: "fields" },
      h("label", {}, "Id (status reviewbot/<id>)", h("input", { value: s.id, class: "mono", onchange: (e) => {
        // The acknowledged groups follow a renamed stage.
        const next = e.target.value.trim();
        for (const g of draft.acknowledgedSharing || []) g.stages = g.stages.map((id) => (id === s.id ? next : id));
        s.id = next;
        render();
      } })),
      h("label", {}, "Name", h("input", { value: s.name || "", onchange: set("name", (t) => t.value.trim() || undefined) })),
      (() => {
        const options = Array.from({ length: lastGroup() + emptyGroups }, (_, k) => [String(k + 1), String(k + 1), `Group ${k + 1}`]);
        options.push(["new", "New group…", "A group of its own after the last one"]);
        const field = segmented("Group", String(s.group), (e) => setGroup(s, e.target.value), options);
        const mates = draft.stages.filter((x) => x !== s && x.group === s.group).map((x) => x.name || x.id);
        field.append(h("span", { class: "muted small" }, mates.length
          ? `Runs together with ${mates.join(", ")}. The next group starts when all of them passed.`
          : "Runs alone: it waits for the groups before it, and the groups after it wait for it."));
        field.classList.add("field-wide");
        return field;
      })(),
      s.kind === "command"
        ? segmented("Workspace", s.workspace, set("workspace"), [
            ["shared", "shared", "The job's test-merge worktree, shared with other stages"],
            ["own", "own checkout", "A separate checkout of the same commit"],
          ])
        : null,
      s.kind === "command"
        ? (() => {
            // Three choices: two columns of the form, so they stay on one line.
            const field = segmented("Runs on", s.runOn || "auto", set("runOn"), [
              ["auto", "auto", "On a helper when it finishes there sooner, if it is in the last group and usually takes 2 min or more"],
              ["anywhere", "here or a helper", "On a helper whenever it finishes there sooner"],
              ["here", "only here", "Never on a helper"],
            ]);
            field.classList.add("field-wide");
            return field;
          })()
        : null,
      (() => {
        const field = segmented("If another stage fails", s.stopIfOthersFail ? "stop" : "keep", set("stopIfOthersFail", (t) => t.value === "stop" || undefined), [
          ["keep", "keep running", "Finishes and reports its own result (Settings → After a stage fails may still cancel it)"],
          ["stop", "stop this stage", "Stops at once when any other stage fails, in every run"],
        ]);
        field.append(h("span", { class: "muted small" }, s.stopIfOthersFail
          ? "Stops at once when any other stage fails, also with incremental retries. Its result is then unknown: the next run checks it again. Good for quick checks that rarely fail."
          : "Finishes after another stage failed, unless Settings → After a stage fails cancels running stages."));
        field.classList.add("field-wide");
        return field;
      })(),
      null);
    // Which databases the stage gets: the run's (default), one of its own, or none.
    const dbs = draft.databases || [];
    const DB_HINTS = { run: "shared with the other stages of the run", own: "made right before this stage, dropped right after it", none: "this stage does not get it" };
    const databasesBlock = s.kind === "command" && dbs.length
      ? h("div", { class: "stage-dbs-block" },
          h("div", { class: "kicker" }, "Databases"),
          h("div", { class: "stage-dbs" }, dbs.map((db) => {
            const mode = dbMode(s, db.id);
            return h("div", { class: "stage-db" },
              h("span", { class: "mono" }, db.id),
              h("span", { class: "muted small" }, dbKindLabel(db.kind)),
              segmented(`Database ${db.id} for ${s.id}`, mode, (e) => {
                const next = { ...(s.databases || {}) };
                // "run" is the default: left out, so a stage that says nothing stays as it was.
                if (e.target.value === "run") delete next[db.id];
                else next[db.id] = e.target.value;
                s.databases = next;
                render();
              }, [["run", "run's", DB_HINTS.run], ["own", "own", DB_HINTS.own], ["none", "none", DB_HINTS.none]]),
              h("span", { class: "muted small" }, DB_HINTS[mode]));
          })))
      : null;
    let body;
    if (s.kind === "command") {
      const showAll = allSteps.has(s) || s.steps.length <= VISIBLE_STEPS + 1;
      const shown = showAll ? s.steps : s.steps.slice(0, VISIBLE_STEPS);
      body = h("div", {},
        h("div", { class: "kicker" }, "Steps"),
        h("div", { class: "step head-row", "aria-hidden": "true" }, h("span", {}), h("span", {}, "Name"), h("span", {}, "Command"), h("span", {}, "Timeout, min"), h("span", {})),
        shown.map((step, si) => h("div", { class: "step" },
          h("span", { class: "n" }, String(si + 1)),
          h("input", { value: step.name, placeholder: "Step name", "aria-label": `Step ${si + 1} name`, onchange: (e) => { step.name = e.target.value; refreshSavebar(); } }),
          h("textarea", { rows: Math.min(8, step.run.split("\n").length), placeholder: "sh command", spellcheck: "false", "aria-label": `Step ${si + 1} command`, onchange: (e) => { step.run = e.target.value; refreshSavebar(); } }, step.run),
          h("input", { type: "number", min: "1", value: step.timeoutMinutes, class: "mono", "aria-label": `Step ${si + 1} timeout in minutes`, onchange: (e) => { step.timeoutMinutes = Number(e.target.value); refreshSavebar(); } }),
          menu(`Step ${si + 1} actions`, [
            { text: "Move up", disabled: si === 0, onclick: () => { s.steps.splice(si - 1, 0, s.steps.splice(si, 1)[0]); render(); } },
            { text: "Move down", disabled: si === s.steps.length - 1, onclick: () => { s.steps.splice(si + 1, 0, s.steps.splice(si, 1)[0]); render(); } },
            { text: "Delete step", danger: true, disabled: s.steps.length === 1, onclick: () => { s.steps.splice(si, 1); render(); } },
          ]))),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => { s.steps.push({ name: "New step", run: "", timeoutMinutes: 30, env: {} }); allSteps.add(s); render(); } }, "+ Step"),
          showAll ? null : h("span", { class: "muted small" }, `${s.steps.length - VISIBLE_STEPS} more steps hidden · `,
            h("button", { class: "link", type: "button", onclick: () => { allSteps.add(s); render(); } }, `show all ${s.steps.length}`))));
    } else {
      body = h("div", { class: "stack" },
        h("div", { class: "fields" },
          h("label", {}, "AI provider", h("select", { onchange: set("provider") },
            h("option", { value: "", selected: !s.provider }, `Review order: ${reviewOrderText()}`),
            state.config.settings.aiProviders.map((p) => h("option", { value: p.id, selected: s.provider === p.id }, `${p.name} only`)))),
          // A stage's own model applies when it reviews with one provider (named, or an order of one): with several each uses its own.
          stageProvidersOf(s).length <= 1
            ? h("label", {}, "Model for this stage (empty: the provider's)", h("input", { value: s.model, placeholder: (stageProviderOf(s) || {}).model || "", onchange: set("model", (t) => t.value.trim()) }))
            : h("label", {}, "Model for this stage", h("input", { value: "", disabled: true, placeholder: "each provider uses its own model" })),
          h("label", {}, "Diff lines per batch", h("input", { type: "number", value: s.batchLines, onchange: set("batchLines", (t) => Number(t.value)) })),
          h("label", {}, "Timeout per model run (min)", h("input", { type: "number", value: s.timeoutMinutes, onchange: set("timeoutMinutes", (t) => Number(t.value)) })),
          h("label", { class: "check" }, switchInput({ checked: s.lockfileCheck, onchange: set("lockfileCheck", (t) => t.checked) }), "Lockfile registry check")),
        h("p", { class: s.provider ? "small warn-text" : "muted small" }, s.provider
          ? `No fallback: if ${(stageProviderOf(s) || { name: "this provider" }).name} cannot review a batch, this stage reports an error and nothing merges.`
          : stageProvidersOf(s).length > 1
            ? "The stage follows the review order in Settings → AI review: a batch one provider cannot review goes to the next one. To set a model for this stage, pick a single provider."
            : "The stage follows the review order in Settings → AI review; with more than one provider there, a batch one cannot review goes to the next one."),
        h("label", {}, "Files not read line by line (one regular expression per line)",
          h("textarea", { rows: 3, onchange: set("skip", (t) => t.value.split("\n").map((l) => l.trim()).filter(Boolean)) }, s.skip.join("\n"))),
        h("label", {}, "Project instructions for the reviewer (coverage rules and the answer format are added by ReviewBot)",
          h("textarea", { rows: 10, onchange: set("instructions") }, s.instructions)));
    }
    editor.append(head, h("div", { class: "body" }, common, databasesBlock, s.kind === "command" ? splitBlock(s) : null, parallelSummary(s, report()), body));
    return editor;
  };

  render();
}

// ---------- settings ----------

/** Where the Claude Code and Codex plugins are published: the GitHub repository that is their marketplace. */
const PLUGIN_MARKETPLACE = "Hakuhonoo/reviewbot";

/** Placeholder address of a kind: its preset, or an example for one that needs its own. */
const addressHint = (kind) => (kind.address && kind.address.preset) || (kind.address === "required" ? "http://host.docker.internal:11434/v1" : "");

/**
 * Settings > AI review: the providers review stages can use, the default one, and their API keys.
 * The kinds come from the server (one per folder of src/ai/providers/). Keys are write-only: the
 * server only says whether one is set and its last four characters.
 */
/** Badge text and class of a database server's state. */
const DB_STATES = {
  "not-downloaded": ["not downloaded", "idle"],
  stopped: ["stopped", "idle"],
  downloading: ["downloading", "running"],
  starting: ["starting", "running"],
  running: ["running", "running"],
  stopping: ["stopping", "idle"],
  error: ["error", "error"],
  external: ["your own server", "ok"],
  unavailable: ["no updater", "warn"],
};

/** Settings → Databases: the types a repository can ask for, and the state of their servers. */
function databasesSection() {
  const section = h("section", { class: "panel", id: "s-databases", "aria-labelledby": "db-h" });
  const MEMORY = [512, 1024, 2048, 4096, 8192];
  // The fields of the last drawing, by server kind: a value changed there and not saved is drawn again.
  let fields = new Map();
  let nextFields = new Map();
  const card = (sv) => {
    const [stateText, stateCls] = DB_STATES[sv.state] || [sv.state, "idle"];
    const idle = h("input", { type: "number", min: "0", max: "1440", value: sv.idleMinutes, "aria-label": `Stop ${sv.label} after idle (minutes)` });
    const memory = h("select", { "aria-label": `Memory limit of ${sv.label}` },
      [...new Set([...MEMORY, sv.memoryMb])].sort((a, b) => a - b).map((m) => h("option", { value: m, selected: m === sv.memoryMb }, m >= 1024 ? `${m / 1024} GB` : `${m} MB`)));
    const before = fields.get(sv.kind);
    if (before) {
      if (before.idle.value !== before.shown.idle) idle.value = before.idle.value;
      if (before.memory.value !== before.shown.memory && [...memory.options].some((o) => o.value === before.memory.value)) memory.value = before.memory.value;
    }
    nextFields.set(sv.kind, { idle, memory, shown: { idle: String(sv.idleMinutes), memory: String(sv.memoryMb) } });
    const save = async (e) => {
      e.preventDefault();
      if (await act(() => api("PUT", "/settings", { databases: { [sv.kind]: { idleMinutes: Number(idle.value), memoryMb: Number(memory.value) } } }), "Saved")) await loadConfig();
    };
    const kv = (k, v) => [h("span", { class: "muted small" }, k), h("span", { class: "small" }, v)];
    const used = sv.usedBy.length ? sv.usedBy.map((u) => `${u.repo.split("/").pop()} (${u.databases.join(", ")})`).join(" · ") : "no repository yet";
    return h("div", { class: "provider" },
      h("div", { class: "provider-head" },
        h("strong", {}, sv.label), chip(sv.version), badge(stateText, stateCls), h("span", { class: "spacer" }),
        sv.state === "running" && !sv.databases.length
          ? h("button", { class: "small", type: "button", onclick: () => act(() => api("POST", `/databases/${sv.kind}/stop`), `${sv.label} stops`) }, "Stop now")
          : null),
      h("div", { class: "kv-grid" },
        kv("Used by", used),
        kv("Databases now", sv.databases.length ? h("span", { class: "mono" }, sv.databases.join(", ")) : "none"),
        sv.state === "external" ? kv("Server", "REVIEWBOT_POSTGRESQL_URL: ReviewBot uses your server and starts or stops nothing") : kv("Image", sv.imageSize ? `downloaded · ${Math.round(sv.imageSize / 1e6)} MB` : "downloaded on first use"),
        sv.step ? kv("Now", sv.step) : null,
        sv.error ? kv("Last error", sv.error) : null,
        sv.state === "unavailable" ? kv("Note", "The updater starts the server and does not report (see Updates).") : null),
      sv.state === "external" ? null : h("form", { class: "fields", onsubmit: save },
        h("label", {}, "Stop after idle (minutes; 0 keeps it running)", idle),
        h("label", {}, "Memory limit (its databases live in memory)", memory),
        h("div", { class: "row" }, h("button", { type: "submit" }, "Save"))));
  };
  const render = (servers) => {
    nextFields = new Map();
    draw(servers);
    fields = nextFields;
  };
  const draw = (servers) => section.replaceChildren(
    h("h2", { id: "db-h" }, "Databases"),
    h("p", { class: "muted small" }, "Database types a repository can ask for (Repository → Pipeline → Databases). ReviewBot makes a fresh database for each run, or each stage that wants its own, and drops it afterwards, so pull requests checked at the same time never share one. A server starts when a run first needs it, is downloaded on first use, and keeps its data in memory only."),
    servers.length ? h("div", { class: "providers" }, servers.map(card)) : h("div", { class: "empty" }, "Databases are not available in this ReviewBot."),
    h("p", { class: "muted small" }, "At start ReviewBot drops databases left behind by runs it did not finish (names starting with ", h("span", { class: "mono" }, "rb_"), ")."));
  // While something in the section has the focus (a field being typed in, its Save button being
  // clicked) the newest state waits; it is drawn once the focus leaves the section.
  let waiting = null;
  const update = (servers) => {
    if (!section.isConnected) return;
    if (section.contains(document.activeElement)) waiting = servers;
    else render(servers);
  };
  section.addEventListener("focusout", (e) => {
    if (!waiting || section.contains(e.relatedTarget)) return;
    const servers = waiting;
    waiting = null;
    if (section.isConnected) render(servers);
  });
  live.databases = update;
  act(() => api("GET", "/databases")).then((servers) => { if (servers) update(servers); });
  return section;
}

function aiSection() {
  const section = h("section", { class: "panel", id: "s-review", "aria-labelledby": "ai-h" });
  const load = async (keep) => {
    const data = await act(() => api("GET", "/ai"));
    if (!data) return;
    render(data, keep);
  };
  /**
   * What is typed in the section and not saved: a redraw (after any action here, or a change made
   * elsewhere) puts it back into the new fields. `forget` drops what the action just saved.
   */
  let typed = () => ({ fields: {}, keys: {}, add: null });
  const after = async (promise, message, forget = {}) => {
    if (await act(() => promise, message)) {
      await loadConfig();
      const keep = typed();
      if (forget.key) delete keep.keys[forget.key];
      if (forget.add) keep.add = null;
      await load(keep);
    }
  };
  const render = (data, keep = typed()) => {
    const cards = [];
    const used = (id) => state.config.repos.flatMap((r) => r.stages.filter((st) => isReviewKind(st.kind) && st.provider === id).map((st) => `${r.repo.split("/").pop()} · ${st.name || st.id}`));
    const kinds = new Map(data.kinds.map((k) => [k.kind, k]));
    const card = (p) => {
      // A configured provider whose folder was removed: shown, but it cannot review.
      const kind = kinds.get(p.kind) || { label: p.kind, defaultModel: "", address: "none", needsKey: false, keyHint: "", maxOutputTokens: false, reasoning: [] };
      const place = (data.order || []).indexOf(p.id);
      const draft = { ...p };
      delete draft.key;
      const name = h("input", { value: p.name, "aria-label": "Name" });
      const model = h("input", { value: p.model, placeholder: kind.defaultModel, class: "mono", "aria-label": "Model" });
      const url = h("input", { value: p.baseUrl, placeholder: addressHint(kind), class: "mono", "aria-label": "Address" });
      const tokens = h("input", { type: "number", min: "256", value: p.maxOutputTokens, "aria-label": "Max answer tokens" });
      const levels = kind.reasoning || [];
      const reasoning = h("select", { "aria-label": "Reasoning" },
        h("option", { value: "" }, "Model default"),
        [...levels, ...(p.reasoning && !levels.includes(p.reasoning) ? [p.reasoning] : [])].map((l) => h("option", { value: l }, l)));
      reasoning.value = p.reasoning || "";
      const keyInput = h("input", { type: "password", autocomplete: "new-password", placeholder: p.key.set ? `set · …${p.key.hint}` : "not set", "aria-label": `API key for ${p.name}` });
      // Back what was typed here before the redraw: changed fields, and a key not saved yet.
      const inputs = { name, model, url, tokens, reasoning };
      const shown = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value]));
      for (const [k, value] of Object.entries((keep.fields[p.id] || {}))) if (k in inputs) inputs[k].value = value;
      keyInput.value = keep.keys[p.id] || "";
      cards.push({ id: p.id, inputs, shown, keyInput });
      const users = used(p.id);
      return h("div", { class: "provider" },
        h("div", { class: "provider-head" },
          h("strong", {}, p.name),
          chip(kind.label),
          p.installed === false ? h("span", { class: "badge warn", title: `No folder src/ai/providers/${p.kind}: review stages that use it fail` }, "not installed") : null,
          badge(place >= 0 ? `${ordinal(place + 1)} in order` : "not in order", "idle"),
          h("span", { class: "spacer" }),
          p.memory ? h("span", { class: "muted small", title: p.memory.learned ? `The 90th percentile of the last ${p.memory.measured} measured batches of ${p.model}, plus 10%` : `The provider's estimate until ${p.model} has 5 measured batches` },
            `~${num(p.memory.mb)} MB per batch${p.memory.learned ? ` · ${p.memory.measured} measured` : p.memory.measured ? ` · ${p.memory.measured}/5 measured` : " · estimate"}`) : null,
          users.length ? h("span", { class: "muted small", title: users.join(", ") }, `used by ${users.length} stage${users.length > 1 ? "s" : ""}`) : null,
          menu(`Actions for ${p.name}`, [{ text: "Delete provider", danger: true, disabled: place >= 0 || users.length > 0, onclick: () => {
            askConfirm(`Delete ${p.name} and its stored key?`, "Delete provider").then((yes) => yes && after(api("DELETE", `/ai/providers/${p.id}`), "Deleted"));
          } }])),
        h("form", { class: "fields", onsubmit: (e) => {
          e.preventDefault();
          after(api("POST", "/ai/providers", { ...draft, name: name.value.trim(), model: model.value.trim(), baseUrl: url.value.trim(), maxOutputTokens: Number(tokens.value), reasoning: reasoning.value }),
            (r) => (r.keysRemoved && r.keysRemoved.length ? "Saved. The kind or address changed, so its stored key was removed: enter it again." : "Provider saved"));
        } },
          h("label", {}, "Name", name),
          h("label", {}, "Model", model),
          kind.address === "none" ? null : h("label", {}, kind.address === "required" ? "Address (required)" : "Address (empty: the default)", url),
          kind.maxOutputTokens ? h("label", {}, "Max answer tokens", tokens) : null,
          levels.length || p.reasoning ? h("label", { title: "How hard the model thinks. Higher levels are slower, cost more and use more of the answer tokens." }, "Reasoning", reasoning) : null,
          h("div", { class: "row" }, h("button", { type: "submit" }, "Save"))),
        h("form", { class: "key-row", onsubmit: (e) => {
          e.preventDefault();
          if (!keyInput.value.trim()) return toast("Enter the key first", true);
          after(api("PUT", `/ai/providers/${p.id}/key`, { key: keyInput.value }), "Key saved", { key: p.id });
        } },
          h("label", { class: "grow" }, `API key${kind.needsKey ? "" : " (optional)"}`, keyInput),
          h("button", { type: "submit" }, p.key.set ? "Replace key" : "Save key"),
          p.key.set ? h("button", { type: "button", class: "ghost danger", onclick: async () => { if (await askConfirm(`Remove the key of ${p.name}?`, "Remove key")) after(api("PUT", `/ai/providers/${p.id}/key`, { key: "" }), "Key removed"); } }, "Remove key") : null),
        h("p", { class: "muted small hint" }, kind.keyHint || ""));
    };

    // Add a provider: its kind first, then the fields it needs.
    const kindSelect = h("select", { "aria-label": "Kind" }, data.kinds.map((k) => h("option", { value: k.kind, title: k.description }, k.label)));
    const newName = h("input", { placeholder: "Name", "aria-label": "Name" });
    const newModel = h("input", { placeholder: "Model", class: "mono", "aria-label": "Model" });
    const newUrl = h("input", { placeholder: "Address", class: "mono", "aria-label": "Address" });
    const kindHint = h("p", { class: "muted small hint" });
    const syncKind = () => {
      const k = kinds.get(kindSelect.value);
      if (!k) return;
      newName.placeholder = k.label;
      newModel.placeholder = k.defaultModel;
      newUrl.placeholder = addressHint(k);
      newUrl.disabled = k.address === "none";
      kindHint.textContent = k.description;
    };
    kindSelect.addEventListener("change", syncKind);
    if (keep.add) {
      if (kinds.has(keep.add.kind)) kindSelect.value = keep.add.kind;
      newName.value = keep.add.name;
      newModel.value = keep.add.model;
      newUrl.value = keep.add.url;
    }
    syncKind();
    const uniqueId = (base) => {
      let id = base;
      for (let n = 2; data.providers.some((x) => x.id === id); n++) id = `${base}-${n}`;
      return id;
    };
    const addForm = h("form", { class: "add-provider", onsubmit: (e) => {
      e.preventDefault();
      const k = kinds.get(kindSelect.value);
      if (!k) return toast("No AI provider kind is installed", true);
      after(api("POST", "/ai/providers", {
        id: uniqueId(kindSelect.value),
        kind: kindSelect.value,
        name: newName.value.trim() || k.label,
        model: newModel.value.trim() || k.defaultModel,
        baseUrl: newUrl.disabled ? "" : newUrl.value.trim(),
      }), "Provider added", { add: true });
    } },
      h("div", { class: "kicker" }, "Add a provider"),
      h("div", { class: "fields" },
        h("label", {}, "Kind", kindSelect),
        h("label", {}, "Name", newName),
        h("label", {}, "Model", newModel),
        h("label", {}, "Address", newUrl),
        h("div", { class: "row" }, h("button", { type: "submit", class: "primary" }, "Add provider"))),
      kindHint);

    // The review order: stages without their own provider try these, first to last.
    const order = (data.order || []).filter((id) => data.providers.some((p) => p.id === id));
    const saveOrder = (ids, message) => after(api("PUT", "/ai/order", { order: ids }), message);
    const cooldownOf = (id) => (data.cooldowns || []).find((c) => c.id === id);
    const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const orderRow = (id, i) => {
      const p = data.providers.find((x) => x.id === id);
      const kind = kinds.get(p.kind);
      const cooling = cooldownOf(id);
      const move = (d) => {
        const ids = [...order];
        [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
        saveOrder(ids, "Review order saved");
      };
      const role = i === 0 ? "reviews first" : i === order.length - 1 ? "last fallback · waits out limits" : `fallback ${ordinal(i)}`;
      const status = p.installed === false
        ? h("span", { class: "badge warn", title: `No folder src/ai/providers/${p.kind}: skipped` }, "not installed")
        : kind && kind.needsKey && !p.key.set
          ? h("span", { class: "badge warn", title: "Without its key it is skipped" }, "no key")
          : cooling
            ? h("span", { class: "badge warn", title: cooling.reason }, `limited · until ${clock(cooling.until)}`)
            : badge("ready", "ok");
      return h("li", { class: "order-row" },
        h("span", { class: "order-pos" }, String(i + 1)),
        h("div", { class: "order-name" }, h("div", {}, h("strong", {}, p.name), " ", chip(kind ? kind.label : p.kind)), h("span", { class: "mono muted small" }, p.model)),
        h("span", { class: "muted small order-role" }, role),
        status,
        h("span", { class: "order-actions" },
        h("button", { class: "small icon-button", type: "button", "aria-label": `Move ${p.name} up`, title: "Move up", disabled: i === 0, onclick: () => move(-1) }, "↑"),
        h("button", { class: "small icon-button", type: "button", "aria-label": `Move ${p.name} down`, title: "Move down", disabled: i === order.length - 1, onclick: () => move(1) }, "↓"),
        h("button", { class: "small icon-button ghost", type: "button", "aria-label": `Remove ${p.name} from the order`, title: "Remove from order", disabled: order.length === 1, onclick: () => saveOrder(order.filter((x) => x !== id), `${p.name} removed from the order`) }, "×")));
    };
    const outside = data.providers.filter((p) => !order.includes(p.id));
    const orderSection = data.providers.length
      ? h("div", { class: "review-order" },
          h("div", { class: "row" }, h("h3", {}, "Review order"), h("span", { class: "muted small" }, "first to last")),
          order.length ? h("ol", { class: "order-list" }, order.map(orderRow)) : h("div", { class: "empty" }, "No provider in the order: review stages without their own provider cannot run."),
          outside.length ? h("div", { class: "row" }, h("span", { class: "muted small" }, "Not in the order:"),
            outside.map((p) => h("button", { class: "small", type: "button", onclick: () => saveOrder([...order, p.id], `${p.name} added to the order`) }, `+ ${p.name}`))) : null,
          h("p", { class: "muted small" }, "A provider that hit a limit is skipped until the time its API named (Retry-After), else for 15 minutes; after that its next batch tries it again. Only the last provider in the order waits out a rate limit. Each provider reviews with its own model."))
      : null;

    section.replaceChildren(
      h("h2", { id: "ai-h" }, "AI review"),
      h("p", { class: "muted small" }, "Review stages use the review order unless they name one provider. When a provider cannot review a batch (a rate limit or used-up quota, no key, an error, a timeout, an answer that did not prove it read every line), that batch goes to the next provider in the order; batches already reviewed stay as they are. A batch where a provider requested changes never goes on to another provider. API models get each batch of the diff in the request and must return every checkpoint placed through it",
        data.kinds.some((k) => k.ownTools) ? "; providers with their own tools read the diff themselves and prove it from their tool results" : "",
        ". A batch that did not fully reach the model is never counted as reviewed. Keys are stored in the data volume, never shown again, removed from everything ReviewBot posts, and deleted when a provider's kind or address changes."),
      orderSection,
      h("div", { class: "providers" }, data.providers.map(card)),
      addForm);
    typed = () => {
      const fields = {};
      const keys = {};
      for (const c of cards) {
        const changed = Object.entries(c.inputs).filter(([k, el]) => el.value !== c.shown[k]);
        if (changed.length) fields[c.id] = Object.fromEntries(changed.map(([k, el]) => [k, el.value]));
        if (c.keyInput.value) keys[c.id] = c.keyInput.value;
      }
      const add = newName.value || newModel.value || newUrl.value ? { kind: kindSelect.value, name: newName.value, model: newModel.value, url: newUrl.value } : null;
      return { fields, keys, add };
    };
  };
  live.ai = (data) => {
    if (section.isConnected && !(editing() && section.contains(document.activeElement))) render(data);
  };
  section.append(h("h2", {}, "AI review"), h("div", { class: "empty" }, "Loading…"));
  load();
  return section;
}

/** Marks the table of contents entry of the settings section nearest the top of the window. */
function trackSections(toc) {
  if (!("IntersectionObserver" in window)) return;
  const visible = new Map();
  const observer = new IntersectionObserver((entries) => {
    if (!toc.isConnected) return observer.disconnect();
    for (const e of entries) visible.set(e.target.id, e.isIntersecting ? e.boundingClientRect.top : null);
    const first = [...toc.querySelectorAll("a")].find((a) => visible.get(a.dataset.target) != null);
    if (first) for (const a of toc.querySelectorAll("a")) a.classList.toggle("on", a === first);
  }, { rootMargin: "0px 0px -55% 0px" });
  for (const a of toc.querySelectorAll("a")) {
    const section = document.getElementById(a.dataset.target);
    if (section) observer.observe(section);
  }
}

async function renderSettings(main) {
  const gen = routeGen;
  const tokens = await act(() => api("GET", "/tokens")) || [];
  if (stale(gen)) return;
  const s = state.config.settings;
  const draft = { ...s };
  // Every settings control, by key, so a change made elsewhere can be shown in place.
  const controls = [];
  const bind = (key, input, parse) => {
    input.addEventListener("change", () => { draft[key] = parse ? parse(input) : input.value; refreshSave(); });
    controls.push({ key, input });
    return input;
  };
  const current = h("input", { type: "password", autocomplete: "current-password" });
  const next = h("input", { type: "password", autocomplete: "new-password", minlength: "8" });
  const again = h("input", { type: "password", autocomplete: "new-password" });
  const tokenName = h("input", { placeholder: "Name, e.g. the agent on my laptop", "aria-label": "Token name" });
  const created = h("div");
  const tokenRows = (list) => list.length
    ? h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ["Name", "Token", "Created", "Last used", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, list.map((t) => h("tr", {},
          h("td", {}, t.name), h("td", { class: "mono" }, `${t.prefix}…`),
          h("td", { class: "muted small", title: new Date(t.createdAt).toLocaleString() }, new Date(t.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })),
          h("td", { class: "muted small", title: t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : null }, t.lastUsedAt ? agoText(Date.parse(t.lastUsedAt)) : "never"),
          h("td", { class: "num" }, h("button", { class: "small danger", onclick: async () => {
            if (!(await askConfirm(`Revoke ${t.name}? Agents using it lose access.`, "Revoke token"))) return;
            if (!(await act(() => api("DELETE", `/tokens/${t.id}`), "Revoked"))) return;
            // Only the table: unsaved settings and a token just created (shown once) stay.
            const list = await act(() => api("GET", "/tokens"));
            if (list) tokenTable.replaceChildren(tokenRows(list));
          } }, "Revoke")))))))
    : h("div", { class: "empty" }, "No tokens.");
  const tokenTable = h("div", {}, tokenRows(tokens));
  const origin = location.origin;
  const setting = (title, note, control) => h("div", { class: "setting" },
    h("div", { class: "t" }, h("strong", {}, title), h("span", {}, note)),
    h("div", { class: "c" }, control));
  // Shown only while something is unsaved, like the repository save bar. Built once: see renderRepo.
  let saved = { ...s };
  const saveText = h("span", { class: "grow" });
  const saveSettings = h("div", { class: "savebar", hidden: true },
    dot(),
    saveText,
    h("button", { class: "ghost", onclick: () => route() }, "Discard"),
    h("button", { class: "primary", onclick: async () => {
      const changes = Object.fromEntries(Object.entries(draft).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(saved[k])));
      const result = await act(() => api("PUT", "/settings", changes), "Settings saved");
      if (!result) return;
      await loadConfig();
      // Only what was sent is saved: a change made while the request was out stays unsaved.
      Object.assign(saved, changes);
      refreshSave();
    } }, "Save settings"));
  let changedElsewhere = false;
  function refreshSave() {
    const changed = Object.keys(draft).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(saved[k])).length;
    if (!changed) changedElsewhere = false;
    saveSettings.hidden = !changed;
    updateToTop();
    saveText.textContent = `${changed} unsaved change${changed > 1 ? "s" : ""}${changedElsewhere ? " · also changed elsewhere meanwhile: Save keeps yours, Discard takes theirs" : ""}`;
  }

  /**
   * A change made elsewhere (another tab, MCP). Each setting you have not changed here takes the new
   * value in place (no re-render: a half-typed password or token name stays). One you changed and
   * that changed elsewhere too keeps your value, and the save bar says so.
   */
  live.config = (config) => {
    state.config = config;
    const next = config.settings;
    for (const key of Object.keys(next)) {
      if (same(next[key], saved[key])) continue;
      const mine = !same(draft[key], saved[key]);
      const focused = controls.some((c) => c.key === key && c.input === document.activeElement);
      if (mine || focused) changedElsewhere = true;
      else {
        draft[key] = next[key];
        for (const c of controls) if (c.key === key) {
          if (c.input.type === "checkbox") c.input.checked = !!next[key];
          else c.input.value = next[key];
        }
      }
      saved[key] = next[key];
    }
    refreshSave();
  };
  live.tokens = (list) => tokenTable.replaceChildren(tokenRows(list));
  live.unsaved = () => !saveSettings.hidden;
  const sections = [["s-queue", "Queue and merging"], ["s-review", "AI review"], ["s-databases", "Databases"], ["s-helper", "Work as a helper"], ["s-system", "System"], ["s-mcp", "MCP tokens"], ["s-password", "Admin password"]];
  const toc = h("nav", { class: "toc", "aria-label": "Settings sections" }, sections.map(([id, text], i) =>
    h("a", { href: "#/settings", "data-target": id, class: i === 0 ? "on" : null, onclick: (e) => { e.preventDefault(); document.getElementById(id).scrollIntoView({ behavior: "smooth", block: "start" }); } }, text)));
  const copyButton = (text) => h("button", { class: "small", type: "button", onclick: () => act(() => copyText(text), "Copied") }, "Copy");
  main.append(
    pageHead("Settings"),
    h("div", { class: "cols" },
      toc,
      h("div", { class: "col-main" },
        h("section", { class: "panel", id: "s-queue" },
          h("h2", {}, "Queue and merging"),
          setting("Queue paused", "Nothing new starts. The running pull requests finish.",
            bind("paused", switchInput({ checked: s.paused, "aria-label": "Queue paused" }), (i) => i.checked)),
          setting("Parallel runs", "Pull requests checked at the same time, each in its own worktree. Runs of one repository share its env: give it its databases (Repository → Pipeline → Databases) and PORT=${REVIEWBOT_PORT}, or set 1.",
            bind("maxParallelRuns", h("input", { type: "number", min: "1", max: "20", value: s.maxParallelRuns, class: "w-num", "aria-label": "Parallel runs" }), (i) => Number(i.value))),
          setting("Parallel AI review batches", "AI review batches running at the same time, all runs and AI providers together, shared evenly between the runs. Batches that run a process here (a CLI provider) also count against the memory budget below.",
            bind("maxParallelBatches", h("input", { type: "number", min: "1", max: "100", value: s.maxParallelBatches, class: "w-num", "aria-label": "Parallel AI review batches" }), (i) => Number(i.value))),
          setting("Merging enabled", "Master switch for all repositories. Off: ReviewBot only posts statuses.",
            bind("mergeEnabled", switchInput({ checked: s.mergeEnabled, "aria-label": "Merging enabled" }), (i) => i.checked)),
          setting("After a stage fails", "What happens to the stages that are still running. With incremental retries they always finish. Stages set to “stop this stage” (Repository → Pipeline) stop in every case.",
            bind("onFailure", h("select", { "aria-label": "After a stage fails" },
              h("option", { value: "finish", selected: s.onFailure === "finish" }, "Let running stages finish"),
              h("option", { value: "cancel", selected: s.onFailure === "cancel" }, "Cancel running stages")))),
          setting("AI findings that block", "AI reviews rate each finding critical, high, medium, low or notice. Findings at or above this block the merge and are retried first next time. Every finding, also the ones below, is posted on the pull request marked with its severity: this decides only what blocks.",
            bind("minSeverity", h("select", { "aria-label": "Minimum severity of AI findings" },
              [["critical", "Critical only"], ["high", "High and critical"], ["medium", "Medium and up"], ["low", "Low and up"], ["notice", "All, notices included"]].map(([name, text]) =>
                h("option", { value: name, selected: s.minSeverity === name }, text))), (i) => i.value)),
          setting("AI review memory budget", "Memory planned for AI review batches that run a process here (a CLI provider), all runs together: as many run at once as fit, shared evenly between the runs. Each counts with what such batches were measured to take (shown per provider under AI review). API batches run on the provider's machines and take none of it. An estimate to plan with, not a limit.",
            [bind("reviewMemoryBudgetMb", h("input", { type: "number", min: "256", step: "256", value: s.reviewMemoryBudgetMb, class: "w-num", "aria-label": "AI review memory budget" }), (i) => Number(i.value)), h("span", { class: "muted" }, "MB")])),
        aiSection(),
        databasesSection(),
        helperModeSection(),
        h("section", { class: "panel", id: "s-system" },
          h("h2", {}, "System"),
          setting("Catch-up scan", "Every N minutes, look for pushes no webhook delivered: a forwarder may be down, and GitHub does not resend a delivery that failed. 0 turns it off.",
            [bind("fallbackPollMinutes", h("input", { type: "number", min: "0", value: s.fallbackPollMinutes, class: "w-num", "aria-label": "Catch-up scan minutes" }), (i) => Number(i.value)), h("span", { class: "muted" }, "min")]),
          setting("Runs kept in history", "Older runs and their logs are deleted.",
            bind("historyLimit", h("input", { type: "number", min: "10", value: s.historyLimit, class: "w-num", "aria-label": "Runs kept in history" }), (i) => Number(i.value))),
          setting("Public URL", "Commit statuses on GitHub link here.",
            bind("publicUrl", h("input", { value: s.publicUrl, placeholder: origin, class: "mono", "aria-label": "Public URL" }), (i) => i.value.trim()))),

        h("section", { class: "panel", id: "s-mcp" },
          h("h2", {}, "MCP tokens"),
          h("p", { class: "muted small" }, "AI agents administer ReviewBot through the MCP endpoint ", h("code", {}, `${origin}/mcp`),
            " (Streamable HTTP) with a bearer token. A token can do everything this UI can; it is shown once. For Claude Code and Codex there is a plugin with a skill that knows how to use this server. Create a token to get the install commands, with the address and the token filled in."),
          h("form", {
            class: "row token-form",
            onsubmit: async (e) => {
              e.preventDefault();
              const res = await act(() => api("POST", "/tokens", { name: tokenName.value }));
              if (!res) return;
              // One command sets up everything: the plugin (server and skill) with this address and token.
              const install = `claude plugin install reviewbot --marketplace ${PLUGIN_MARKETPLACE} --config "reviewbot_url=${origin}" --config "reviewbot_token=${res.token}"`;
              const command = `claude mcp add --transport http reviewbot ${origin}/mcp --header "Authorization: Bearer ${res.token}"`;
              // Codex plugins cannot ask for an address, so the plugin brings the skill and the server is added on its own; the token stays in the environment, not in config.toml.
              const codexPlugin = `codex plugin marketplace add ${PLUGIN_MARKETPLACE} && codex plugin add reviewbot@reviewbot`;
              const codexServer = `codex mcp add reviewbot --url ${origin}/mcp --bearer-token-env-var REVIEWBOT_TOKEN`;
              const row = (text) => h("div", { class: "secret-row" }, h("div", { class: "secret" }, text), copyButton(text));
              tokenName.value = "";
              created.replaceChildren(h("div", { class: "created" },
                h("div", { class: "small" }, h("strong", {}, "Claude Code"), ": run this one command in a terminal. It installs the plugin (this server and the ReviewBot skill) with this address and token, nothing else to enter. Copy it now: the token is not shown again."),
                row(install),
                h("div", { class: "small" }, "The token is kept in your system's credential store. Updates: ", h("code", {}, "claude plugin update reviewbot@reviewbot"),
                  ", or turn on auto-update under ", h("code", {}, "/plugin"), " → Marketplaces (it is off for this marketplace)."),
                h("details", { class: "small" },
                  h("summary", {}, "Codex"),
                  h("div", { class: "small" }, "Install the plugin (the ReviewBot skill):"),
                  row(codexPlugin),
                  h("div", { class: "small" }, "Connect this server. Codex reads the token from the environment variable ", h("code", {}, "REVIEWBOT_TOKEN"), ":"),
                  row(codexServer),
                  h("div", { class: "small" }, "Set the variable, then restart Codex. Windows:"),
                  row(`setx REVIEWBOT_TOKEN ${res.token}`),
                  h("div", { class: "small" }, "macOS and Linux (add it to your shell profile):"),
                  row(`export REVIEWBOT_TOKEN=${res.token}`),
                  h("div", { class: "small" }, "Updates: ", h("code", {}, "codex plugin marketplace upgrade reviewbot && codex plugin add reviewbot@reviewbot"), ".")),
                h("details", { class: "small" },
                  h("summary", {}, "The token alone, and other MCP clients"),
                  h("div", { class: "small" }, "The token:"),
                  row(res.token),
                  h("div", { class: "small" }, "Other MCP clients use ", h("code", {}, `${origin}/mcp`), " with the header ", h("code", {}, "Authorization: Bearer <token>"),
                    ". Claude Code without the plugin (not together with it, or the server is connected twice):"),
                  row(command))));
              const list = await act(() => api("GET", "/tokens"));
              if (list) tokenTable.replaceChildren(tokenRows(list));
            },
          }, tokenName, h("button", { type: "submit", class: "primary" }, "Create token")),
          created,
          tokenTable),
        h("section", { class: "panel", id: "s-password" },
          h("h2", {}, "Admin password"),
          h("p", { class: "muted small" }, "Stored as a scrypt hash in the data volume. Changing it logs out every other session. Reset: ", h("code", {}, "docker exec reviewbot reviewbot reset-password"), "."),
          h("form", {
            class: "fields",
            onsubmit: async (e) => {
              e.preventDefault();
              if (next.value !== again.value) return toast("The new passwords differ", true);
              if (await act(() => api("POST", "/password", { current: current.value, next: next.value }), "Password changed")) {
                document.getElementById("banner").hidden = true;
                current.value = next.value = again.value = "";
              }
            },
          }, h("label", {}, "Current password", current), h("label", {}, "New password (8+ characters)", next), h("label", {}, "New password again", again),
            h("div", { class: "row" }, h("button", { type: "submit" }, "Change password"))))))
  );
  main.append(saveSettings);
  trackSections(toc);
}

// ---------- updates ----------

/** A time still ahead: "in 41 min". */
function until(ms) {
  const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
  if (s < 60) return "in under a minute";
  const m = Math.round(s / 60);
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

const UPDATE_LEVELS = { ok: "ok", error: "error", info: "idle" };
const imageText = (image) => (image && (image.version || (image.id || "").replace(/^sha256:/, "").slice(0, 12))) || "—";
const sameImage = (s) => !!s && !!s.latest.id && s.latest.id === s.current.id;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** One sentence on what the updater is doing, or what it waits for. */
function updaterLine(u) {
  const s = u.status;
  if (u.pending) return u.pending.action === "update" ? "Update requested: the updater picks it up within seconds." : "Check requested: the updater picks it up within seconds.";
  if (!s) return "";
  if (s.state === "checking") return s.step ? `${capital(s.step)}…` : "Checking the registry…";
  if (s.state === "updating") return `Installing ${imageText(s.latest)}${s.step ? `: ${s.step}` : ""}… ReviewBot restarts, and this page reloads by itself.`;
  if (s.state === "waiting-window") return `A new version waits for the update window (${u.settings.window} UTC).`;
  if (s.state === "waiting-idle") {
    const jobs = state.status ? state.status.running : [];
    const deadline = Date.parse(s.deadline);
    const what = jobs.length === 1 ? `${jobName(jobs[0])} is checked` : jobs.length ? `the ${jobs.length} running checks finish` : "ReviewBot is idle";
    return `A new version waits until ${what}${Number.isNaN(deadline) ? "." : `; at the latest ${until(deadline)} (the running check is then interrupted and runs again after the restart).`}`;
  }
  // A failed update is explained in the callout above.
  if (s.state === "error" && s.lastCheckOk && s.latest.id && !sameImage(s)) return "";
  if (s.state === "error" || !s.lastCheckOk) return "The last check failed (see the log).";
  if (s.latest.id && !sameImage(s)) return u.settings.enabled ? "A new version is available." : "A new version is available. Automatic updates are off: use Update now.";
  return "Up to date.";
}

async function renderUpdates(main) {
  let u = await act(() => api("GET", "/updater"));
  if (!u || currentPage() !== "updates") return;
  watchUpdate(u);
  const notice = h("div", { class: "stack" });
  const tiles = h("section", { class: "tiles", "aria-label": "Updater status" });
  const line = h("p", { class: "updater-line" });
  const logBody = h("div");
  const checkButton = h("button", { type: "button", onclick: async () => {
    const r = await act(() => api("POST", "/updater/actions", { action: "check" }), "Check requested");
    if (r) show(r);
  } }, "Check now");
  const updateButton = h("button", { type: "button", class: "primary", onclick: async () => {
    const wait = u.settings.maxWaitMinutes;
    const message = `Switch to the newest image now? ReviewBot restarts once it is idle${wait ? ` (a running check gets at most ${wait} min)` : " (a running check is interrupted)"}. This ignores the update window and the automatic switch.`;
    if (!(await askConfirm(message, "Update now"))) return;
    const r = await act(() => api("POST", "/updater/actions", { action: "update" }));
    if (!r) return;
    // From here the page is covered until the new version runs (or the update turns out not needed).
    restart.requested = true;
    watchUpdate(r);
    show(r);
  } }, "Update now");

  // The settings, edited here and saved together, like the other settings.
  let saved = { ...u.settings };
  const draft = { ...saved };
  let changedElsewhere = false;
  const controls = {};
  const bind = (key, input, parse) => {
    for (const type of ["input", "change"]) input.addEventListener(type, () => { draft[key] = parse(input); refreshSave(); });
    controls[key] = input;
    return input;
  };
  const fill = (values) => {
    controls.enabled.checked = values.enabled;
    for (const key of ["tag", "intervalMinutes", "maxWaitMinutes", "window"]) controls[key].value = values[key];
  };
  const tagInput = h("input", { class: "mono", "aria-label": "Image tag" });
  const setting = (title, note, control) => h("div", { class: "setting" },
    h("div", { class: "t" }, h("strong", {}, title), h("span", {}, note)),
    h("div", { class: "c" }, control));
  const saveText = h("span", { class: "grow" });
  const saveBar = h("div", { class: "savebar", hidden: true },
    dot(),
    saveText,
    h("button", { class: "ghost", onclick: () => { Object.assign(draft, saved); fill(saved); changedElsewhere = false; refreshSave(); } }, "Discard"),
    h("button", { class: "primary", onclick: async () => {
      const changes = Object.fromEntries(Object.entries(draft).filter(([k, v]) => v !== saved[k]));
      const result = await act(() => api("PUT", "/settings", { updates: changes }), "Update settings saved");
      if (!result) return;
      saved = { ...result.updates };
      Object.assign(draft, saved);
      fill(saved);
      changedElsewhere = false;
      refreshSave();
    } }, "Save"));
  function refreshSave() {
    const changed = Object.keys(draft).filter((k) => draft[k] !== saved[k]).length;
    saveBar.hidden = !changed;
    updateToTop();
    saveText.textContent = `${changed} unsaved change${changed > 1 ? "s" : ""}${changedElsewhere ? " · also changed elsewhere meanwhile: Save keeps yours, Discard takes theirs" : ""}`;
  }

  function show(next) {
    u = next;
    const s = u.status;
    const tag = s && s.image && !u.settings.tag ? s.image.slice(s.image.lastIndexOf(":") + 1) : "";
    tagInput.placeholder = tag ? `${tag} (from the compose file)` : "the compose file's tag";

    const tile = (kicker, value, note, cls) => h("div", { class: `tile ${cls || ""}` }, h("div", { class: "kicker" }, kicker), h("div", { class: "value mono-value" }, value), h("div", { class: "note" }, note));
    const beat = s ? Date.parse(s.updatedAt) : NaN;
    const checked = s ? Date.parse(s.lastCheckAt) : NaN;
    const fresh = s && s.latest.id && !sameImage(s);
    tiles.replaceChildren(
      tile("Running", s && s.current.id ? imageText(s.current) : state.session.version, s && s.current.id ? s.current.id.replace(/^sha256:/, "").slice(0, 12) : "this build"),
      tile("Available", s && s.latest.id ? (fresh ? imageText(s.latest) : "Same") : "—", s && s.image ? s.image : "not checked yet", fresh ? "tile-new" : ""),
      tile("Last check", Number.isNaN(checked) ? "—" : agoText(checked), s && s.lastCheckAt ? (s.lastCheckOk ? `every ${u.settings.intervalMinutes} min` : "failed") : ""),
      tile("Updater", { online: "Online", stale: "Silent", never: "Not seen" }[u.connection], Number.isNaN(beat) ? "no status yet" : ["last report ", agoText(beat)]));

    const callouts = [];
    if (!u.mounted) {
      callouts.push(h("div", { class: "callout bad" }, icon("alert"), h("div", {},
        h("strong", {}, "The updater can't be reached from here."),
        "This deployment's compose file is older than the updater in the ReviewBot image. Copy ", h("code", {}, "deploy/docker-compose.yml"),
        " to the server, then run ", h("code", {}, "docker compose up -d"), " there. Updates keep working as before until then; only this page needs it.")));
    } else if (u.connection === "never") {
      callouts.push(h("div", { class: "callout warn" }, "The updater has not reported yet. If this lasts, check that it runs: ", h("code", {}, "docker ps -a --filter name=reviewbot-updater"), "."));
    } else if (u.connection === "stale") {
      callouts.push(h("div", { class: "callout warn" }, "The updater stopped reporting ", agoText(beat), ". See ", h("code", {}, "docker logs reviewbot-updater"), "."));
    }
    if (s && s.lastError) callouts.push(h("div", { class: "callout bad" }, icon("alert"), h("div", {}, h("strong", {}, s.lastCheckOk ? "The last update failed." : "The last check failed."), s.lastError)));
    notice.replaceChildren(...callouts);
    notice.hidden = !callouts.length;

    line.textContent = updaterLine(u);
    line.hidden = !line.textContent;
    line.className = `updater-line ${fresh || (s && (s.state === "checking" || s.state === "updating")) ? "has-update" : ""}`;
    checkButton.disabled = !u.mounted;
    updateButton.disabled = !u.mounted;

    logBody.replaceChildren(u.log.length
      ? h("div", { class: "table-wrap" }, h("table", { class: "updater-log" },
          h("thead", {}, h("tr", {}, ["When", "", "Event"].map((t) => h("th", {}, t)))),
          h("tbody", {}, u.log.map((e) => {
            const at = Date.parse(e.at);
            return h("tr", {},
              h("td", { class: "muted small nowrap", title: Number.isNaN(at) ? e.at : new Date(at).toLocaleString() }, Number.isNaN(at) ? e.at : agoText(at)),
              h("td", {}, h("span", { class: `badge ${UPDATE_LEVELS[e.level]}` }, e.level)),
              h("td", { class: "small" }, e.text));
          }))))
      : h("div", { class: "empty" }, "No events yet."));
  }

  // A change made elsewhere (another tab, MCP): fields not edited here take it in place.
  live.config = (config) => {
    state.config = config;
    const next = config.settings.updates;
    for (const key of Object.keys(next)) {
      if (next[key] === saved[key]) continue;
      if (draft[key] !== saved[key] || controls[key] === document.activeElement) changedElsewhere = true;
      else {
        draft[key] = next[key];
        if (key === "enabled") controls.enabled.checked = next.enabled;
        else controls[key].value = next[key];
      }
      saved[key] = next[key];
    }
    show({ ...u, settings: { ...next } });
    refreshSave();
  };
  live.updater = (next) => show(next);
  // The running pull request is part of what the updater waits for.
  live.status = () => show(u);

  main.append(
    pageHead("Updates", "ReviewBot updates itself from its image registry once no pull request is being checked.", h("div", { class: "actions" }, checkButton, updateButton)),
    notice,
    tiles,
    line,
    h("section", { class: "panel", "aria-labelledby": "upd-settings-h" },
      h("h2", { id: "upd-settings-h" }, "Settings"),
      setting("Automatic updates", "Off: the updater still checks and shows a new version here, and switches only on Update now.",
        bind("enabled", switchInput({ "aria-label": "Automatic updates" }), (i) => i.checked)),
      setting("Image tag", "The tag to follow: latest, or a version to stay on (e.g. 1.4.0). Empty: the tag in the compose file.",
        bind("tag", tagInput, (i) => i.value.trim())),
      setting("Check every", "How often the updater asks the registry.",
        [bind("intervalMinutes", h("input", { type: "number", min: "1", max: "1440", class: "w-num", "aria-label": "Check every (minutes)" }), (i) => Number(i.value)), h("span", { class: "muted" }, "min")]),
      setting("Wait for idle at most", "Then the running check is interrupted; it runs again after the restart. 0: switch at once.",
        [bind("maxWaitMinutes", h("input", { type: "number", min: "0", max: "1440", class: "w-num", "aria-label": "Wait for idle at most (minutes)" }), (i) => Number(i.value)), h("span", { class: "muted" }, "min")]),
      setting("Update window", "Switch only between these times (UTC), e.g. 02:00-06:00. Empty: any time. Update now ignores it.",
        bind("window", h("input", { class: "mono", placeholder: "any time", "aria-label": "Update window (UTC)" }), (i) => i.value.trim()))),
    h("section", { class: "panel", "aria-labelledby": "upd-log-h" },
      h("div", { class: "panel-head" }, h("h2", { id: "upd-log-h" }, "Log"), h("span", { class: "muted small" }, "newest first")),
      logBody),
    saveBar
  );
  fill(saved);
  show(u);
}

// Keeps the elapsed times of running stages current between events.
setInterval(() => {
  if (currentPage() === "dashboard" && state.status && state.status.running.length) {
    renderRunning();
    renderSummary();
  }
}, 5000);

/**
 * The "back to top" button: shown once the page is scrolled down, and lifted above a save bar at the
 * bottom so it never covers its buttons.
 */
function updateToTop() {
  const button = document.getElementById("to-top");
  button.hidden = window.scrollY < 160;
  button.classList.toggle("raised", !!document.querySelector(".savebar:not([hidden])"));
  if (!button.hidden && coversControl(button)) button.hidden = true;
}

/** Whether any part of a button, link or field of the page lies under the floating button. */
function coversControl(button) {
  const r = button.getBoundingClientRect();
  for (const el of document.querySelectorAll("button, a[href], input, select, textarea, summary")) {
    if (el === button || button.contains(el)) continue;
    const c = el.getBoundingClientRect();
    if (!c.width || !c.height) continue;
    if (c.right > r.left && c.left < r.right && c.bottom > r.top && c.top < r.bottom) return true;
  }
  return false;
}
document.getElementById("to-top").addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
let toTopFrame = 0;
window.addEventListener("scroll", () => {
  cancelAnimationFrame(toTopFrame);
  toTopFrame = requestAnimationFrame(updateToTop);
}, { passive: true });
window.addEventListener("resize", updateToTop);
window.addEventListener("hashchange", () => setTimeout(updateToTop, 0));

// ---------- helpers ----------

const HELPER_STATE = { ready: ["Online", "ok"], busy: ["Busy", "running"], updating: ["Updating", "running"], starting: ["Starting", "idle"], offline: ["Offline", "idle"] };
const gb = (mb) => `${Math.round((mb / 1024) * 10) / 10} GB`;
const gbNum = (mb) => String(Math.round((mb / 1024) * 10) / 10);

// ---------- today strip (Helpers page) ----------

/** Merges spans (`[from, to]` pairs) into the time they cover, clipped to [a, b]. */
function coveredMs(pairs, a, b) {
  const list = pairs.map(([x, y]) => [Math.max(x, a), Math.min(y, b)]).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0]);
  let total = 0;
  let end = -Infinity;
  for (const [x, y] of list) {
    if (y <= end) continue;
    total += y - Math.max(x, end);
    end = y;
  }
  return total;
}

/**
 * One computer's day in the browser's own time, as 96 cells of 15 minutes (GET /api/helpers/busy):
 * per cell the share of its places its stages held (`level` 0–4), whether it was offline (a helper
 * online less than half of the cell), unknown (before the run history or the online journal begins),
 * still to come or now; and the day's totals: the time at least one place was busy, the share of
 * its places over the time it was online, its stages.
 */
function busyDay(spans, { capacity, online, knownFrom, now }) {
  const today = new Date(now);
  const at = (k) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, k * 15).getTime();
  const dayStart = at(0);
  const held = spans.map((x) => [x.from, x.to ?? now, x.stage]);
  const onlinePairs = online ? online.map((x) => [x.from, x.to ?? now]) : null;
  const cells = [];
  let placeMs = 0;
  let openMs = 0;
  for (let k = 0; k < 96; k++) {
    const a = at(k);
    const b = at(k + 1);
    const cell = { from: a, to: b, level: 0, share: 0, stages: 0, kind: "" };
    cells.push(cell);
    if (a >= now) {
      cell.kind = "future";
      continue;
    }
    const end = Math.min(b, now);
    if (end <= knownFrom) {
      cell.kind = "unknown";
      continue;
    }
    const from = Math.max(a, knownFrom);
    const up = onlinePairs ? coveredMs(onlinePairs, from, end) : end - from;
    if (onlinePairs && up < (end - from) / 2) cell.kind = "offline";
    let sum = 0;
    const stages = new Set();
    for (const [x, y, stage] of held) {
      const o = Math.min(y, end) - Math.max(x, from);
      if (o <= 0) continue;
      sum += o;
      stages.add(stage);
    }
    cell.stages = stages.size;
    cell.share = end > from ? Math.min(1, sum / ((end - from) * capacity)) : 0;
    cell.level = cell.share <= 0 ? 0 : Math.min(4, 1 + Math.floor(cell.share * 4));
    placeMs += sum;
    openMs += up;
    if (a <= now && now < b) cell.kind = "now";
  }
  const known = Math.max(dayStart, knownFrom);
  const busyMs = coveredMs(held, known, now);
  const stages = new Set(held.filter(([x, y]) => y > known && x < now).map((x) => x[2])).size;
  return { cells, busyMs, share: openMs ? Math.min(1, placeMs / (openMs * capacity)) : 0, stages };
}

const hoursText = (ms) => { const m = Math.round(ms / 60_000); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The Today column: the strip, its hours and the day's totals. `places`: "4" or "~4" (estimated). */
function todayStrip(day, places) {
  const cells = day.cells.map((c) => {
    const when = `${hhmm(c.from)}–${hhmm(c.to)}`;
    const title = c.kind === "future" ? `${when} · later today`
      : c.kind === "unknown" ? `${when} · not in the history`
      : c.kind === "offline" ? `${when} · offline${c.stages ? ` · ${plural(c.stages, "stage")}` : ""}`
      : `${when} · ${Math.round(c.share * 100)}% of ${places} place${places === "1" ? "" : "s"} busy · ${plural(c.stages, "stage")}${c.kind === "now" ? " · now" : ""}`;
    return h("span", { class: `busy-cell l${c.level}${c.kind ? ` ${c.kind}` : ""}`, title });
  });
  return h("div", { class: "busy-today" },
    h("div", { class: "busy-strip", role: "img", "aria-label": `Today: busy ${hoursText(day.busyMs)}, ${Math.round(day.share * 100)}% of its places, ${plural(day.stages, "stage")}` }, cells),
    h("div", { class: "busy-hours", "aria-hidden": "true" }, ["00", "06", "12", "18"].map((t) => h("span", {}, t))),
    h("div", { class: "busy-sum" }, `busy ${hoursText(day.busyMs)} · ${Math.round(day.share * 100)}% of its places · ${plural(day.stages, "stage")}`));
}

function busyLegend(unknown) {
  const swatch = (cls) => h("span", { class: `busy-cell ${cls}` });
  return h("div", { class: "busy-legend" },
    h("span", {}, "15 minutes a cell, brighter = more of its places busy:"),
    h("span", { class: "busy-scale" }, [0, 1, 2, 3, 4].map((l) => swatch(`l${l}`))),
    h("span", {}, "idle → full"),
    h("span", { class: "busy-key" }, swatch("offline"), "offline"),
    unknown ? h("span", { class: "busy-key" }, swatch("unknown"), "not in the history") : null,
    h("span", { class: "busy-key" }, swatch("now"), "now"),
    h("span", { class: "muted" }, "hover a cell: the time, the places busy and its stages"));
}

/** "6 of 16 cores · 10 of 12 GB": what a container has of what its computer has. */
function limitsText(cores, hostCpus, memoryMb, hostMemoryMb) {
  const c = hostCpus && hostCpus !== cores ? `${coresText(cores)} of ${hostCpus} cores` : `${coresText(cores)} cores`;
  const m = hostMemoryMb && Math.abs(hostMemoryMb - memoryMb) > 64 ? `${gbNum(memoryMb)} of ${gb(hostMemoryMb)}` : gb(memoryMb);
  return `${c} · ${m}`;
}

/**
 * Resources of a helper or of this computer: the cores and memory of its container, the stages it
 * takes at once and the memory of its test database. `t`: { name, cores, hostCpus, memoryMb,
 * hostMemoryMb, values: { cpus, memoryMb, capacity, databaseMemoryMb } (null: as now/auto),
 * autoCapacity(cpus, memoryMb), databaseDefault (a number, or null: "as installed"), status: [text, cls] },
 * `save(values)` stores them.
 */
function resourcesDialog(t, save) {
  const dialog = h("dialog", { class: "confirm resources-dialog", "aria-label": `Resources of ${t.name}` });
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  const v = t.values;
  const numberInput = (label, value, attrs) => h("input", { type: "number", class: "w-num", "aria-label": label, value: value === null ? "" : String(value), ...attrs });
  const cores = numberInput("Cores", v.cpus, { min: "0.5", max: String(t.hostCpus || 1024), step: "any", placeholder: coresText(t.cores) });
  const memory = numberInput("Memory (GB)", v.memoryMb === null ? null : Math.round((v.memoryMb / 1024) * 10) / 10, { min: "1", max: t.hostMemoryMb ? gbNum(t.hostMemoryMb) : "16384", step: "any", placeholder: gbNum(t.memoryMb) });
  const capacity = h("select", { "aria-label": "Stages at once" });
  const database = numberInput("Test database memory (GB)", v.databaseMemoryMb === null ? null : v.databaseMemoryMb / 1024, { min: "0.25", max: "64", step: "any", placeholder: t.databaseDefault === null ? "as installed" : String(t.databaseDefault / 1024) });
  const autoNote = h("span", {});
  const summary = h("div", { class: "resources-state" });
  const error = h("div", { class: "bad-text small", role: "alert" });
  // Any value (step "any"): the server checks it. A field left as shown keeps the value stored,
  // not the rounded one it shows.
  const num = (input) => (input.value.trim() === "" ? null : Number(input.value));
  const shown = { memory: memory.value, database: database.value };
  const mb = (input, was, stored) => (input.value === was && stored !== null ? stored : num(input) === null ? null : Math.round(num(input) * 1024));
  const chosen = () => ({
    cpus: num(cores),
    memoryMb: mb(memory, shown.memory, v.memoryMb),
    capacity: capacity.value === "" ? null : Number(capacity.value),
    databaseMemoryMb: mb(database, shown.database, v.databaseMemoryMb),
  });
  const refresh = () => {
    const c = chosen();
    const auto = t.autoCapacity(c.cpus ?? t.cores, c.memoryMb ?? t.memoryMb);
    const keep = capacity.value;
    // 1-16, and the value it has now when it is larger (else the select would fall back to Auto).
    const counts = Array.from({ length: 16 }, (_, i) => i + 1);
    if (v.capacity !== null && !counts.includes(v.capacity)) counts.push(v.capacity);
    capacity.replaceChildren(h("option", { value: "" }, auto === null ? "Auto" : `Auto (${auto})`), ...counts.map((n) => h("option", { value: String(n) }, String(n))));
    capacity.value = keep;
    autoNote.textContent = auto === null ? "Auto: as many as the memory budget lets in." : `Auto: one for every 2 cores and 4 GB, now ${auto}.`;
    const changes = [
      c.cpus !== null && c.cpus !== t.cores ? `${coresText(t.cores)} → ${coresText(c.cpus)} cores` : "",
      c.memoryMb !== null && Math.abs(c.memoryMb - t.memoryMb) > 64 ? `memory ${gbNum(t.memoryMb)} → ${gb(c.memoryMb)}${c.memoryMb < t.memoryMb ? ", once the running stages end" : ""}` : "",
    ].filter(Boolean);
    summary.textContent = changes.length ? `Applied in about 5 s, without a restart: ${changes.join("; ")}.` : "";
    // Without an updater nothing applies them: the status below says so instead.
    summary.hidden = !changes.length || t.applies === false;
  };
  for (const input of [cores, memory]) input.addEventListener("input", refresh);
  refresh();
  capacity.value = v.capacity === null ? "" : String(v.capacity);
  const field = (title, note, control) => h("div", { class: "setting" }, h("div", { class: "t" }, h("strong", {}, title), h("span", {}, note)), h("div", { class: "c row" }, control));
  const saveButton = h("button", { type: "button", class: "primary", onclick: async () => {
    error.textContent = "";
    for (const input of [cores, memory, database]) {
      if (!input.checkValidity()) {
        error.textContent = `${input.getAttribute("aria-label")}: ${input.validationMessage}`;
        return input.focus();
      }
    }
    saveButton.disabled = true;
    const ok = await save(chosen());
    saveButton.disabled = false;
    if (ok) close();
  } }, "Save");
  dialog.append(h("div", { class: "confirm-box stack" },
    h("h3", {}, `Resources of ${t.name}`),
    field("Cores", t.hostCpus ? `The cores its container gets. The computer has ${t.hostCpus}.` : "The cores its container gets.", [cores, h("span", { class: "muted" }, t.hostCpus ? `of ${t.hostCpus}` : "")]),
    field("Memory", t.hostMemoryMb ? `The memory limit of its container. The computer gives up to ${gb(t.hostMemoryMb)}.` : "The memory limit of its container.", [memory, h("span", { class: "muted" }, "GB")]),
    field("Stages at once", autoNote, capacity),
    field("Test database memory", "Its PostgreSQL for the tests.", [database, h("span", { class: "muted" }, "GB")]),
    h("span", { class: "muted small" }, "Empty: as it is now."),
    summary,
    t.status ? h("div", { class: `small ${t.status[1]}` }, t.status[0]) : null,
    error,
    h("div", { class: "row confirm-actions" },
      h("button", { type: "button", class: "ghost", onclick: close }, "Cancel"),
      saveButton)));
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
  cores.focus();
}

async function renderHelpers(main) {
  let data = await act(() => api("GET", "/helpers"));
  let config = await act(() => api("GET", "/config"));
  // The Today column (GET /api/helpers/busy); without it the column shows a dash.
  let busy = await api("GET", "/helpers/busy").catch(() => null);
  if (!data || !config || currentPage() !== "helpers") return;
  const notice = h("div", { class: "stack" });
  const tiles = h("section", { class: "tiles", "aria-label": "Helpers at a glance" });
  const tableBody = h("div");
  const addButton = h("button", { type: "button", class: "primary", onclick: () => addHelperDialog(() => data, (next) => show(next)) }, "Add helper");

  const tile = (kicker, value, note, cls) => h("div", { class: `tile ${cls || ""}` }, h("div", { class: "kicker" }, kicker), h("div", { class: "value" }, value), h("div", { class: "note" }, note));
  const saveSetting = async (changes, what) => {
    const result = await act(() => api("PUT", "/settings", changes), `${what} saved`);
    if (result) config = { ...config, settings: result };
  };
  const useInput = switchInput({ "aria-label": "Use helpers", onchange: (e) => saveSetting({ helpers: { enabled: e.target.checked } }, "Use helpers") });
  const slotsInput = h("input", { type: "number", min: "0", max: "64", class: "w-num", "aria-label": "Command stages here at once", onchange: (e) => saveSetting({ maxParallelStages: Number(e.target.value || 0) }, "Stages here at once") });
  const memInput = h("input", { type: "number", min: "0", max: "1024", step: "0.5", class: "w-num", "aria-label": "Memory budget here (GB)", onchange: (e) => saveSetting({ stageMemoryBudgetMb: Math.round(Number(e.target.value || 0) * 1024) }, "Memory budget") });
  const setting = (title, note, control) => h("div", { class: "setting" }, h("div", { class: "t" }, h("strong", {}, title), h("span", {}, note)), h("div", { class: "c" }, control));

  function fillSettings() {
    const s = config.settings;
    useInput.checked = s.helpers.enabled;
    if (document.activeElement !== slotsInput) {
      slotsInput.value = s.maxParallelStages || "";
      slotsInput.placeholder = "no limit";
    }
    if (document.activeElement !== memInput) {
      memInput.value = s.stageMemoryBudgetMb ? String(Math.round((s.stageMemoryBudgetMb / 1024) * 10) / 10) : "";
      memInput.placeholder = "auto";
      memInput.title = `Empty: 85% of the container's memory, now ${gb(data.here.budgetMb)}`;
    }
  }

  /** The Today column of a row: `id` a helper's, or null for this computer. */
  let anyUnknown = false;
  function todayCell(id) {
    const blank = h("td", { class: "today" }, h("span", { class: "muted" }, "—"));
    if (!busy) return blank;
    const now = Date.now();
    if (id === null) {
      const day = busyDay(busy.here.spans, { capacity: busy.here.capacity, online: null, knownFrom: busy.historyFrom ?? 0, now });
      anyUnknown ||= day.cells.some((c) => c.kind === "unknown");
      return h("td", { class: "today", title: busy.here.estimated ? `Its places: no count is set, so the most stages it ran at once lately (${busy.here.capacity})` : undefined }, todayStrip(day, `${busy.here.estimated ? "~" : ""}${busy.here.capacity}`));
    }
    const x = busy.helpers.find((b) => b.id === id);
    if (!x) return blank;
    const day = busyDay(x.spans, { capacity: x.capacity, online: x.online, knownFrom: Math.max(busy.historyFrom ?? 0, busy.onlineFrom), now });
    anyUnknown ||= day.cells.some((c) => c.kind === "unknown");
    return h("td", { class: "today" }, todayStrip(day, String(x.capacity)));
  }

  function row(x) {
    const [stateText, stateCls] = x.paused && x.connection === "online" ? ["Paused", "warn"] : HELPER_STATE[x.state] || [x.state, "idle"];
    const versionCell = x.version
      ? x.sameVersion ? h("span", { class: "mono" }, x.version) : h("span", { class: "mono" }, `${x.version} → ${data.version}`)
      : h("span", { class: "muted" }, "—");
    const resources = () => helperResources(x);
    const limits = x.info.cpus || x.info.memoryMb
      ? h("button", { type: "button", class: "link mono", title: "Change its cores, memory and stages at once", onclick: resources }, limitsText(x.info.cpus, x.info.hostCpus, x.info.memoryMb, x.info.hostMemoryMb))
      : h("span", { class: "muted" }, "—");
    // Set here but not on the helper yet: it applies them at its next report.
    const asked = x.resources || {};
    const pending = [
      asked.cpus && asked.cpus !== x.info.cpus ? `${coresText(asked.cpus)} cores` : "",
      asked.memoryMb && Math.abs(asked.memoryMb - x.info.memoryMb) > 64 ? gb(asked.memoryMb) : "",
    ].filter(Boolean);
    const actions = menu(`Actions for ${x.name}`, [
      { text: "Resources…", hint: "cores, memory, stages at once", onclick: resources },
      { text: x.paused ? "Resume" : "Pause", hint: x.paused ? "takes stages again" : "finishes, then takes nothing new", onclick: () => act(() => api("PUT", `/helpers/${x.id}`, { paused: !x.paused }), x.paused ? `${x.name} resumed` : `${x.name} paused`) },
      { text: x.external ? "Mark as in my network" : "Mark as external", hint: x.external ? "gets every repository" : "only repositories that allow it", onclick: () => act(() => api("PUT", `/helpers/${x.id}`, { external: !x.external }), "Saved") },
      { text: "Rename", onclick: async () => {
        const name = window.prompt(`New name for ${x.name}`, x.name);
        if (name && name !== x.name) await act(() => api("PUT", `/helpers/${x.id}`, { name }), "Renamed");
      } },
      { text: "Remove", danger: true, onclick: async () => {
        if (!(await askConfirm(`Remove ${x.name}? Its token stops working at once; to use the machine again it needs a new code.`, "Remove"))) return;
        await act(() => api("DELETE", `/helpers/${x.id}`), `${x.name} removed`);
      } },
    ]);
    return h("tr", {},
      h("td", {}, h("strong", {}, x.name), x.external ? [" ", chip("external")] : null, h("div", { class: "muted small" }, x.info.system || "—")),
      h("td", {}, badge(stateText, stateCls),
        h("div", { class: "muted small" }, x.connection === "online" ? (x.state === "updating" ? x.update || "switching to this ReviewBot's version" : "") : x.connection === "never" ? "not connected yet" : ["last report ", agoText(Date.parse(x.lastSeenAt))])),
      todayCell(x.id),
      h("td", {}, versionCell),
      h("td", { title: "Time there compared with here, learned from the stages it ran" }, x.speed ? (x.speed > 1.05 ? `${x.speed}× slower` : x.speed < 0.95 ? `${Math.round((1 / x.speed) * 10) / 10}× faster` : "as fast") : h("span", { class: "muted" }, "not measured"), h("div", { class: "muted small" }, `${x.capacity} at once`)),
      h("td", {}, limits, pending.length ? h("div", { class: "muted small" }, `applying: ${pending.join(", ")}`) : null),
      h("td", { class: "small" }, x.address ? h("span", { class: "mono" }, x.address.replace(/^::ffff:/, "")) : h("span", { class: "muted" }, "—")),
      h("td", {}, actions));
  }

  /** Stages a helper takes at once by itself (src/helpers/store.ts helperCapacity). */
  const helperAuto = (cpus, memoryMb) => Math.max(1, Math.min(Math.floor(cpus / 2) || 1, Math.floor(memoryMb / 4096) || 1));

  function helperResources(x) {
    const r = x.resources || { cpus: null, memoryMb: null, capacity: null, databaseMemoryMb: null };
    resourcesDialog({
      name: x.name, cores: x.info.cpus, hostCpus: x.info.hostCpus || 0, memoryMb: x.info.memoryMb, hostMemoryMb: x.info.hostMemoryMb || 0,
      values: r, autoCapacity: helperAuto, databaseDefault: null,
      status: x.connection === "online" ? null : ["It gets them when it connects again.", "muted"],
    }, async (values) => !!(await act(() => api("PUT", `/helpers/${x.id}`, { resources: values }), `Resources of ${x.name} saved`)));
  }

  function hereResources() {
    const here = data.here;
    const limits = here.limits || { cpus: null, memoryMb: null };
    const status = !here.limitsApplied
      ? ["No updater runs next to this ReviewBot: the cores and memory are saved, but nothing applies them.", "warn-text"]
      : here.limitsError ? [here.limitsError, "bad-text"]
      : here.limitsWaiting ? [`Waiting: ${here.limitsWaiting}.`, "muted"]
      : null;
    resourcesDialog({
      name: "this computer", cores: here.cores, hostCpus: here.hostCpus, memoryMb: here.memoryMb, hostMemoryMb: here.hostMemoryMb,
      values: { cpus: limits.cpus, memoryMb: limits.memoryMb, capacity: config.settings.maxParallelStages || null, databaseMemoryMb: here.databaseMemoryMb },
      autoCapacity: () => null, databaseDefault: 1024, status, applies: here.limitsApplied,
    }, async (values) => {
      const result = await act(() => api("PUT", "/settings", {
        containerLimits: { cpus: values.cpus, memoryMb: values.memoryMb },
        maxParallelStages: values.capacity ?? 0,
        // Empty: as it is now (not the default).
        databases: { postgresql: { memoryMb: values.databaseMemoryMb ?? here.databaseMemoryMb } },
      }), "Resources of this computer saved");
      if (result) config = { ...config, settings: result };
      return !!result;
    });
  }

  function hereRow() {
    const here = data.here;
    const running = here.stagesRunning;
    const problem = here.limitsError ? [" ", badge("limits not applied", "warn")] : here.limitsWaiting ? [" ", badge("waiting", "idle")] : null;
    return h("tr", { class: "here-row" },
      h("td", {}, h("strong", {}, "This computer"), h("div", { class: "muted small" }, `${here.hostCpus} cores, ${gb(here.hostMemoryMb)}`)),
      h("td", {}, running ? badge(`${running} stage${running === 1 ? "" : "s"}`, "running") : badge("Idle", "ok"),
        h("div", { class: "muted small" }, here.coresInUse ? `${coresText(here.coresInUse)} cores busy` : "")),
      todayCell(null),
      h("td", {}, h("span", { class: "mono" }, data.version || "—")),
      h("td", { title: "The speed of the helpers is measured against this computer" }, "as fast", h("div", { class: "muted small" }, here.maxParallelStages ? `${here.maxParallelStages} at once` : "auto at once")),
      h("td", {}, h("button", { type: "button", class: "link mono", title: "Change its cores, memory and stages at once", onclick: hereResources }, limitsText(here.cores, here.hostCpus, here.memoryMb, here.hostMemoryMb)), problem),
      h("td", {}, h("span", { class: "muted" }, "—")),
      h("td", {}, menu("Actions for this computer", [{ text: "Resources…", hint: "cores, memory, stages at once", onclick: hereResources }])));
  }

  function show(next) {
    data = next;
    const online = data.helpers.filter((x) => x.connection === "online");
    const ready = online.filter((x) => x.state === "ready" && x.sameVersion && !x.paused);
    const count = (n, what) => (n ? `${n} ${what}` : "");
    const notReady = [
      count(online.filter((x) => x.state === "updating").length, "updating"),
      count(online.filter((x) => x.paused).length, "paused"),
      count(online.filter((x) => x.state === "busy").length, "busy"),
      count(data.helpers.length - online.length, "offline"),
    ].filter(Boolean).join(" · ");
    tiles.replaceChildren(
      tile("Ready", `${ready.length} of ${data.helpers.length}`, data.helpers.length ? notReady || "every helper is ready" : "no helper yet"),
      tile("This machine", `${data.here.stagesRunning} stage${data.here.stagesRunning === 1 ? "" : "s"} running`, `${gb(data.here.plannedMb)} of ${gb(data.here.budgetMb)} planned${data.here.maxParallelStages ? ` · at most ${data.here.maxParallelStages} at once` : ""}`),
      tile("Helper port", data.available ? (data.address ? data.address.replace(/^https:\/\//, "") : `port ${data.port}`) : "Off", data.available ? `certificate ${data.fingerprint.slice(0, 11)}…` : "see the ReviewBot log"));

    const callouts = [];
    if (!data.available) {
      callouts.push(h("div", { class: "callout bad" }, icon("alert"), h("div", {}, h("strong", {}, "The helper port did not start."), "Helpers cannot connect; the ReviewBot log says why.")));
    } else if (!data.helpers.length) {
      callouts.push(h("div", { class: "callout" }, h("div", { class: "stack-tight grow" },
        h("div", { class: "row" }, whereTag("this"), h("strong", {}, "Let helpers connect to this computer")),
        h("div", {}, "Why: Windows blocks other computers from reaching ReviewBot until its helper port is open to the network and allowed in the firewall. Once:"),
        runFile("let-helpers-connect.ps1", "in the deploy folder of ReviewBot on this computer"),
        h("div", { class: "muted small" }, ["It opens the helper port to your network (", h("code", {}, "deploy\\.env"), ", ReviewBot restarts) and adds one firewall rule: TCP ", String(data.publicPort || 8481), ", from your local network only. Undo: run it with ", h("code", {}, "-Remove"), "."]))));
    }
    if (!config.settings.helpers.enabled && data.helpers.length) callouts.push(h("div", { class: "callout warn" }, "Use helpers is off: every stage runs here, the helpers stay paired."));
    notice.replaceChildren(...callouts);
    notice.hidden = !callouts.length;

    anyUnknown = false;
    // replaceChildren, unlike h(), would show a null as the text "null".
    tableBody.replaceChildren(...[
      h("div", { class: "table-wrap" }, h("table", { class: "helpers-table" },
        h("thead", {}, h("tr", {}, ["Computer", "State", "Today", "Version", "Speed", "Limits", "Seen from", ""].map((t, i) => h("th", i === 2 ? { class: "today" } : {}, i === 7 ? h("span", { class: "sr-only" }, "Actions") : t)))),
        h("tbody", {}, data.here.cores ? hereRow() : null, data.helpers.map(row)))),
      busy ? busyLegend(anyUnknown) : null,
      data.helpers.length ? null : h("div", { class: "empty" }, "No helper yet. Add helper pairs another computer: it then runs some of the stages of a run, when that finishes sooner than here."),
    ].filter(Boolean));
    fillSettings();
  }

  live.helpers = (next) => show(next);
  live.config = (next) => {
    config = next;
    state.config = next;
    fillSettings();
  };
  // The Today column: again as stages start and end (at most every 20 s) and each minute for the clock.
  let busyAt = Date.now();
  const refreshBusy = async (force) => {
    if (!force && Date.now() - busyAt < 20_000) return false;
    busyAt = Date.now();
    const next = await api("GET", "/helpers/busy").catch(() => null);
    if (next) busy = next;
    return !!next;
  };
  // Bound to this render, not to the page name: leaving and coming back within the minute renders
  // the page anew, and this render's table is then no longer in the document.
  const busyTimer = setInterval(async () => {
    if (!tableBody.isConnected) return clearInterval(busyTimer);
    if (await refreshBusy(true) && tableBody.isConnected) show(data);
  }, 60_000);
  // The room of this machine changes as stages start and end.
  live.status = debounced(async () => {
    const [next] = await Promise.all([api("GET", "/helpers").catch(() => null), refreshBusy(false)]);
    if (next && currentPage() === "helpers") show(next);
  }, 500);

  main.append(
    pageHead("Helpers", "Other computers that run some of the stages. A stage goes to a helper only when it finishes there sooner than here; if a helper drops it, it runs again here.", h("div", { class: "actions" }, addButton)),
    notice,
    tiles,
    h("section", { class: "panel", "aria-labelledby": "helpers-h" },
      h("div", { class: "panel-head" }, h("h2", { id: "helpers-h" }, "Helpers"), h("span", { class: "muted small" }, "each runs this ReviewBot's version and updates itself")),
      tableBody,
      h("p", { class: "muted small" }, "External helpers get only repositories that allow them. A paused helper finishes what it runs and takes nothing new.")),
    h("section", { class: "panel", "aria-labelledby": "placing-h" },
      h("h2", { id: "placing-h" }, "Placing stages"),
      setting("Use helpers", "Off: every stage runs here, as before.", useInput),
      setting("Command stages here at once", "More wait for room here or go to a helper. Empty: no count, only the memory budget.", slotsInput),
      setting("Memory budget here", "A stage starts here only if its usual peak memory fits; keeps builds from being killed for lack of memory. Empty: 85% of the container's memory.", [memInput, h("span", { class: "muted" }, "GB")])));
  show(data);
}


/** A command to run, with a button that copies it. One with a <placeholder> to fill in first has no button: pasted as is, it would fail. */
function codeBlock(command) {
  if (/<[^>]+>/.test(command)) return h("pre", { class: "code-block" }, command);
  return h("div", { class: "code-copy" },
    h("pre", { class: "code-block" }, command),
    h("button", { type: "button", "aria-label": "Copy the command", onclick: () => act(() => copyText(command), "Command copied") }, "Copy"));
}

/** Which computer a step is for: "this" (the one this page is on) or "helper". */
function whereTag(which) {
  return which === "this" ? h("span", { class: "where-tag this" }, "On this computer") : h("span", { class: "where-tag helper" }, "On the helper computer");
}


/** How to run one of the scripts: from its folder, no path to type. `where`: where the file is. */
function runFile(name, where) {
  return h("ol", { class: "small install-steps" },
    h("li", {}, ["Find the file ", h("code", {}, name), ` ${where}.`]),
    h("li", {}, ["Right-click it → ", h("strong", {}, "Run with PowerShell"), ". It asks for administrator rights itself and shows each step."]),
    h("li", {}, "At the end the window waits for Enter, so you can read what it says."));
}


/** The Add helper dialog: this ReviewBot's address, then the helper key and how to use it on the helper computer. */
function addHelperDialog(current, onChange) {
  const dialog = h("dialog", { class: "confirm helper-dialog", "aria-label": "Add a helper" });
  const close = () => {
    clearInterval(timer);
    live.helpersDialog = null;
    if (live.helpers && before !== undefined) live.helpers = before;
    dialog.close();
    dialog.remove();
  };
  let timer = 0;
  const data = current();
  const known = new Set(data.helpers.map((x) => x.id));
  // The saved address, split into host and port (each machine may publish another port).
  // Before one is saved: the name this page was opened by (unless it is this machine only), and the published port.
  const saved = (() => {
    try {
      const u = new URL(data.address);
      return { host: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || "443" };
    } catch {
      const here = location.hostname.replace(/^\[|\]$/g, "");
      return { host: /^(localhost|127\.\d+\.\d+\.\d+|::1)$/i.test(here) ? "" : here, port: String(data.publicPort || 8481) };
    }
  })();
  const host = h("input", { class: "mono", value: saved.host, placeholder: "192.168.1.100", "aria-label": "This computer's address (IP or name)" });
  const portInput = h("input", { type: "number", min: "1", max: "65535", class: "w-num", value: saved.port, "aria-label": "This computer's helper port" });
  /** The address from the two fields; a pasted scheme, path or port (host:port, [v6]:port) is taken apart. "" when it is not an address. */
  const addressText = () => {
    let name = host.value.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
    const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(name);
    if (v6) {
      name = v6[1];
      if (v6[2]) portInput.value = v6[2];
    } else if ((name.match(/:/g) || []).length === 1) {
      const [n, p] = name.split(":");
      name = n;
      if (/^\d+$/.test(p)) portInput.value = p;
    }
    if (!name || !/^[A-Za-z0-9.:-]+$/.test(name)) return "";
    return `https://${name.includes(":") ? `[${name}]` : name}:${portInput.value || "8481"}`;
  };
  let where = "local";
  const memory = h("input", { type: "number", min: "2", max: "1024", value: "8", class: "w-num", "aria-label": "Memory at most on the helper computer (GB)" });
  const cpus = h("input", { type: "number", min: "1", max: "256", value: "4", class: "w-num", "aria-label": "CPU cores at most on the helper computer" });
  const body = h("div", { class: "stack" });
  const status = h("div", { class: "callout info", hidden: true });
  // What the address check found, when it was not this ReviewBot.
  const addressProblem = h("div", { class: "callout warn stack-tight", hidden: true });

  const first = () => body.replaceChildren(
    h("p", { class: "small" }, "Another computer — the helper — will run some of the stages for this ReviewBot. Make a helper key here, then use it on the helper computer."),
    h("div", { class: "stack-tight" }, h("strong", {}, "This computer (ReviewBot): the helper connects to it"),
      h("div", { class: "row nowrap" }, h("label", { class: "grow stack-tight" }, h("span", { class: "muted small" }, "This computer's address (IP or name)"), host), h("label", { class: "stack-tight" }, h("span", { class: "muted small" }, "This computer's helper port"), portInput)),
      h("span", { class: "muted small" }, "Asked once, then remembered. The port is the one ReviewBot publishes (REVIEWBOT_HELPER_HOST_PORT).")),
    segmented("Where is the helper computer?", where, (e) => (where = e.target.value), [["local", "In my network"], ["external", "Outside (a rented server)", "It then gets only repositories that allow external helpers"]]),
    addressProblem,
    h("div", { class: "row end" },
      h("button", { type: "button", class: "ghost", onclick: close }, "Cancel"),
      h("button", { type: "button", class: "primary", onclick: () => makeCode(false) }, "Make a helper key")));

  /** `anyway`: the owner saw the address check fail and goes on (a helper outside may reach what this computer cannot). */
  async function makeCode(anyway) {
    const addr = addressText();
    if (!addr) return toast("Enter this computer's address in your network", true);
    if (!/^\d+$/.test(portInput.value) || Number(portInput.value) < 1 || Number(portInput.value) > 65535) return toast("The port: a whole number from 1 to 65535", true);
    addressProblem.hidden = true;
    if (!anyway) {
      // The helper would wait for nothing at a wrong address: this ReviewBot knocks on it first.
      const check = await act(() => api("POST", "/helpers/check-address", { address: addr }));
      if (!check) return;
      if (check.result !== "ok") {
        const shown = addr.replace(/^https:\/\//, "");
        addressProblem.replaceChildren(
          h("strong", {}, check.result === "other" ? `Another program answers at ${shown}, not this ReviewBot.` : `Nothing answers at ${shown}.`),
          h("span", { class: "small" }, check.result === "other"
            ? "Check the address and the port: the helper would refuse it (another certificate)."
            : ["Either this is not this computer's address (", h("code", {}, "let-helpers-connect.ps1"), " lists them at its end), or the helper port is not open to the network yet (run ", h("code", {}, "let-helpers-connect.ps1"), " in the deploy folder). A helper with this key would wait for nothing."]),
          h("div", { class: "row" }, h("button", { type: "button", class: "small", onclick: () => makeCode(true) }, "Make the key anyway")));
        addressProblem.hidden = false;
        return;
      }
    }
    if (addr !== data.address) {
      const stored = await act(() => api("PUT", "/settings", { helpers: { address: addr } }));
      if (!stored) return;
      data.address = addr;
    }
    const code = await act(() => api("POST", "/helpers/codes", { external: where === "external" }));
    if (!code) return;
    if (!code.key) return toast("This computer's address is not saved: make the key again", true);
    showKey(code, addr);
  }

  /** `server`: the address saved with this key (what the downloaded script carries too). */
  function showKey(code, server) {
    const expires = Date.parse(code.expiresAt);
    const left = h("span", {});
    const tick = () => {
      const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
      left.textContent = s ? `expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "expired: make a new one";
    };
    tick();
    clearInterval(timer);
    timer = setInterval(tick, 1000);
    let tab = "windows";
    const tabBody = h("div", { class: "stack" });
    const tabs = h("div", { class: "seg", role: "tablist", "aria-label": "What the helper computer has" });
    // The Windows tab's download link and command follow the limits as they are typed; nothing else redraws
    // (a redraw on change took the focus, or the link between press and release).
    const limitsOk = () => /^\d+$/.test(memory.value) && Number(memory.value) >= 2 && /^\d+$/.test(cpus.value) && Number(cpus.value) >= 1;
    const downloadLink = h("a", { class: "button", download: "" }, "Download install-reviewbot.ps1 (the key is inside)");
    const limitsError = h("p", { class: "error-text small", hidden: true }, "Memory (GB, 2 or more) and CPU cores (1 or more): whole numbers.");
    const showLimits = () => {
      const ok = limitsOk();
      downloadLink.href = `/api/helpers/install?${new URLSearchParams({ code: code.code, memoryGb: memory.value, cpus: cpus.value })}`;
      downloadLink.hidden = !ok;
      limitsError.hidden = ok;
    };
    memory.oninput = showLimits;
    cpus.oninput = showLimits;
    showLimits();
    const drawTabs = () => {
      tabs.replaceChildren(...[["windows", "Windows, no ReviewBot yet"], ["running", "It runs ReviewBot already"], ["linux", "Linux or a server"]].map(([k, t]) =>
        h("button", { type: "button", role: "tab", "aria-selected": String(tab === k), class: tab === k ? "on" : "", onclick: () => { tab = k; drawTabs(); } }, t)));
      const pasteKey = (how) => [
        h("div", { class: "row" }, whereTag("helper"), h("strong", {}, "Make it a helper with the key")),
        h("p", { class: "small" }, how),
        h("ol", { class: "small install-steps" },
          h("li", {}, ["Open its admin UI (", h("code", {}, "http://127.0.0.1:8480"), " on that computer)."]),
          h("li", {}, "Settings → Work as a helper: paste the helper key and press Become a helper."),
          h("li", {}, "It restarts as a helper and shows up below within a minute."))];
      tabBody.replaceChildren(...(tab === "windows"
        ? [h("div", { class: "row" }, whereTag("helper"), h("strong", {}, "Install ReviewBot and make it a helper")),
           h("p", { class: "small" }, "Why: the helper computer needs Docker and ReviewBot; this file sets them up and joins this ReviewBot with the key. Download it here, copy it to the helper computer and run it there — not on this computer."),
           h("div", { class: "row" },
             h("label", { class: "row nowrap" }, "Memory at most on the helper computer", memory, h("span", { class: "muted" }, "GB")),
             h("label", { class: "row nowrap" }, "CPU cores", cpus)),
           h("p", { class: "muted small" }, "Limits, not a reservation: the helper uses memory only while it runs a stage and gives it back afterwards. About 3–4 GB per test shard."),
           h("div", { class: "row" }, downloadLink),
           limitsError,
           runFile("install-reviewbot.ps1", "on the helper computer, where you copied it"),
           h("p", { class: "muted small" }, "It shows each step: virtualization, WSL2 (a restart, then run it again), the limits in .wslconfig, Docker (Docker Desktop if it runs, else Docker Engine in WSL), ReviewBot at this version, and joining this computer."),
           h("p", { class: "muted small" }, ["At its end it asks when ReviewBot starts there (when Windows starts, at log on, or by hand)",
             ". To change it later: Start menu → ", h("strong", {}, "ReviewBot"), " on the helper computer. Run again on a helper of this ReviewBot, it keeps the pairing."])]
        : tab === "running"
          ? pasteKey("Why: a ReviewBot that runs there already only needs the key; it then checks no pull requests of its own (its settings stay).")
          : [...pasteKey(["Why: a helper is ReviewBot in helper mode. Install ReviewBot there as usual (the ", h("code", {}, "deploy"), " folder, ", h("code", {}, "docker compose up -d"), "), then:"]),
             h("p", { class: "muted small" }, ["Or set ", h("code", {}, "REVIEWBOT_HELPER_KEY"), " to the key in its compose environment before it starts."])]));
    };
    drawTabs();
    status.hidden = false;
    status.className = "callout info";
    status.replaceChildren(dot("running"), " Waiting for the helper computer to connect…");
    body.replaceChildren(
      h("div", { class: "helper-code" },
        h("div", { class: "grow" },
          h("div", { class: "muted small" }, ["Helper key · works once · ", left]),
          h("div", { class: "code mono helper-key" }, code.key),
          h("div", { class: "muted small" }, ["Carries this computer's address (", server.replace(/^https:\/\//, ""), "), its certificate and a one-time code: the helper talks only to this ReviewBot."])),
        h("button", { type: "button", class: "primary", onclick: () => act(() => copyText(code.key), "Helper key copied") }, "Copy key")),
      h("p", { class: "small" }, "Then, on the helper computer — pick what it has:"),
      tabs,
      tabBody,
      status,
      h("div", { class: "row end" },
        h("button", { type: "button", onclick: () => { status.hidden = true; first(); } }, "New key"),
        h("button", { type: "button", class: "primary", onclick: close }, "Done")));
  }

  // A helper that pairs while the dialog is open: said here.
  live.helpersDialog = (next) => {
    const added = next.helpers.find((x) => !known.has(x.id));
    if (!added) return;
    // Said once: a new key waits for the next new helper.
    known.add(added.id);
    status.className = "callout good";
    status.replaceChildren(icon("check"), h("div", {}, h("strong", {}, `${added.name} connected.`), added.connection === "online" ? " It reports and follows this ReviewBot's version." : ""));
  };
  const before = live.helpers;
  live.helpers = (next) => {
    if (before) before(next);
    else onChange(next);
    if (live.helpersDialog) live.helpersDialog(next);
  };

  dialog.append(h("div", { class: "confirm-box stack" }, h("h2", {}, "Add a helper"), body));
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  document.body.append(dialog);
  first();
  dialog.showModal();
}

// ---------- helper mode: this ReviewBot works as a helper of another one ----------

/** Whether this ReviewBot works as a helper. A failed ask is tried again and never read as "not a helper". */
async function loadHelperMode() {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      state.helperMode = await api("GET", "/helper-mode");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  // Still unknown (a server of an older version, or no answer): helper mode only once it answered.
  if (!state.helperMode) state.helperMode = { on: false, repos: 0, unknown: true };
  document.body.classList.toggle("helper-mode", !!state.helperMode.on);
}

const HELPER_MODE_STATE = { ready: "Ready", busy: "Busy", updating: "Updating", starting: "Starting" };

/** Waits for the restart into the other mode, then reloads the page. */
function afterModeSwitch(text) {
  showOverlay(text, "ReviewBot restarts in the other mode; this page reloads when it is back.");
  const started = Date.now();
  const poll = async () => {
    const back = await fetch("/healthz", { cache: "no-store" }).then((r) => r.ok).catch(() => false);
    // Down first (the restart), then up again; a slow restart still reloads after a while.
    if (back && Date.now() - started > 4000) return location.reload();
    setTimeout(poll, 1000);
  };
  setTimeout(poll, 1500);
}

async function leaveHelperModeAsk() {
  if (!(await askConfirm("Stop being a helper? This ReviewBot restarts and checks its own pull requests again; the main ReviewBot sees this helper go offline (remove it there).", "Stop being a helper"))) return;
  if (await act(() => api("DELETE", "/helper-mode"))) afterModeSwitch("Leaving helper mode…");
}

// ---------- helper mode: its places and its last days ----------

/** The places of this helper, in order: the stages running here, those the main computer is packing, then the free ones. */
function helperPlaces(m) {
  const running = [...(m.running || [])].sort((x, y) => x.startedAt - y.startedAt).map((r) => ({ kind: "running", ...r }));
  const coming = (m.coming || []).map((c) => ({ kind: "reserved", ...c }));
  const busy = [...running, ...coming];
  const free = Math.max(0, (m.capacity || 0) - busy.length);
  return [...busy, ...Array.from({ length: free }, () => ({ kind: "free" }))];
}

const placePip = (kind) => h("span", { class: `place-pip ${kind}`, "aria-hidden": "true" });

/** The Places tile: how many of its places are taken, a square each (running, reserved, free). */
function placesTile(m) {
  const places = helperPlaces(m);
  const running = places.filter((p) => p.kind === "running").length;
  const reserved = places.filter((p) => p.kind === "reserved").length;
  const free = places.filter((p) => p.kind === "free").length;
  return h("div", { class: "tile" },
    h("div", { class: "kicker" }, "Places"),
    h("div", { class: "places-line" },
      h("span", { class: "value" }, `${running + reserved} of ${m.capacity}`),
      h("span", { class: "place-pips" }, places.map((p) => placePip(p.kind)))),
    h("div", { class: "note" },
      h("span", { class: "run-text" }, `${running} running`), " · ",
      h("span", { class: "helper-text" }, `${reserved} reserved`), " · ",
      `${free} free`));
}

/** One row per place: what holds it, and since when. */
function placesPanel(m) {
  const places = helperPlaces(m);
  return h("section", { class: "panel", "aria-labelledby": "helper-places-h" },
    h("div", { class: "row panel-head" },
      h("h2", { id: "helper-places-h" }, "Places"),
      h("span", { class: "muted small grow" }, `${m.capacity} at once on this computer`)),
    h("div", { class: "places-list" }, places.map((p, i) =>
      h("div", { class: "places-row" },
        h("span", { class: "place-num" }, placePip(p.kind), h("span", { class: "muted small" }, String(i + 1))),
        p.kind === "free" ? h("span", { class: "muted" }, "free") : h("span", { class: "place-what" }, `${p.repo} #${p.number} · ${p.stage}`),
        p.kind === "running" ? h("span", { class: "run-text small" }, "running")
          : p.kind === "reserved" ? h("span", { class: "helper-text small" }, `reserved: main computer packs ${p.packing === "node_modules" ? "node_modules" : "the workspace"}`)
          : h("span", {}),
        p.kind === "free" ? h("span", {}) : h("span", { class: "muted small place-time" }, durationText(p.startedAt))))),
    places.some((p) => p.kind === "reserved")
      ? h("p", { class: "muted small" }, "Reserved: the main computer chose this helper and is packing the files; the stage starts here when they arrive.")
      : null);
}

/** 15 minutes a cell, 96 a day. */
const HELPER_CELL_MIN = 15;
const HELPER_DAYS = 7;
/** Stages listed under the days before "show all". */
const HELPER_LIST = 7;
const HELPER_OUTCOMES = {
  passed: ["passed", "ok-text"],
  failed: ["failed", "fail-text"],
  dropped: ["dropped: ran again on the main computer", "warn-text"],
  cancelled: ["cancelled", "muted"],
  running: ["running", "run-text"],
};
const hhmm = (t) => {
  const d = new Date(t);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const minutesText = (ms) => {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "<1 min";
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const busyText = (ms) => {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

/** How long [from, to) overlaps the intervals (each {from, to}), with the overlaps added up. */
const overlapSum = (list, from, to) => list.reduce((sum, x) => sum + Math.max(0, Math.min(to, x.to) - Math.max(from, x.from)), 0);
/** How long [from, to) is covered by at least one of the intervals. */
function coverage(list, from, to) {
  const parts = list.map((x) => [Math.max(from, x.from), Math.min(to, x.to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of parts) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/**
 * The helper's last days in the browser's own days: per day 96 cells of 15 minutes with the share of
 * its places busy (offline where it was not in touch with the main computer), the day's totals and its
 * stages. `act`: GET /helper-mode/activity, its times already in this browser's clock; `running`: the
 * stages running now.
 */
function helperDays(act, running, now) {
  const cap = Math.max(1, act.capacity || 1);
  const stages = [
    ...act.stages.map((e) => ({ ...e, from: e.startedAt, to: e.endedAt })),
    ...running.map((r) => ({ repo: r.repo, number: r.number, stage: r.stage, startedAt: r.startedAt, endedAt: now, outcome: "running", from: r.startedAt, to: now })),
  ];
  // In touch until now while the last report is recent; a running stage counts as in touch too.
  const online = act.online.map((o) => ({ from: o.from, to: o.to }));
  const last = online[online.length - 1];
  if (last && now - last.to <= 60_000) last.to = now;
  const days = [];
  const today = new Date(now);
  for (let i = 0; i < HELPER_DAYS; i++) {
    const y = today.getFullYear();
    const mo = today.getMonth();
    const d = today.getDate() - i;
    const dayStart = new Date(y, mo, d).getTime();
    const dayEnd = new Date(y, mo, d + 1).getTime();
    const cells = [];
    for (let k = 0; k < 96; k++) {
      const a = new Date(y, mo, d, 0, k * HELPER_CELL_MIN).getTime();
      const b = new Date(y, mo, d, 0, (k + 1) * HELPER_CELL_MIN).getTime();
      const when = `${hhmm(a)}–${hhmm(b)}`;
      if (a > now) {
        cells.push({ cls: "future", title: `${when} · later today` });
        continue;
      }
      const end = Math.min(b, now);
      const used = overlapSum(stages, a, end);
      const count = stages.filter((x) => x.from < b && x.to > a).length;
      const inTouch = Math.max(coverage(online, a, end), coverage(stages, a, end));
      const isNow = now >= a && now < b;
      if (!inTouch && !isNow) {
        cells.push({ cls: "offline", title: `${when} · offline` });
        continue;
      }
      const share = inTouch ? Math.min(1, used / (cap * inTouch)) : 0;
      const level = share <= 0 ? 0 : Math.min(4, 1 + Math.floor(share * 4));
      cells.push({
        cls: isNow ? "now" : `l${level}`,
        title: `${when} · ${Math.round(share * 100)}% of ${cap} place${cap === 1 ? "" : "s"} busy · ${count} stage${count === 1 ? "" : "s"}${isNow ? " · now" : ""}`,
      });
    }
    const until = Math.min(dayEnd, now);
    const inTouch = Math.max(coverage([...online, ...stages], dayStart, until), 0);
    const list = stages.filter((x) => x.startedAt >= dayStart && x.startedAt < dayEnd).sort((x, y) => y.startedAt - x.startedAt);
    days.push({
      date: new Date(dayStart),
      cells,
      busy: coverage(stages, dayStart, until),
      pct: inTouch ? Math.round((overlapSum(stages, dayStart, until) / (cap * inTouch)) * 100) : 0,
      stages: list,
      failed: list.filter((x) => x.outcome === "failed").length,
      dropped: list.filter((x) => x.outcome === "dropped").length,
    });
  }
  return days;
}

/**
 * The Activity panel: a row a day (today on top), a click picks the day whose stages are listed below.
 * It keeps its own element across the Overview's redraws, so a cell's tooltip and the focus stay put;
 * it draws again when its record comes, a stage starts or ends here, or a day is picked.
 */
function helperActivityPanel() {
  const el = h("section", { class: "panel", "aria-labelledby": "helper-activity-h" });
  const panel = { el, loadedAt: 0, act: null, running: [], pick: 0, all: false, sig: "" };
  const draw = () => {
    const act = panel.act;
    const focused = el.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    const head = h("div", { class: "row panel-head" },
      h("h2", { id: "helper-activity-h" }, "Activity"),
      h("span", { class: "muted small grow" }, "a row a day, today on top · click a day for its stages"));
    if (!act) {
      el.replaceChildren(head, h("div", { class: "empty" }, panel.loadedAt ? "This helper's record could not be read." : "Loading…"));
      return;
    }
    const now = Date.now();
    const days = helperDays(act, panel.running, now);
    const day = days[panel.pick] || days[0];
    const shown = panel.all ? day.stages : day.stages.slice(0, HELPER_LIST);
    const dayName = (d, i) => (i === 0 ? "Today" : d.toLocaleDateString("en-US", { weekday: "short", day: "numeric" }));
    el.replaceChildren(
      head,
      h("div", { class: "hdays" },
        days.map((d, i) => h("button", {
          type: "button",
          class: "hday",
          "aria-pressed": i === panel.pick ? "true" : "false",
          "aria-label": `${i === 0 ? "Today" : d.date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}: busy ${busyText(d.busy)}, ${d.stages.length} stage${d.stages.length === 1 ? "" : "s"}`,
          "data-focus": `day${i}`,
          onclick: () => {
            panel.pick = i;
            panel.all = false;
            draw();
          },
        },
        h("span", { class: `hday-name${i === 0 ? " today" : ""}` }, dayName(d.date, i)),
        h("span", { class: "hday-cells", "aria-hidden": "true" }, d.cells.map((c) => h("span", { class: `hcell ${c.cls}`, title: c.title }))),
        h("span", { class: "hday-sum" }, `${busyText(d.busy)} · ${d.stages.length} stage${d.stages.length === 1 ? "" : "s"}`))),
        h("div", { class: "hday-axis", "aria-hidden": "true" },
          h("span", { class: "hday-name" }),
          h("span", { class: "hday-hours mono" }, ["00", "03", "06", "09", "12", "15", "18", "21"].map((t) => h("span", {}, t))),
          h("span", { class: "hday-sum" }))),
      h("div", { class: "activity-legend" },
        h("span", {}, "15 minutes a cell, brighter = more places busy:"),
        h("span", { class: "hlegend" }, [0, 1, 2, 3, 4].map((l) => h("span", { class: `hcell l${l}` }))),
        h("span", {}, "idle → full"),
        h("span", { class: "activity-key" }, h("span", { class: "hcell offline hkey" }), "offline"),
        h("span", { class: "activity-key" }, h("span", { class: "hcell now hkey" }), "now")),
      h("div", { class: "hstages" },
        h("div", { class: "hstages-head" },
          h("h3", {}, panel.pick === 0 ? "Stages today" : `Stages on ${day.date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}`),
          h("span", { class: "muted small" }, `busy ${busyText(day.busy)} · ${day.pct}% of its places · ${day.stages.length} stage${day.stages.length === 1 ? "" : "s"} · ${day.failed} failed · ${day.dropped} dropped`)),
        shown.length
          ? shown.map((x) => {
              const [word, cls] = HELPER_OUTCOMES[x.outcome] || [x.outcome, "muted"];
              return h("div", { class: "hstage" },
                h("span", { class: "hstage-when mono" }, `${hhmm(x.startedAt)}–${x.outcome === "running" ? "now" : hhmm(x.endedAt)}`),
                h("span", { class: "hstage-what", title: x.repo }, `${x.repo.split("/").pop()} #${x.number} · ${x.stage}`),
                h("span", { class: "hstage-took muted" }, minutesText(x.endedAt - x.startedAt)),
                h("span", { class: `hstage-out ${cls}` }, word));
            })
          : h("div", { class: "empty" }, panel.pick === 0 ? "No stages here today yet." : "No stages here that day."),
        day.stages.length > HELPER_LIST
          ? h("div", { class: "hstages-more muted small" },
              panel.all ? "" : `and ${day.stages.length - HELPER_LIST} more that day · `,
              h("button", { type: "button", class: "link", "data-focus": "all", onclick: () => { panel.all = !panel.all; draw(); } }, panel.all ? "show fewer" : "show all"))
          : null));
    if (focused) el.querySelector(`[data-focus="${focused}"]`)?.focus();
  };
  panel.load = async () => {
    panel.loadedAt = Date.now();
    const data = await api("GET", "/helper-mode/activity").catch(() => null);
    if (data && Array.isArray(data.stages)) {
      // Its times in this browser's clock (the helper's clock may differ a little).
      const shift = Date.now() - data.now;
      panel.act = {
        capacity: data.capacity,
        stages: data.stages.map((e) => ({ ...e, startedAt: e.startedAt + shift, endedAt: e.endedAt + shift })),
        online: data.online.map((o) => ({ from: o.from + shift, to: o.to + shift })),
      };
    }
    draw();
  };
  panel.live = (m) => {
    panel.running = m.running || [];
    const sig = panel.running.map((r) => `${r.repo}#${r.number}:${r.stage}:${r.startedAt}`).join("|");
    if (sig === panel.sig) return;
    panel.sig = sig;
    // A stage ended here: the record has it now.
    if (panel.act) void panel.load();
    else draw();
  };
  draw();
  return panel;
}

/** The Overview of a ReviewBot in helper mode. */
function renderHelperOverview(main) {
  const body = h("div", { class: "stack" });
  main.append(pageHead("Overview", "This computer works as a helper"), body);
  const tile = (kicker, value, note) => h("div", { class: "tile" }, h("div", { class: "kicker" }, kicker), h("div", { class: "value" }, value), h("div", { class: "note" }, note));
  const activity = helperActivityPanel();
  const draw = (m) => {
    activity.live(m);
    const stateText = m.paused ? "Paused" : HELPER_MODE_STATE[m.state] || m.state;
    const mainHost = (() => { try { return new URL(m.server).hostname.replace(/^\[|\]$/g, ""); } catch { return ""; } })();
    body.replaceChildren(
      h("section", { class: `callout ${m.paired && !m.error ? "good" : "warn"} helper-banner` },
        dot(m.paired && !m.error ? "ok" : "running"),
        h("div", { class: "grow stack-tight" },
          h("strong", {}, "This computer is a helper"),
          h("span", {}, ["For ", h("span", { class: "mono" }, m.server), m.paired ? ` (helper ${m.id})` : "", ". It runs the stages that ReviewBot sends and follows its version."]),
          !m.paired ? h("span", { class: "small" }, m.error ? `Not joined yet: ${m.error}` : "Joining the main ReviewBot…") : m.error ? h("span", { class: "small" }, m.error) : null),
        h("button", { type: "button", onclick: leaveHelperModeAsk }, "Stop being a helper")),
      h("section", { class: "tiles", "aria-label": "The helper at a glance" },
        tile("State", stateText, m.state === "updating" ? `switching to ${m.wanted}` : m.paused ? "paused on the main computer" : `version ${m.version}`),
        placesTile(m),
        tile("Main computer", mainHost || "—", m.paired ? "joined" : "not joined yet")),
      placesPanel(m),
      activity.el,
      h("p", { class: "muted small" }, "Runs, Repositories and Helpers are hidden while this computer is a helper; its own settings and repositories are kept for when it stops."));
  };
  draw(state.helperMode);
  void activity.load();
  const timer = setInterval(async () => {
    if (!body.isConnected) return clearInterval(timer);
    // The record of the last days: every half minute (the running stages come with every answer).
    if (Date.now() - activity.loadedAt >= 30_000) void activity.load();
    const m = await api("GET", "/helper-mode").catch(() => null);
    if (!m || !body.isConnected) return;
    state.helperMode = m;
    if (!m.on) return location.reload();
    draw(m);
  }, 3000);
}

/** Settings → Work as a helper. */
function helperModeSection() {
  const m = state.helperMode || { on: false, repos: 0 };
  const section = h("section", { class: "panel", id: "s-helper", "aria-labelledby": "helper-mode-h" });
  if (m.unknown) {
    section.append(h("h2", { id: "helper-mode-h" }, "Work as a helper"), h("p", { class: "muted small" }, "Whether this ReviewBot works as a helper could not be read: reload the page."));
    return section;
  }
  if (m.on) {
    section.append(
      h("h2", { id: "helper-mode-h" }, "Work as a helper"),
      h("p", { class: "small" }, ["On: this ReviewBot runs the stages of ", h("span", { class: "mono" }, m.server), " and checks no pull requests of its own."]),
      h("div", { class: "row end" }, h("button", { type: "button", onclick: leaveHelperModeAsk }, "Stop being a helper")));
    return section;
  }
  const key = h("input", { class: "mono", placeholder: "rbh1.…", "aria-label": "Helper key", autocomplete: "off", spellcheck: "false" });
  const preview = h("div", { class: "muted small" });
  key.addEventListener("input", () => {
    preview.textContent = key.value.trim() && !key.value.trim().startsWith("rbh1.") ? "A helper key starts with rbh1." : "";
  });
  const button = h("button", { type: "button", class: "primary", onclick: async () => {
    if (!key.value.trim()) return toast("Paste the helper key first", true);
    if (m.repos && !(await askConfirm(`This ReviewBot has ${m.repos} repositor${m.repos === 1 ? "y" : "ies"}. They stay configured but are not checked while it works as a helper. Become a helper?`, "Become a helper"))) return;
    button.disabled = true;
    const done = await act(() => api("POST", "/helper-mode", { key: key.value.trim() }));
    button.disabled = false;
    if (done) afterModeSwitch(`Joining ${done.server.replace(/^https:\/\//, "")}…`);
  } }, "Become a helper");
  section.append(
    h("div", { class: "row" }, h("h2", { id: "helper-mode-h", class: "grow" }, "Work as a helper"), h("span", { class: "muted small" }, "off: this ReviewBot checks its own pull requests")),
    h("p", { class: "small" }, "Why: lend this computer's CPU to another ReviewBot. This one then stops checking pull requests of its own and runs the stages the other one sends; it follows that ReviewBot's version by itself."),
    h("label", { class: "stack-tight" }, h("span", { class: "muted small" }, "Helper key (from the main computer: Helpers → Add helper)"), key),
    preview,
    ...(m.repos ? [h("div", { class: "callout warn small" }, `This ReviewBot has ${m.repos} repositor${m.repos === 1 ? "y" : "ies"}. They stay configured but are not checked while it works as a helper.`)] : []),
    h("div", { class: "row end" }, button));
  return section;
}

boot();
