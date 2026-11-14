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

setInterval(() => {
  for (const el of document.querySelectorAll("[data-ago]")) el.textContent = ago(Number(el.dataset.ago));
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = duration(Number(el.dataset.since));
}, 15000);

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
  details.append(
    // A menu with a visible label (options.summary) needs no aria-label; the ⋯ icon does.
    options.summary ? h("summary", {}, options.summary) : h("summary", { "aria-label": labelText, title: labelText }, icon("more")),
    h("div", { class: "menu-list", role: "menu", "aria-label": labelText }, items.filter(Boolean).map((item) =>
      h("button", { type: "button", role: "menuitem", class: item.danger ? "danger" : null, disabled: item.disabled, onclick: () => { details.open = false; item.onclick(); } },
        item.hint ? [h("span", {}, item.text), h("span", { class: "menu-hint" }, item.hint)] : item.text))));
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
  state.session = await request("/api/session").then((r) => r.json());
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
  start();
}

/** `note`: why the sign-in is asked for again (after an update). */
function showLogin(note) {
  stopEvents();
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
              start();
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
  await Promise.all([loadStatus(), loadConfig()]);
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
  const hash = decodeURIComponent(location.hash || "");
  el.replaceChildren(...state.config.repos.map((r) => {
    const active = hash.toLowerCase() === `#/repos/${r.repo}`.toLowerCase();
    return h("a", { href: `#/repos/${r.repo}`, class: active ? "active" : null, "aria-current": active ? "page" : null, title: r.repo }, r.repo.split("/").pop());
  }));
}

function startEvents(reconnect = false) {
  stopEvents();
  const es = new EventSource("/api/events");
  state.events = es;
  let opened = reconnect;
  es.onopen = () => {
    setConn(true);
    // A reconnect may reach a ReviewBot that was updated meanwhile.
    if (opened) checkVersionAfterReconnect();
    opened = true;
  };
  es.onerror = () => {
    setConn(false);
    connectionLost();
    // The browser reconnects by itself after a dropped connection, but gives up for good after an
    // error answer (a proxy's 502 while ReviewBot restarts): then this page starts over.
    if (es.readyState === EventSource.CLOSED) {
      setTimeout(() => {
        if (state.events === es) startEvents(true);
      }, 3000);
      checkVersionAfterReconnect();
    }
  };
  es.addEventListener("status", (e) => {
    const before = state.status;
    state.status = JSON.parse(e.data);
    holdFinished(before, state.status);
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
  es.addEventListener("log", (e) => {
    const entry = JSON.parse(e.data);
    const view = state.logView;
    if (view && view.runId === entry.runId && view.stream === entry.stream) appendLog(view, entry.text);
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
const restart = { requested: false, active: false, down: false, misses: 0, target: "", since: 0, timer: 0, reloading: false };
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
  Object.assign(restart, { requested: false, active: false, down: false, misses: 0, target: "", since: 0, timer: 0 });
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
const UPDATE_FAILED = { text: "The update failed and the previous version runs again: see Updates", error: true };

/** Takes every state the updater reports: the coming switch covers the page and starts watching. */
function watchUpdate(u) {
  const s = u && u.status;
  if (restart.reloading || !u) return;
  // Only a switch the updater still reports on: a status left at "updating" by an updater that went
  // silent would otherwise cover every page, Updates (which explains it) included.
  if (s && s.state === "updating" && u.connection === "online") {
    restart.active = true;
    restart.target = imageText(s.latest);
    startPolling();
    if (!restart.down) showOverlay(`Updating ReviewBot to ${restart.target}`, `${s.step ? `${capital(s.step)}. ` : ""}This page reloads by itself once the new version answers.`);
    return;
  }
  if (restart.active) {
    // The switch ended while ReviewBot kept answering: a restart faster than the poll (another
    // version answers), or a failure before ReviewBot was stopped (the same one).
    if (!restart.down) {
      serverVersion().then((version) => {
        if (!version || restart.down || restart.reloading) return;
        if (version !== state.session.version) return reloadPage(updatedTo(version));
        stopRestart();
        toast(`${UPDATE_FAILED.text}.`, true);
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
    slow ? [h("button", { type: "button", class: "small ghost", onclick: stopRestart }, "Stop waiting")] : []);
    return;
  }
  restart.misses = 0;
  if (version !== state.session.version) return reloadPage(updatedTo(version));
  // Still the old process, before the updater stopped it.
  if (restart.active && !restart.down) return;
  // The previous version is back: the update was rolled back.
  if (restart.active) return reloadPage(UPDATE_FAILED);
  // It answers again (or never stopped): a dropped connection, not an update.
  const wasDown = restart.down;
  stopRestart();
  if (wasDown) toast("ReviewBot answers again.");
}

// Bursts of events (a stage finishing posts several) cause one reload, not many.
const refreshRecent = debounced(() => loadRecent(), 500);
const refreshStats = debounced(() => loadStats(), 500);
const refreshHistory = debounced(() => live.history && live.history(), 800);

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

/** Live output for the shown log. With Follow on (or already at the bottom) it stays scrolled down. */
function appendLog(view, text) {
  const el = view.el;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  view.text += text;
  // Keeps the page fast during long runs.
  if (view.text.length > 400000) view.text = view.text.slice(-300000);
  if (view.errorsOnly || el.textContent.length > 400000) el.textContent = logText(view);
  else el.append(document.createTextNode(text));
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
  return "dashboard";
}

function route() {
  if (!state.session || !state.session.authenticated) return;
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
  const hash = decodeURIComponent(location.hash || "#/");
  if (page === "dashboard") renderDashboard(main);
  else if (page === "history") renderHistory(main);
  else if (page === "run") renderRun(main, hash.slice("#/runs/".length));
  else if (page === "repos") renderRepos(main);
  else if (page === "repo") renderRepo(main, hash.slice("#/repos/".length));
  else if (page === "settings") renderSettings(main);
  else if (page === "updates") renderUpdates(main);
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
        h("section", { class: "panel", id: "recent" }),
        h("section", { class: "panel", id: "repos-mini" })))
  );
  renderDashboardParts();
  loadRecent();
  loadStats();
}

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
              h("a", { href: `#/runs/${r.id}` }, `${r.repo.split("/").pop()}#${r.number}`),
              r.title ? h("div", { class: "title" }, r.title) : null,
              h("div", { class: "meta" }, h("span", { class: "mono" }, short(r.sha)), " · ", agoText(r.startedAt), " · ", r.finishedAt ? duration(r.startedAt, r.finishedAt) : durationText(r.startedAt))),
            runBadge(r))))
      : h("div", { class: "empty" }, "No runs yet.")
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
      h("div", { class: "row" }, badge(held && run ? run.status : "running"), h("span", { class: "muted small" }, `${job.reason}${run ? ` · started ${ago(run.startedAt)}` : ""}`)),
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
function stageChips(repo, s) {
  const cfg = stageConfig(repo, s.id);
  const chips = [chip(s.mode, s.mode)];
  if (s.kind === "command") {
    const steps = s.steps ? s.steps.length : cfg && cfg.steps ? cfg.steps.length : 0;
    const repoCfg = state.config && state.config.repos.find((x) => x.repo === repo);
    const own = cfg && repoCfg ? (repoCfg.databases || []).filter((d) => dbMode(cfg, d.id) === "own").map((d) => d.id) : [];
    if (own.length) chips.push(chip(`own ${own.join(", ")}`));
    if (cfg && cfg.workspace === "own") chips.push(chip("own checkout"));
    else if (steps) chips.push(chip(`${steps} step${steps === 1 ? "" : "s"}`));
  } else {
    const provider = stageProviderOf(cfg);
    chips.push(chip((cfg && cfg.model) || (provider ? provider.model : "AI")));
  }
  return chips;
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
function databasesLane(run, pct, t0, onSelect, selected) {
  const d = run.databases;
  const ids = d.names.map((n) => n.split(/_pr\d+_/).pop());
  const bars = [];
  const made = d.finishedAt || Date.now();
  const from = pct(d.startedAt - t0);
  const to = pct(made - t0);
  if (d.state === "success") bars.push(bar("success", from, to, "✓", duration(d.startedAt, d.finishedAt), `Made in ${duration(d.startedAt, d.finishedAt)}`));
  else if (d.state === "error") bars.push(bar("error", from, to, "✕", "not made"));
  else bars.push(bar(d.state, from, to, null, d.description));
  if (d.dropStartedAt) {
    const end = d.dropFinishedAt || Date.now();
    bars.push(d.dropFinishedAt
      ? bar("success", pct(d.dropStartedAt - t0), pct(end - t0), "✓", "dropped", "Dropped")
      : bar("running", pct(d.dropStartedAt - t0), pct(end - t0), null, "dropping"));
  } else if (run.status === "running" && d.state === "success") {
    // In the slot the timeline keeps for it after now (DROP_SLOT).
    bars.push(h("span", { class: "bar pending end", style: { left: pct(Date.now() - t0), right: "0" }, title: "Dropped after the last stage" }, h("span", { class: "bar-text" }, "drop")));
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

/** The stages of a run on one time axis: async stages overlap, a sync stage starts after the ones above it. */
function timeline(run, onSelect, selected) {
  const t0 = run.startedAt;
  const d = run.databases;
  // The databases are dropped after the run finished: until they are, the timeline goes on to now.
  const drops = d && (d.dropStartedAt || (run.status === "running" && d.state === "success"));
  const dropping = drops && !d.dropFinishedAt;
  const end = dropping || !run.finishedAt ? Date.now() : Math.max(run.finishedAt, (d && d.dropFinishedAt) || 0);
  // The drop comes last: the stages end before the last DROP_SLOT of the axis, the drop takes it.
  const stagesEnd = d && d.dropStartedAt ? d.dropStartedAt : end;
  const total = drops
    ? Math.max(60000 / (1 - DROP_SLOT), (stagesEnd - t0) / (1 - DROP_SLOT), end - t0)
    : Math.max(60000, end - t0);
  const pct = (ms) => `${Math.max(0, Math.min(100, (ms / total) * 100))}%`;
  const axis = [0, 1, 2, 3, 4].map((i) => h("span", {}, i === 0 ? "0s" : duration(t0, t0 + (total * i) / 4)));
  const dbLane = run.databases ? databasesLane(run, pct, t0, onSelect, selected) : [];
  const lanes = run.stages.map((s, index) => {
    let line;
    // An incremental retry's first part (the batches that failed last time): a bar of its own, closed
    // before the rest of the review opens the next one.
    const first = s.firstPart
      ? bar("success", pct(s.firstPart.startedAt - t0), pct(s.firstPart.finishedAt - t0), "✓", `${s.firstPart.batches} batches (retry)`,
          `The ${s.firstPart.batches} batches that failed last time pass · ${duration(s.firstPart.startedAt, s.firstPart.finishedAt)}`)
      : null;
    if (first && !s.startedAt) {
      // Between the parts: the rest starts with the other stages.
      const from = pct(s.firstPart.finishedAt - t0);
      line = [first, h("span", { class: `bar ${s.state}`, style: { left: from, right: "0" }, title: s.description }, h("span", { class: "bar-text" }, s.state === "pending" ? "other batches next" : label(s.state)))];
    } else if (s.startedAt) {
      const stop = s.finishedAt || Date.now();
      const icon = s.state === "success" ? "✓" : s.state === "failure" || s.state === "error" ? "✕" : null;
      // Pending after a start: a review between its failing batches and the others (incremental retry),
      // drawn as the one stage it is, going on.
      const between = s.state === "pending";
      const full = s.state === "running" || (between && s.review) ? runningText(s) : between ? s.description : `${label(s.state)} · ${duration(s.startedAt, stop)}`;
      line = [first, bar(between ? "running" : s.state, pct(s.startedAt - t0), pct(stop - t0), icon, barText(s), full)];
    } else {
      // A pending stage waits for the step right before its own (a sync stage, or an async group).
      const groups = flowGroups(run.stages.map((x) => ({ ...x, enabled: true })));
      const g = groups.findIndex((group) => group.some((x) => x.id === s.id));
      const before = g > 0 ? groups[g - 1].map((x) => x.name) : [];
      const text = s.state === "pending" ? (before.length ? `waits for ${before.join(" + ")}` : "waiting") : label(s.state);
      line = h("span", { class: `bar ${s.state}`, style: { left: "0%", right: "0" } }, h("span", { class: "bar-text" }, text));
    }
    const pick = () => onSelect(s.id);
    return [
      h("button", { type: "button", class: `lane-label${selected === s.id ? " selected" : ""}`, onclick: pick, title: s.description },
        h("strong", {}, s.name),
        h("span", { class: "chips" }, stageChips(run.repo, s))),
      h("button", { type: "button", class: `lane${selected === s.id ? " selected" : ""}`, onclick: pick, title: s.description, "aria-label": `${s.name}: ${label(s.state)}. Show its log.` }, line),
    ];
  });
  const el = h("div", { class: "timeline" }, h("span", {}), h("div", { class: "axis", "aria-hidden": "true" }, axis), dbLane, lanes);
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

function renderLiveTabs(run) {
  const tabs = document.getElementById("live-tabs");
  if (!tabs) return;
  tabs.replaceChildren(...["job", ...run.stages.map((s) => s.id)].map((id) => {
    const stage = run.stages.find((s) => s.id === id);
    return h("button", { type: "button", class: `tab${state.selectedStream === id ? " active" : ""}`, onclick: () => selectLiveStream(run, id) },
      stage ? dot(stage.state) : null, id);
  }));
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

function renderQueue() {
  const status = state.status;
  const queue = document.getElementById("queue-list");
  if (!status || !queue) return;
  document.getElementById("queue-count").textContent = String(status.waiting.length);
  queue.replaceChildren(
    status.waiting.length
      ? h("ol", { class: "list" }, status.waiting.map((j, i) =>
          h("li", {},
            h("span", { class: "mono muted" }, String(i + 1)),
            h("div", { class: "grow" },
              external(prUrl(j.repo, j.number), `${j.repo.split("/").pop()}#${j.number}`),
              j.title ? h("div", { class: "title" }, j.title) : null,
              h("div", { class: "meta" }, h("span", { class: "mono" }, short(j.sha)), ` · ${j.reason} · queued `, agoText(j.queuedAt))),
            h("button", { class: "small danger", "aria-label": `Remove ${j.repo}#${j.number} from the queue`, onclick: () => cancelPr(j.repo, j.number) }, "Remove"))))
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

async function showLog(pre, runId, stream, errorsOnly) {
  const view = { runId, stream, el: pre, text: "", errorsOnly: !!errorsOnly };
  state.logView = view;
  pre.textContent = "Loading…";
  const data = await act(() => api("GET", `/runs/${encodeURIComponent(runId)}/logs/${encodeURIComponent(stream)}?bytes=262144`));
  if (state.logView !== view) return;
  view.text = data ? (data.truncated ? "… (earlier output cut; download the full log)\n" : "") + data.text : "";
  pre.textContent = data && data.text ? logText(view) : "No output yet.";
  pre.scrollTop = pre.scrollHeight;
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
  const run = await act(() => api("GET", `/runs/${encodeURIComponent(id)}`));
  if (!run) return main.append(h("div", { class: "panel" }, "Run not found."));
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
        h("div", { class: "log-head" }, tabs, h("span", { class: "spacer" }), h("label", { class: "check small" }, errorsOnly, "Errors only"), download), pre))
  );
  renderRunStages.select = select;
  const active = run.stages.find((s) => s.state === "running");
  const failed = run.stages.find((s) => s.state === "failure" || s.state === "error");
  select(active ? active.id : failed ? failed.id : "job");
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
  return h("div", { class: "review-detail" }, rows);
}

/** How long a stage took; an incremental retry's review in its two parts: "12s + 1m 3s". */
function stageTook(s) {
  const part = s.firstPart ? duration(s.firstPart.startedAt, s.firstPart.finishedAt) : "";
  const rest = s.startedAt ? duration(s.startedAt, s.finishedAt) : "";
  return [part, rest].filter(Boolean).join(" + ");
}

function renderRunStages(run) {
  const el = document.getElementById("run-stages");
  if (!el) return;
  const selected = renderRunStages.selected;
  const pick = (id) => renderRunStages.select && renderRunStages.select(id);
  el.replaceChildren(...run.stages.map((s) =>
    h("div", { class: `stage-card ${s.state}${selected === s.id ? " selected" : ""}` },
      h("button", { type: "button", class: "head", onclick: () => pick(s.id), "aria-label": `${s.name}: ${label(s.state)}. Show its log.` },
        dot(s.state), h("strong", {}, s.name), chip(s.mode, s.mode), h("span", { class: "mono muted" }, stageTook(s))),
      h("div", { class: "desc" }, s.description || label(s.state)),
      s.steps && s.steps.length
        ? h("ol", { class: "steps" }, s.steps.map((st) => h("li", { class: st.state },
            stepIcon(st.state), h("span", { class: "grow" }, st.name), h("span", { class: "mono muted" }, st.startedAt ? duration(st.startedAt, st.finishedAt) : ""))))
        : null,
      s.review ? reviewDetail(run, s.review) : null)));
  const tabs = document.getElementById("run-tabs");
  if (tabs) {
    tabs.replaceChildren(...["job", ...run.stages.map((s) => s.id)].map((id) => {
      const stage = run.stages.find((s) => s.id === id);
      return h("button", { type: "button", class: `tab${selected === id ? " active" : ""}`, "aria-pressed": String(selected === id), onclick: () => pick(id) }, stage ? dot(stage.state) : null, id);
    }));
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
                h("a", { href: `#/runs/${r.id}` }, `${r.repo.split("/").pop()}#${r.number}`),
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

/** The steps a pull request goes through: neighbouring async stages run together, a sync stage runs alone. */
function flowGroups(stages) {
  const groups = [];
  let previous = null;
  for (const s of stages.filter((x) => x.enabled)) {
    if (s.mode === "async" && previous === "async") groups[groups.length - 1].push(s);
    else groups.push([s]);
    previous = s.mode;
  }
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
  return { id, mode: "sync", enabled: true, kind: "command", workspace: "shared", steps: [{ name: "Install", run: "npm ci", timeoutMinutes: 15, env: {} }] };
}

const isReviewKind = (kind) => kind === "ai-review";

/** The AI provider a review stage uses: its own, or the default one. */
function stageProviderOf(stage) {
  const settings = state.config ? state.config.settings : null;
  if (!settings) return null;
  const id = (stage && stage.provider) || settings.defaultAiProvider;
  return settings.aiProviders.find((p) => p.id === id) || null;
}

function newReviewStage(id) {
  const defaults = state.config.repos.flatMap((r) => r.stages).find((s) => isReviewKind(s.kind));
  return {
    id, mode: "async", enabled: true, kind: "ai-review", provider: "", model: "", batchLines: 1500, timeoutMinutes: 40, lockfileCheck: true,
    skip: ["^package-lock\\.json$", "\\.snap$"],
    instructions: defaults ? defaults.instructions : "Read the repository's own standards first when they exist: CLAUDE.md, AGENTS.md, CONTRIBUTING.md and .claude/rules/.",
  };
}

/**
 * Same rule as the server: two command stages in one async group share the worktree, or the database
 * (the repository's databases when there are any; else the repository env).
 */
function risks(stages, databases = []) {
  const list = stages.filter((s) => s.enabled);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      let overlap = true;
      for (let k = i; k <= j; k++) if (list[k].mode === "sync") overlap = false;
      if (!overlap || list[i].kind !== "command" || list[j].kind !== "command") continue;
      const a = list[i];
      const b = list[j];
      const tree = a.workspace === "shared" && b.workspace === "shared";
      const sharedDb = databases.filter((d) => dbMode(a, d.id) === "run" && dbMode(b, d.id) === "run").map((d) => d.id);
      const data = !databases.length || sharedDb.length > 0;
      if (!tree && !data) continue;
      const db = databases.length ? `the database${sharedDb.length > 1 ? "s" : ""} ${sharedDb.join(", ")}` : "the database";
      const shared = tree && data ? `the worktree and ${db}` : tree ? "the worktree" : databases.length ? db : "the database (same repository env)";
      out.push(`${list[i].id} and ${list[j].id} can run at the same time and share ${shared}`);
    }
  }
  return out;
}

const REPO_FIELDS = { enabled: "enabled", merge: "auto-merge", baseBranch: "base branch", mergeMethod: "merge method", doNotMergeLabel: "never-merge label", postReport: "PR report", incrementalRetries: "incremental retries" };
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
  main.addEventListener("focusout", () => setTimeout(() => {
    if (waiting && !editing() && live.config) {
      const next = waiting;
      waiting = null;
      if (!jsonError && same(draft, original)) takeVersion(next);
      else live.config(state.config);
    }
  }, 0));
  live.ai = () => { if (container.isConnected && !editing()) render(); };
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

  const moveStage = (from, to) => {
    if (from === to || from < 0 || to < 0 || from >= draft.stages.length || to >= draft.stages.length) return;
    const [stage] = draft.stages.splice(from, 1);
    draft.stages.splice(to, 0, stage);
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
            "After a failed run, check first only what failed, and the rest once that passes")),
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

  const pipeline = () => {
    const groups = flowGroups(draft.stages);
    // Each stage in the diagram opens its editor below.
    const dbs = draft.databases || [];
    const node = (s) => {
      const own = dbs.filter((d) => dbMode(s, d.id) === "own").map((d) => d.id);
      return h("button", { type: "button", class: `node${s.mode === "sync" ? " gate-node" : ""}`, "aria-label": `Open stage ${s.name || s.id} (${s.mode})`, title: "Open this stage below", onclick: () => showStage(s) },
        h("div", { class: "head" }, h("strong", {}, s.name || s.id), chip(s.mode === "sync" ? "sync · gate" : s.mode, s.mode)),
        h("div", { class: "status-id" }, `reviewbot/${s.id}`),
        own.length ? h("div", { class: "own-db" }, `own: ${own.join(", ")}`) : null);
    };
    // The run's databases: made before the first stage, dropped after the last.
    const runDbs = dbs.filter((d) => draft.stages.some((s) => s.enabled && dbMode(s, d.id) === "run")).map((d) => d.id);
    const dbNode = (text) => h("div", { class: "node db-node" }, h("div", { class: "kicker" }, "Databases"), h("div", { class: "small" }, text));
    const arrow = () => h("span", { class: "arrow", "aria-hidden": "true" }, icon("arrow"));
    const flow = [h("div", { class: "node" }, h("div", { class: "kicker" }, "Trigger"), h("div", { class: "small" }, "PR opened or pushed"))];
    if (runDbs.length) flow.push(arrow(), dbNode(`create ${runDbs.join(", ")}`));
    for (const g of groups) flow.push(arrow(), g.length === 1 ? node(g[0]) : h("div", { class: "group" }, h("div", { class: "kicker" }, "in parallel"), g.map(node)));
    if (runDbs.length) flow.push(arrow(), dbNode("drop, also after a failure"));
    flow.push(arrow(), h("div", { class: "node merge" }, h("div", { class: "kicker" }, draft.merge ? "Merge" : "Report"), h("div", { class: "small" }, draft.merge ? "if every stage passed" : "statuses only")));
    const disabled = draft.stages.filter((s) => !s.enabled).length;
    const stageRisks = risks(draft.stages, draft.databases || []);
    return h("div", { class: "stack" },
      h("section", { class: "panel", "aria-labelledby": "flow-h" },
        h("div", { class: "panel-head" }, h("h2", { id: "flow-h" }, "How a pull request flows"),
          h("span", { class: "muted small" }, `After a failure: ${state.config.settings.onFailure === "cancel" ? "cancel running stages" : "let running stages finish"} (Settings)`)),
        snakeFlow(h("div", { class: "flow" }, flow)),
        h("p", { class: "muted small" },
          "Stages run top to bottom. Neighbouring ", h("strong", {}, "async"), " stages run in parallel. A ",
          h("strong", {}, "sync"), " stage runs alone: it waits until every stage above it succeeded, and the stages below it wait for it. After the first failure nothing new starts.",
          runDbs.length ? " The databases are made before the first stage and dropped after the last." : "",
          disabled ? ` ${disabled} disabled stage${disabled > 1 ? "s are" : " is"} not shown.` : "")),
      stageRisks.map((r) => h("div", { class: "warn" }, "⚠ ", r, (draft.databases || []).length
        ? ". Give one of them workspace “own” and its own database (in its editor below), or make the later one sync."
        : ". Give one of them workspace “own” and its own database (Databases below, or a DATABASE_URL with ${REVIEWBOT_STAGE}), or make the later one sync.")),
      databasesPanel(),
      h("div", { class: "panel-head stages-head" },
        h("h2", {}, "Stages ", h("span", { class: "muted" }, String(draft.stages.length))),
        h("div", { class: "row" },
          h("button", { class: "small", onclick: () => { const s = newCommandStage(uniqueId("checks")); draft.stages.push(s); open.add(s); render(); } }, "+ Command stage"),
          addReviewMenu())),
      draft.stages.length ? draft.stages.map((s, i) => stageEditor(s, i)) : h("div", { class: "panel empty" }, "No stages: nothing will merge."));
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
            hint: `${p.model}${p.id === ai.defaultProvider ? " · default" : ""}`,
            onclick: () => {
              const stage = { ...newReviewStage(uniqueId(`${p.id.slice(0, 30)}-review`)), provider: p.id, name: `${p.name} review` };
              draft.stages.push(stage);
              open.add(stage);
              render();
            },
          }))
        : [{ text: "No AI provider is set up: open Settings", onclick: () => { location.hash = "#/settings"; } }];
    return menu("Add an AI review stage", items, { summary: "+ AI review", className: "add-menu" });
  };

  /** What a collapsed stage does, in chips. */
  const summary = (s) => {
    if (s.kind === "command") {
      const own = (draft.databases || []).filter((d) => dbMode(s, d.id) === "own").map((d) => d.id);
      return [chip(s.workspace === "own" ? "own checkout" : "shared worktree"), own.length ? chip(`own ${own.join(", ")}`) : null, chip(`${s.steps.length} step${s.steps.length === 1 ? "" : "s"}`)];
    }
    const extras = s.lockfileCheck ? "lockfile check" : "";
    const provider = stageProviderOf(s);
    return [chip(`${provider ? provider.name : "?"} · ${s.model || (provider ? provider.model : "")} · ${s.batchLines} lines/batch`), h("span", { class: "muted small" }, extras)];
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
      chip(s.kind), chip(s.mode, s.mode),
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
      h("label", {}, "Id (status reviewbot/<id>)", h("input", { value: s.id, class: "mono", onchange: set("id", (t) => t.value.trim()) })),
      h("label", {}, "Name", h("input", { value: s.name || "", onchange: set("name", (t) => t.value.trim() || undefined) })),
      segmented("Mode", s.mode, set("mode"), [
        ["async", "async", "Runs in parallel with the neighbouring async stages"],
        ["sync", "sync", "Runs alone, after every stage above it succeeded"],
      ]),
      s.kind === "command"
        ? segmented("Workspace", s.workspace, set("workspace"), [
            ["shared", "shared", "The job's test-merge worktree, shared with other stages"],
            ["own", "own checkout", "A separate checkout of the same commit"],
          ])
        : null,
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
            h("option", { value: "", selected: !s.provider }, `Default (${(state.config.settings.aiProviders.find((p) => p.id === state.config.settings.defaultAiProvider) || {}).name || "none"})`),
            state.config.settings.aiProviders.map((p) => h("option", { value: p.id, selected: s.provider === p.id }, p.name)))),
          h("label", {}, "Model (empty: the provider's)", h("input", { value: s.model, placeholder: (stageProviderOf(s) || {}).model || "", onchange: set("model", (t) => t.value.trim()) })),
          h("label", {}, "Diff lines per batch", h("input", { type: "number", value: s.batchLines, onchange: set("batchLines", (t) => Number(t.value)) })),
          h("label", {}, "Timeout per model run (min)", h("input", { type: "number", value: s.timeoutMinutes, onchange: set("timeoutMinutes", (t) => Number(t.value)) })),
          h("label", { class: "check" }, switchInput({ checked: s.lockfileCheck, onchange: set("lockfileCheck", (t) => t.checked) }), "Lockfile registry check")),
        h("label", {}, "Files not read line by line (one regular expression per line)",
          h("textarea", { rows: 3, onchange: set("skip", (t) => t.value.split("\n").map((l) => l.trim()).filter(Boolean)) }, s.skip.join("\n"))),
        h("label", {}, "Project instructions for the reviewer (coverage rules and the answer format are added by ReviewBot)",
          h("textarea", { rows: 10, onchange: set("instructions") }, s.instructions)));
    }
    editor.append(head, h("div", { class: "body" }, common, databasesBlock, body));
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
  const card = (sv) => {
    const [stateText, stateCls] = DB_STATES[sv.state] || [sv.state, "idle"];
    const idle = h("input", { type: "number", min: "0", max: "1440", value: sv.idleMinutes, "aria-label": `Stop ${sv.label} after idle (minutes)` });
    const memory = h("select", { "aria-label": `Memory limit of ${sv.label}` },
      [...new Set([...MEMORY, sv.memoryMb])].sort((a, b) => a - b).map((m) => h("option", { value: m, selected: m === sv.memoryMb }, m >= 1024 ? `${m / 1024} GB` : `${m} MB`)));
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
  const render = (servers) => section.replaceChildren(
    h("h2", { id: "db-h" }, "Databases"),
    h("p", { class: "muted small" }, "Database types a repository can ask for (Repository → Pipeline → Databases). ReviewBot makes a fresh database for each run, or each stage that wants its own, and drops it afterwards, so pull requests checked at the same time never share one. A server starts when a run first needs it, is downloaded on first use, and keeps its data in memory only."),
    servers.length ? h("div", { class: "providers" }, servers.map(card)) : h("div", { class: "empty" }, "Databases are not available in this ReviewBot."),
    h("p", { class: "muted small" }, "At start ReviewBot drops databases left behind by runs it did not finish (names starting with ", h("span", { class: "mono" }, "rb_"), ")."));
  live.databases = render;
  act(() => api("GET", "/databases")).then((servers) => { if (servers) render(servers); });
  return section;
}

function aiSection() {
  const section = h("section", { class: "panel", id: "s-review", "aria-labelledby": "ai-h" });
  const load = async () => {
    const data = await act(() => api("GET", "/ai"));
    if (!data) return;
    render(data);
  };
  const after = async (promise, message) => {
    if (await act(() => promise, message)) {
      await loadConfig();
      await load();
    }
  };
  const render = (data) => {
    const used = (id) => state.config.repos.flatMap((r) => r.stages.filter((st) => isReviewKind(st.kind) && st.provider === id).map((st) => `${r.repo.split("/").pop()} · ${st.name || st.id}`));
    const kinds = new Map(data.kinds.map((k) => [k.kind, k]));
    const card = (p) => {
      // A configured provider whose folder was removed: shown, but it cannot review.
      const kind = kinds.get(p.kind) || { label: p.kind, defaultModel: "", address: "none", needsKey: false, keyHint: "", maxOutputTokens: false, reasoning: [] };
      const isDefault = data.defaultProvider === p.id;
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
      const users = used(p.id);
      return h("div", { class: "provider" },
        h("div", { class: "provider-head" },
          h("strong", {}, p.name),
          chip(kind.label),
          p.installed === false ? h("span", { class: "badge warn", title: `No folder src/ai/providers/${p.kind}: review stages that use it fail` }, "not installed") : null,
          isDefault ? badge("default", "ok") : h("button", { class: "small", type: "button", onclick: () => after(api("PUT", "/ai/default", { id: p.id }), `${p.name} is the default`) }, "Make default"),
          h("span", { class: "spacer" }),
          p.memory ? h("span", { class: "muted small", title: p.memory.learned ? `The 90th percentile of the last ${p.memory.measured} measured batches of ${p.model}, plus 10%` : `The provider's estimate until ${p.model} has 5 measured batches` },
            `~${num(p.memory.mb)} MB per batch${p.memory.learned ? ` · ${p.memory.measured} measured` : p.memory.measured ? ` · ${p.memory.measured}/5 measured` : " · estimate"}`) : null,
          users.length ? h("span", { class: "muted small", title: users.join(", ") }, `used by ${users.length} stage${users.length > 1 ? "s" : ""}`) : null,
          menu(`Actions for ${p.name}`, [{ text: "Delete provider", danger: true, disabled: isDefault || users.length > 0, onclick: () => {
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
          after(api("PUT", `/ai/providers/${p.id}/key`, { key: keyInput.value }), "Key saved");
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
      }), "Provider added");
    } },
      h("div", { class: "kicker" }, "Add a provider"),
      h("div", { class: "fields" },
        h("label", {}, "Kind", kindSelect),
        h("label", {}, "Name", newName),
        h("label", {}, "Model", newModel),
        h("label", {}, "Address", newUrl),
        h("div", { class: "row" }, h("button", { type: "submit", class: "primary" }, "Add provider"))),
      kindHint);

    section.replaceChildren(
      h("h2", { id: "ai-h" }, "AI review"),
      h("p", { class: "muted small" }, "Review stages use the default provider unless they name one. API models get each batch of the diff in the request and must return every checkpoint placed through it",
        data.kinds.some((k) => k.ownTools) ? "; providers with their own tools read the diff themselves and prove it from their tool results" : "",
        ". A batch that did not fully reach the model is never counted as reviewed. Keys are stored in the data volume, never shown again, removed from everything ReviewBot posts, and deleted when a provider's kind or address changes."),
      h("div", { class: "providers" }, data.providers.map(card)),
      addForm);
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
  const s = state.config.settings;
  const draft = { ...s };
  const tokens = await act(() => api("GET", "/tokens")) || [];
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
            if (await act(() => api("DELETE", `/tokens/${t.id}`), "Revoked")) route();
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
      saved = { ...draft };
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
  const sections = [["s-queue", "Queue and merging"], ["s-review", "AI review"], ["s-databases", "Databases"], ["s-system", "System"], ["s-mcp", "MCP tokens"], ["s-password", "Admin password"]];
  const toc = h("nav", { class: "toc", "aria-label": "Settings sections" }, sections.map(([id, text], i) =>
    h("a", { href: "#/settings", "data-target": id, class: i === 0 ? "on" : null, onclick: (e) => { e.preventDefault(); document.getElementById(id).scrollIntoView({ behavior: "smooth", block: "start" }); } }, text)));
  const copyButton = (text) => h("button", { class: "small", type: "button", onclick: () => act(() => navigator.clipboard.writeText(text), "Copied") }, "Copy");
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
          setting("After a stage fails", "What happens to the stages that are still running. With incremental retries, full runs and retries of what failed always finish them.",
            bind("onFailure", h("select", { "aria-label": "After a stage fails" },
              h("option", { value: "finish", selected: s.onFailure === "finish" }, "Let running stages finish"),
              h("option", { value: "cancel", selected: s.onFailure === "cancel" }, "Cancel running stages")))),
          setting("AI findings that block", "AI reviews rate each finding critical, high, medium, low or notice. Findings at or above this block the merge, are posted on the pull request (each marked with its severity) and are retried first next time; the ones below are only kept in the run log.",
            bind("minSeverity", h("select", { "aria-label": "Minimum severity of AI findings" },
              [["critical", "Critical only"], ["high", "High and critical"], ["medium", "Medium and up"], ["low", "Low and up"], ["notice", "All, notices included"]].map(([name, text]) =>
                h("option", { value: name, selected: s.minSeverity === name }, text))), (i) => i.value)),
          setting("AI review memory budget", "Memory planned for AI review batches that run a process here (a CLI provider), all runs together: as many run at once as fit, shared evenly between the runs. Each counts with what such batches were measured to take (shown per provider under AI review). API batches run on the provider's machines and take none of it. An estimate to plan with, not a limit.",
            [bind("reviewMemoryBudgetMb", h("input", { type: "number", min: "256", step: "256", value: s.reviewMemoryBudgetMb, class: "w-num", "aria-label": "AI review memory budget" }), (i) => Number(i.value)), h("span", { class: "muted" }, "MB")])),
        aiSection(),
        databasesSection(),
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

boot();
