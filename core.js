// Shared panel helpers: DOM handles, status line, debug log and the few pieces of state that
// more than one module needs. Importing this module has no side effects beyond looking up elements.
export const $ = (id) => document.getElementById(id);
export const box = $("answers"), orderSel = $("order"), modeSel = $("mode"), statusEl = $("status"), help = $("help");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isWebAssign = (tab) => /webassign\.net/i.test((tab && tab.url) || "");
const OS_RE = /<os>([\s\S]*?)<\/os>/;
export const objectsOf = (xml) => (String(xml || "").match(OS_RE) || [])[1] || "";
export const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

// Mutable state shared between modules (ES module bindings can't be reassigned from outside).
//   busy       - a solve / fix run is in progress
//   waAnswers  - answers Claude produced for the current WebAssign page (null when none)
//   waItems    - the WebAssign question inventory those answers belong to
export const hooks = {};   // filled in by panel.js: { solve, go }
export const state = { busy: false, waAnswers: null, waItems: null };

export function setStatus(text, kind = "") { statusEl.textContent = text; statusEl.className = kind || (text ? "info" : ""); }

// Turn Chrome's "can't inject here" errors into something readable.
export function friendlyError(e) {
  const m = (e && e.message) || String(e);
  if (/Cannot access|cannot be scripted|chrome:\/\/|edge:\/\/|extensions gallery|Missing host permission/i.test(m))
    return "This page can't be read by extensions (browser pages and the Web Store are off limits). Open the activity tab and try again.";
  if (/No tab with id|No current window/i.test(m)) return "Couldn't find the activity tab. Click on it, then try again.";
  return "Error: " + m;
}

// ---------------- debug log ----------------
let LOG = [];
export const getLog = () => LOG;
export function log(...parts) {
  const t = new Date(); const ts = t.toTimeString().slice(0, 8) + "." + String(t.getMilliseconds()).padStart(3, "0");
  LOG.push(ts + "  " + parts.join(" "));
  if (LOG.length > 1500) LOG = LOG.slice(-1500);
  const el = document.getElementById("log"); if (el) { el.textContent = LOG.slice(-300).join("\n"); el.scrollTop = el.scrollHeight; }
}
export function newLog(title, tab) {
  if (/^Fill/.test(title) && LOG.length) log("");        // Fill keeps the Solve log above it
  else LOG = [];
  log(`=== ${title} · extension ${chrome.runtime.getManifest().version} · ${navigator.userAgent.match(/Chrome\/[\d.]+/) || ""}`);
  if (tab) {
    log("page: " + (tab.url || "").replace(/\?.*$/, ""));
    chrome.tabs.getZoom(tab.id).then((z) => log("browser zoom: " + Math.round(z * 100) + "%" + (Math.abs(z - 1) > 0.01 ? " ⚠ not 100% — clicks may land off" : ""))).catch(() => {});
  }
}
