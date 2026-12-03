import { run } from "./page.js";
import { SYSTEM, WA_SYSTEM, SHORT_RESPONSE_SYSTEM } from "./prompt.js";
import {
  waScan, waFillDom, waMarkAll, waSaveProgress, waWriteMath, waWriteGraph, waReload, waSnapshot,
  waFieldsPresent, waRenderMath, waGraphState, waListGraphs, waChoiceStickers, waFrameChoices
} from "./webassign.js";
import { findPlayButtons, captureClips, transcribeClips } from "./audio.js";
import { inspectGraph } from "./inspect.js";

const $ = (id) => document.getElementById(id);
const box = $("answers"), orderSel = $("order"), modeSel = $("mode"), statusEl = $("status"), help = $("help");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Shared helpers ----
// Strip invisible chars from pasted API keys (zero-width, non-breaking space, etc.)
const cleanApiKey = (raw) => raw.replace(/[\s​-‍﻿ ]/g, "");

// Expand "Category: a, b, c" into separate "Category: a\nCategory: b\nCategory: c" lines.
// Used in solve, fix-errors, and image-label post-processing to ensure one drag per line.
const HEAD_RE = /^([^:]{1,60}):\s*(.*)$/;
function expandCommaSeparated(text) {
  const lines = text.split("\n");
  const expanded = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const m = t.match(HEAD_RE);
    if (m && m[2] && m[2].includes(",")) {
      const heading = m[1].trim();
      m[2].split(/,\s*/).filter(Boolean).forEach((item) => expanded.push(heading + ": " + item.trim()));
    } else {
      expanded.push(t);
    }
  }
  return expanded.join("\n");
}
// ---- Platform detection ----
const PLATFORMS = [
  { id: "webassign",  name: "WebAssign",    re: /webassign\.net/i },
  { id: "mcgrawhill", name: "McGraw Hill",  re: /mheducation\.com|mcgraw[-.]?hill|connect\.mheducation/i },
  { id: "canvas",     name: "Canvas",       re: /instructure\.com|\.canvas\./i },
  { id: "cengage",    name: "Cengage",      re: /cengage\.com|mindtap|webassign\.net.*cengage/i },
  { id: "pearson",    name: "Pearson",      re: /pearson\.com|mylab|mastering/i },
  { id: "chegg",      name: "Chegg",        re: /chegg\.com/i },
  { id: "aleks",      name: "ALEKS",        re: /aleks\.com/i },
];
function detectPlatform(tab) {
  const url = (tab && tab.url) || "";
  for (const p of PLATFORMS) { if (p.re.test(url)) return p; }
  return null;
}
const isWebAssign = (tab) => detectPlatform(tab)?.id === "webassign";
const OS_RE = /<os>([\s\S]*?)<\/os>/;
const objectsOf = (xml) => (String(xml || "").match(OS_RE) || [])[1] || "";
let busy = false;

function setStatus(text, kind = "") { statusEl.textContent = text; statusEl.className = kind || (text ? "info" : ""); }

// ---- Dark mode ----
const applyTheme = (dark) => {
  document.documentElement.classList.toggle("dark", dark);
  $("themeBtn").textContent = dark ? "☀️" : "🌙";
};
chrome.storage.local.get("darkMode", (d) => applyTheme(!!d.darkMode));
$("themeBtn").addEventListener("click", () => {
  const dark = !document.documentElement.classList.contains("dark");
  chrome.storage.local.set({ darkMode: dark });
  applyTheme(dark);
});

// ---- Loading state on solve button ----
const setSolveLoading = (loading, text) => {
  const btn = $("solve");
  btn.classList.toggle("loading", loading);
  btn.disabled = loading;
  btn.querySelector(".label").textContent = text || (loading ? "Solving…" : "✨ Solve with AI");
};

// ---- Auto page scan ----
// Scans the active tab's page to detect content type (fields, drag, short response, audio)
async function scanPage(tab) {
  if (!tab) return null;
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };
      const textInputs = [...document.querySelectorAll("input[type=text]:not([readonly]), input:not([type]):not([readonly])")].filter(vis).length;
      const textareas = [...document.querySelectorAll("textarea:not([readonly])")].filter(vis);
      const selects = [...document.querySelectorAll("select")].filter(vis).length;
      const radios = [...new Set([...document.querySelectorAll("input[type=radio]")].filter(vis).map((r) => r.name))].length;
      const checkboxes = [...document.querySelectorAll("input[type=checkbox]")].filter(vis).length;
      // Drag detection
      const ZONE_RE = /drop.?zone|droppable|drop.?target|drop.?area|dnd.?target/i;
      const dropZones = [...document.querySelectorAll("[class], [id]")].filter((el) => {
        const c = (el.className || "") + " " + (el.id || "");
        return ZONE_RE.test(c) && vis(el) && el.getBoundingClientRect().width > 20;
      }).length;
      const draggables = [...document.querySelectorAll("[draggable=true], [class*=draggable], [class*=drag-item]")].filter(vis).length;
      // Audio/video
      const audioEls = document.querySelectorAll("audio").length;
      const videoEls = document.querySelectorAll("video, iframe[src*=youtube], iframe[src*=vimeo]").length;
      const playBtns = [...document.querySelectorAll("button, a, [role=button]")].filter((el) => /^(re)?play\b|^reproducir|^listen|^▶/i.test((el.textContent || "").trim()) && (el.textContent || "").trim().length < 20 && vis(el)).length;
      // Short response indicators
      const bigTextareas = textareas.filter((t) => t.getBoundingClientRect().height > 80).length;
      const tinyMCE = document.querySelectorAll("iframe[id*=mce], [class*=tinymce], [contenteditable=true]").length;
      return {
        textInputs, textareas: textareas.length, selects, radios, checkboxes,
        dropZones, draggables, audioEls, videoEls, playBtns,
        bigTextareas, tinyMCE,
        fields: textInputs + selects + radios
      };
    } });
    // Merge results from all frames
    const merged = { textInputs: 0, textareas: 0, selects: 0, radios: 0, checkboxes: 0, dropZones: 0, draggables: 0, audioEls: 0, videoEls: 0, playBtns: 0, bigTextareas: 0, tinyMCE: 0, fields: 0 };
    for (const r of results) {
      if (!r.result) continue;
      for (const k of Object.keys(merged)) merged[k] += r.result[k] || 0;
    }
    // Determine mode
    let mode = "fields", modeLabel = "Text boxes";
    if (merged.dropZones >= 2 || merged.draggables >= 3) { mode = "drag"; modeLabel = "Drag & drop"; }
    else if ((merged.bigTextareas >= 1 || merged.tinyMCE >= 1) && merged.fields <= 2) { mode = "short"; modeLabel = "Short response"; }
    const hasAudio = merged.audioEls > 0 || merged.videoEls > 0 || merged.playBtns > 0;
    const count = mode === "drag" ? Math.max(merged.dropZones, merged.draggables) : mode === "short" ? merged.bigTextareas + merged.tinyMCE : merged.fields;
    return { ...merged, mode, modeLabel, hasAudio, count };
  } catch (e) {
    return null; // Can't scan (chrome:// page, etc.)
  }
}

// ---- Auto-detect: platform + content ----
let lastDetect = { platform: null, scan: null };
async function autoDetect() {
  const el = $("detected");
  el.classList.add("scanning");
  el.innerHTML = "<span>Scanning…</span>";
  const tab = await activeTab();
  if (!tab) {
    el.classList.remove("scanning");
    el.innerHTML = "<span>No active tab</span>";
    return;
  }
  const platform = detectPlatform(tab);
  const scan = await scanPage(tab);
  lastDetect = { platform, scan };

  // Auto-set the mode selector
  if (scan) {
    modeSel.value = scan.mode;
    // Show/hide pick zones button for drag mode
    $("pick").style.display = scan.mode === "drag" ? "" : "none";
  }

  // Auto-set fill order
  const orderOv = $("orderOverride");
  if (orderOv && orderOv.value !== "auto") {
    orderSel.value = orderOv.value;
  } else {
    orderSel.value = "dom"; // default
  }

  // Build the detection badge
  const parts = [];
  if (platform) parts.push(`<span class="badge platform">${platform.name}</span>`);
  if (scan) {
    parts.push(`<span class="badge mode">${scan.modeLabel}</span>`);
    if (scan.count > 0) parts.push(`<span class="badge count">${scan.count} items</span>`);
    if (scan.hasAudio) parts.push(`<span class="badge" style="background:var(--orange-soft);color:var(--orange)">🔊 Audio</span>`);
  }
  if (!parts.length) parts.push("<span>Open a supported page to get started</span>");
  el.innerHTML = parts.join('<span class="sep">·</span>');
  el.classList.remove("scanning");

  // Show/hide platform-specific tool sections
  const mh = $("mhTools"), wa = $("waTools"), cv = $("canvasTools"), au = $("audioTools");
  const pid = platform ? platform.id : "";

  // McGraw Hill: show audio + drag tools
  mh.hidden = pid !== "mcgrawhill";
  // WebAssign: show math tools
  wa.hidden = pid !== "webassign";
  // Canvas: show short response tools
  cv.hidden = pid !== "canvas";
  // Generic audio: show for non-MH platforms that have audio
  au.hidden = pid === "mcgrawhill" || !(scan && scan.hasAudio);

  log(`auto-detect: ${platform ? platform.name : "unknown"} | ${scan ? scan.modeLabel + " (" + scan.count + ")" : "no scan"} | audio: ${scan ? scan.hasAudio : "?"}`);
}

// Wire up generic audio buttons to the same handlers as the MH ones
document.addEventListener("click", (e) => {
  if (e.target.id === "grabAudioGeneric") $("grabAudio").click();
  if (e.target.id === "uploadAudioGeneric") $("uploadAudio").click();
});
// Wire up generic skipAudio to the main one
const syncSkipAudio = () => {
  const mh = $("skipAudio"), gen = $("skipAudioGeneric");
  if (gen) gen.checked = mh.checked;
};
if ($("skipAudio")) $("skipAudio").addEventListener("change", syncSkipAudio);
if ($("skipAudioGeneric")) $("skipAudioGeneric").addEventListener("change", () => { $("skipAudio").checked = $("skipAudioGeneric").checked; save(); });

// Run auto-detect on panel open and tab switch
setTimeout(autoDetect, 300); // slight delay for panel to initialize
chrome.tabs.onActivated.addListener(() => setTimeout(autoDetect, 500));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "complete") setTimeout(autoDetect, 500);
});

// Turn Chrome's "can't inject here" errors into something readable.
function friendlyError(e) {
  const m = (e && e.message) || String(e);
  if (/Cannot access|cannot be scripted|chrome:\/\/|edge:\/\/|extensions gallery|Missing host permission/i.test(m))
    return "This page can't be read by extensions (browser pages and the Web Store are off limits). Open the activity tab and try again.";
  if (/No tab with id|No current window/i.test(m)) return "Couldn't find the activity tab. Click on it, then try again.";
  return "Error: " + m;
}

// ---------------- debug log ----------------
let LOG = [];
function log(...parts) {
  const t = new Date(); const ts = t.toTimeString().slice(0, 8) + "." + String(t.getMilliseconds()).padStart(3, "0");
  LOG.push(ts + "  " + parts.join(" "));
  if (LOG.length > 1500) LOG = LOG.slice(-1500);
  const el = document.getElementById("log"); if (el) { el.textContent = LOG.slice(-300).join("\n"); el.scrollTop = el.scrollHeight; }
}
function newLog(title, tab) {
  if (/^Fill/.test(title) && LOG.length) log("");        // Fill keeps the Solve log above it
  else LOG = [];
  log(`=== ${title} · extension ${chrome.runtime.getManifest().version} · ${navigator.userAgent.match(/Chrome\/[\d.]+/) || ""}`);
  if (tab) {
    log("page: " + (tab.url || "").replace(/\?.*$/, ""));
    chrome.tabs.getZoom(tab.id).then((z) => log("browser zoom: " + Math.round(z * 100) + "%" + (Math.abs(z - 1) > 0.01 ? " ⚠ not 100% — clicks may land off" : ""))).catch(() => {});
  }
}

$("copyLog").addEventListener("click", async () => {
  const btn = $("copyLog");
  try { await navigator.clipboard.writeText(LOG.join("\n") || "(log is empty)"); btn.textContent = "Copied"; }
  catch (e) { btn.textContent = "Couldn't copy — select the log text instead"; }
  setTimeout(() => (btn.textContent = "Copy log"), 1500);
});

// ---------------- tabs ----------------
document.querySelectorAll("header nav button").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("header nav button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.id === b.dataset.tab));
  if (b.dataset.tab === "studyTab") renderStudy();
}));

// ---------------- settings ----------------
const CHECKS = ["autofill", "useaudio", "fullpage", "savestudy", "autosave", "autoreload", "skipAudio"];
const DEFAULT_MODEL = "claude-sonnet-5-5", FAST_MODEL = "claude-haiku-5-5";
const modelName = () => ($("speed").value === "fast" ? FAST_MODEL : ($("model").value.trim() || DEFAULT_MODEL));
function save() {
  const d = { answers: box.value, order: orderSel.value, mode: modeSel.value, apikey: $("apikey").value.trim(), model: $("model").value.trim(), audiolang: $("audiolang").value, speed: $("speed").value, refurl: ($("refurl") && $("refurl").value.trim()) || "" };
  const ov = $("orderOverride"); if (ov) d.orderOverride = ov.value;
  CHECKS.forEach((c) => { const el = $(c); if (el) d[c] = el.checked; });
  chrome.storage.local.set(d);
}
chrome.storage.local.get(null, (d) => {
  if (d.answers) box.value = d.answers;
  if (d.order) orderSel.value = d.order;
  if (d.apikey) $("apikey").value = d.apikey;
  if (d.model) $("model").value = d.model;
  if (typeof d.audiolang === "string") $("audiolang").value = d.audiolang;
  if (d.speed) $("speed").value = d.speed;
  if (d.refurl && $("refurl")) $("refurl").value = d.refurl;
  if (d.orderOverride && $("orderOverride")) $("orderOverride").value = d.orderOverride;
  CHECKS.forEach((c) => { const el = $(c); if (el && typeof d[c] === "boolean") el.checked = d[c]; });
});
[box, $("apikey"), $("model"), $("audiolang"), $("speed"), $("refurl"), $("orderOverride"), ...CHECKS.map($)].filter(Boolean).forEach((el) => el.addEventListener("change", save));
box.addEventListener("input", save);

const activeTab = async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0];

// ---------------- fill / preview / pick ----------------
// Find the frame that holds the activity (the one with the most fields / drop boxes).
// Filling only that frame keeps stray search boxes in other frames from getting line 1.
async function activityFrame(tab, kind, answers) {
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true }, func: run, args: ["count", kind, answers, orderSel.value]
  });
  const all = results.filter((r) => r.result);
  const best = all.filter((r) => r.result.count).sort((a, b) => b.result.count - a.result.count)[0];
  return { frameId: best ? best.frameId : null, dragNoZones: all.some((r) => r.result.dragNoZones) };
}

async function go(action) {
  save();
  const tab = await activeTab();
  if (!tab) { setStatus("Couldn't find the activity tab. Click on it, then try again.", "err"); return; }
  if (action === "fill" && waAnswers && isWebAssign(tab)) return fillWebAssign(tab);
  const kind = modeSel.value;
  // For drag mode with page code order: use page code order BUT validate it makes visual sense.
  // If the page-code order is wildly different from visual rows, auto-fix to rows.
  const effectiveOrder = orderSel.value;
  const answers = box.value.split("\n");
  // a trailing empty line isn't an answer
  while (answers.length && !answers[answers.length - 1].trim()) answers.pop();
  try {
    if (action === "pick") {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: run, args: ["pick", kind, answers, effectiveOrder] });
      setStatus("Click each drop box on the page in order, press Enter, then click Fill.");
      return;
    }
    const { frameId, dragNoZones } = await activityFrame(tab, kind, answers);
    if (frameId === null) {
      setStatus(dragNoZones
        ? "Couldn't find the drop boxes. Use Pick zones, click each box in order, press Enter, then Fill."
        : "No fillable fields found on this page.", "err");
      return;
    }
    if (action === "fill" && kind === "drag") setStatus("Dragging…");
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] }, func: run, args: [action, kind, answers, effectiveOrder]
    });
    const r = res && res.result;
    if (!r || !r.count) { setStatus("No fillable fields found on this page.", "err"); return; }
    const what = r.drag ? "drop boxes" : "fields";
    if (action === "preview") {
      let msg = r.numbered
        ? `Found ${r.count} ${what}. Order: ${r.used}. Each red tag shows the answer that goes there ("skip" = left alone).`
        : `Found ${r.count} ${what} (order: ${r.used}). Red numbers show which line goes where.`;
      if (!r.drag && !r.numbered && answers.length && answers.length !== r.count) msg += `\nNote: you have ${answers.length} lines for ${r.count} fields. Extra fields (name, email…) shift everything — number your answers like "1. D" to avoid that.`;
      if (r.unmatched && r.unmatched.length) msg += `\nNo question found on the page for: ${r.unmatched.join(", ")}.`;
      setStatus(msg);
      return;
    }
    // fill result + self-check
    let msg = `Filled ${r.filled} of ${r.count} ${what} (order: ${r.used}${r.strategy ? ", method: " + r.strategy : ""}).`;
    let tone = "ok";
    if (r.unmatched && r.unmatched.length) { msg += `\nNo question found on the page for: ${r.unmatched.join(", ")}.`; tone = "warn"; }
    if (r.misses && r.misses.length) { msg += `\nNo matching choice for: ${r.misses.join(", ")}.`; tone = "warn"; }
    if (r.bad && r.bad.length) { msg += `\nThese didn't stick (outlined orange): ${r.bad.join(", ")}.`; tone = "warn"; }
    if (r.empty && r.empty.length) { msg += `\nStill empty: ${r.empty.join(", ")}.`; tone = "warn"; }
    if (r.drag && !r.filled) { msg += "\nThis drag-and-drop may block automated drags — drag these by hand."; tone = "err"; }
    setStatus(msg, tone);
  } catch (e) { setStatus(friendlyError(e), "err"); }
}
$("fill").addEventListener("click", () => go("fill"));
$("preview").addEventListener("click", () => go("preview"));
$("pick").addEventListener("click", () => go("pick"));

// ---------------- extract full-res content images ----------------
// Grabs the main content image(s) on the page at full resolution (not affected by browser zoom)
async function extractContentImages(tab) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
      // Find the largest visible images that are likely content (not icons/logos)
      const imgs = [...document.querySelectorAll("img")].filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width > 150 && r.height > 150 && img.complete && img.naturalWidth > 0;
      }).sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      if (!imgs.length) return [];
      // Take the largest image (the main content image) and up to 1 more
      const results = [];
      for (const img of imgs.slice(0, 2)) {
        try {
          const c = document.createElement("canvas");
          // Use natural size for full resolution
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const data = c.toDataURL("image/jpeg", 0.92).split(",")[1];
          if (data && data.length > 1000) {
            results.push({ data, w: img.naturalWidth, h: img.naturalHeight, alt: img.alt || "" });
          }
        } catch (e) { /* CORS — can't extract cross-origin images this way */ }
      }
      return results;
    } });
    const images = (res && res.result) || [];
    if (images.length) log(`extracted ${images.length} content image(s) at full res: ${images.map((i) => `${i.w}x${i.h} alt="${i.alt.slice(0, 50)}"`).join(", ")}`);
    return images;
  } catch (e) { log("image extraction failed: " + e.message); return []; }
}

// ---------------- screenshots ----------------
async function captureShots(tab, full) {
  const shot = async () => (await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 95 })).split(",")[1];

  // Always check if the page is scrollable
  const info = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true },
    func: () => ({ len: (document.body && document.body.innerText.length) || 0,
                   sh: document.documentElement.scrollHeight, ih: innerHeight, sy: scrollY }) });
  const scrollable = info.filter((r) => r.result && r.result.sh > r.result.ih + 60)
    .sort((a, b) => b.result.len - a.result.len)[0];

  if (!full) {
    // Smart single mode: take top + bottom if page is scrollable (catches image + answer boxes)
    if (scrollable && scrollable.result.sh > scrollable.result.ih + 200) {
      const { sh, ih, sy } = scrollable.result, fid = scrollable.frameId;
      const shots = [await shot()];
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [fid] }, func: (top) => window.scrollTo(0, top), args: [sh - ih] });
      await sleep(500);
      shots.push(await shot());
      await sleep(500);
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [fid] }, func: (top) => window.scrollTo(0, top), args: [sy] });
      return shots;
    }
    return [await shot()];
  }

  // Full-page mode: capture everything with up to 8 screenshots
  if (!scrollable) return [await shot()];
  const { sh, ih, sy } = scrollable.result, fid = scrollable.frameId;
  const scrollFrame = (y) => chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [fid] }, func: (top) => window.scrollTo(0, top), args: [y] });
  const shots = [];
  const step = Math.max(200, Math.floor(ih * 0.80));
  try {
    for (let y = 0; y < sh && shots.length < 8; y += step) {
      await scrollFrame(y); await sleep(400);
      shots.push(await shot());
      await sleep(500);
    }
  } finally { await scrollFrame(sy); }
  return shots;
}

// ---------------- Claude API ----------------
// One request with retries for rate limits / overload, and readable errors for everything else.
let currentAbort = null;
async function apiRequest(key, body) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      currentAbort = new AbortController();
      const timeout = setTimeout(() => currentAbort.abort(), 120000); // 2-minute timeout
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: currentAbort.signal,
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01",
                   "anthropic-dangerous-direct-browser-access": "true" },
        body: JSON.stringify(body)
      });
      clearTimeout(timeout);
    } catch (e) {
      if (e.name === "AbortError") throw new Error("Request timed out after 2 minutes. The page may be too large — try with fewer questions visible, or toggle off Full-page screenshot.");
      if (attempt < 2) { log(`API attempt ${attempt + 1} failed: ${e.message} — retrying…`); await sleep(1500 * (attempt + 1)); continue; }
      throw new Error("Couldn't reach api.anthropic.com — check your internet connection.");
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* not JSON (e.g. a proxy error page) */ }
    if (res.ok && data) return data;
    const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
    if ([429, 500, 502, 503, 504, 529].includes(res.status) && attempt < 3) {
      const wait = +(res.headers.get("retry-after") || 0) * 1000 || 2000 * 2 ** attempt;
      setStatus(`Claude is busy (${res.status}) — retrying in ${Math.round(wait / 1000)}s…`, "warn");
      await sleep(Math.min(wait, 20000));
      continue;
    }
    if (res.status === 401) throw new Error("API error: your API key was rejected. Check it in Options & AI settings.");
    if (res.status === 404 && /model/i.test(msg)) throw new Error(`API error: ${msg}\nFix the Model name in Options & AI settings (or leave it blank for ${DEFAULT_MODEL}).`);
    const err = new Error("API error: " + msg);
    err.status = res.status;
    throw err;
  }
}

// Ask Claude; if the reply is cut off at the token limit, ask it to continue and stitch the parts.
async function callClaude(key, system, content, messages, maxTokens) {
  let msgs = messages || [{ role: "user", content }];
  let cap = maxTokens || 16000;
  let full = "", stop = null;
  for (let rounds = 0; rounds < 6; rounds++) {
    let data;
    try { data = await apiRequest(key, { model: modelName(), max_tokens: cap, system, messages: msgs }); }
    catch (e) {
      // some models cap max_tokens lower than we asked — drop to a safe size and retry
      if (e.status === 400 && cap > 8192 && /max_tokens|max.?output|output token|exceed/i.test(e.message)) { cap = 8192; continue; }
      throw e;
    }
    const piece = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    full += piece;
    stop = data.stop_reason;
    if (stop !== "max_tokens") break;
    msgs = [...msgs, { role: "assistant", content: piece || "(no text)" },
      { role: "user", content: "You were cut off. Continue from exactly where you stopped — output only the remaining characters, no repetition, no markdown, no code fences." }];
  }
  const txt = full.trim();
  if (!txt) {
    const why = { refusal: “it declined to answer this page — try rephrasing or a different activity”, end_turn: “it ended without writing anything — try again”, max_tokens: “it ran out of room — try solving fewer questions” }[stop] || `stop reason “${stop}”`;
    throw new Error(`Claude returned an empty reply (${why}).`);
  }
  return txt;
}

const stripFences = (s) => s.replace(/```[a-z]*\n?|```/gi, "").trim();

// Drag-mode responses sometimes come back as paragraphs of explanation instead of clean labels.
// Strip everything that looks like reasoning/description and keep only the label lines.
const DRAG_JUNK_RE = /^(based on|the image|i need|reading the|looking at|from (left|top)|let me|here (are|is)|the drop|this (is|shows)|to match|the (picture|scene|diagram)|i (can|will|see)|first,? |next,? |then,? |finally,? |so |therefore|in (this|the)|the activity|the page|now |note:|moving |starting |going )/i;
const LAYOUT_RE = /^(top|bottom|left|right|upper|lower|middle|center)\s+(row|side|column|section|area|part|half):/i;
function cleanDragResponse(raw) {
  const s = stripFences(raw);
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  const clean = lines.filter((l) => {
    if (DRAG_JUNK_RE.test(l)) return false;
    if (LAYOUT_RE.test(l)) return false;
    if (l.length > 100 && !/:\s*$/.test(l)) return false;
    if (/^[\*\-]\s/.test(l) && l.length > 60) return false;
    if (/^\*\*/.test(l) && /\*\*/.test(l.slice(2))) return false;
    if (/^\d+\s+box(es)?/i.test(l)) return false;
    return true;
  });
  return clean.length ? clean.join("\n") : s;
}
const isDragVerbose = (raw) => {
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.some((l) => DRAG_JUNK_RE.test(l)) || lines.filter((l) => l.length > 80).length > lines.length / 2;
};
function parseJson(raw, open, close) {
  const s = stripFences(raw);
  try { return JSON.parse(s); } catch (e) { /* fall back to the outermost brackets */ }
  const a = s.indexOf(open), b = s.lastIndexOf(close);
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}
const parseArray = (raw) => {
  const v = parseJson(raw, "[", "]");
  return Array.isArray(v) ? v.map((x) => (x == null ? "" : String(x).replace(/\s*\n\s*/g, " ").trim())) : null;
};
const parseObj = (raw) => { const v = parseJson(raw, "{", "}"); return v && typeof v === "object" && !Array.isArray(v) ? v : null; };

// ---------------- solve ----------------
async function solve() {
  const key = cleanApiKey($("apikey").value);
  if (key !== $("apikey").value) { $("apikey").value = key; save(); }
  if (!key) { setStatus("Add your Anthropic API key first (Options & AI settings).", "err"); $("opts").open = true; return null; }
  if (/[^\x21-\x7E]/.test(key)) {
    setStatus(key.includes("\u2026")
      ? "Your API key contains “…”, so it's the shortened preview, not the full key. Create a new key in console.anthropic.com and copy it right away with the Copy button."
      : "Your API key contains characters that can't be in a key. Paste it again using the Copy button in console.anthropic.com.", "err");
    $("opts").open = true; return null;
  }
  if (!/^sk-ant-[\w-]{20,}$/.test(key)) {
    setStatus("That doesn't look like an Anthropic API key. It should start with sk-ant- and be about 100 characters long.", "err");
    $("opts").open = true; return null;
  }
  save();
  const tab = await activeTab();
  if (!tab) { setStatus("Couldn't find the activity tab. Click on it, then try again.", "err"); return null; }
  // Fresh auto-detect before solving
  const platform = detectPlatform(tab);
  const scan = await scanPage(tab);
  if (scan) {
    modeSel.value = scan.mode;
    $("pick").style.display = scan.mode === "drag" ? "" : "none";
  }
  const mode = modeSel.value;
  setStatus(platform ? `Reading ${platform.name} page…` : "Reading the page…");

  newLog("Solve", tab);
  if (platform) log(`platform: ${platform.name} (${platform.id})`);

  // Short response mode: read question, ask Claude, put answer in the text box
  if (mode === "short") return solveShortResponse(tab, key);

  let wa;
  try { wa = await detectWebAssign(tab); } catch (e) { if (e.message === "__handled__") return null; throw e; }
  if (wa) return solveWebAssign(tab, key, wa);

  // Auto-expand collapsed transcripts and descriptions before reading the page
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
      // Click "Descriptive Transcript" links to expand hidden transcripts
      document.querySelectorAll("a, button, [role=button], summary, details").forEach((el) => {
        const t = (el.textContent || "").trim().toLowerCase();
        if (/descriptive.?transcript|image.?desc|show.?transcript|ver.?transcripci/i.test(t) && t.length < 40) {
          if (el.tagName === "DETAILS") el.setAttribute("open", "");
          else el.click();
        }
      });
      // Also expand any collapsed <details> that might contain transcripts
      document.querySelectorAll("details:not([open])").forEach((d) => {
        if (/transcript|description|audio/i.test(d.textContent.slice(0, 100))) d.setAttribute("open", "");
      });
    } });
    await sleep(500); // wait for content to render
  } catch (e) { log("expand transcripts: " + e.message); }

  const texts = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
    if (!document.body) return "";
    const alts = [...document.querySelectorAll("img[alt]")].map((i) => i.alt.trim()).filter(Boolean);
    // Also grab text from any visible modals/popups that might have transcripts
    let extra = "";
    document.querySelectorAll("[class*=modal], [class*=dialog], [role=dialog], [class*=transcript], details[open]").forEach((el) => {
      const t = (el.textContent || "").trim();
      if (t.length > 30 && /transcript|description|video titled|text description/i.test(t)) extra += "\n\n" + t;
    });
    return document.body.innerText + extra + (alts.length ? "\n\n[IMAGE ALT TEXTS — picture labels can be matched by these: " + alts.join(" | ") + "]" : "");
  } });
  const textOf = (fid) => { const r = texts.find((x) => x.frameId === fid); return (r && r.result) || ""; };
  const longest = texts.map((r) => r.result || "").sort((a, b) => b.length - a.length)[0] || "";

  let inventory = null, frameText = "", dragInfo = null;
  if (mode === "fields") {
    const { frameId } = await activityFrame(tab, "fields", []);
    if (frameId === null) { setStatus("No fillable fields found on this page.", "err"); return null; }
    const [inv] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: run, args: ["inventory", "fields", [], orderSel.value] });
    inventory = inv && inv.result && inv.result.items;
    if (!inventory || !inventory.length) { setStatus("No fillable fields found on this page.", "err"); return null; }
    frameText = textOf(frameId);
  }
  if (mode === "drag") {
    // Collect drag inventory: word bank, zone positions, image description
    setStatus("Scanning drop zones and word bank…");
    const dragRes = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: run, args: ["inventory", "drag", [], "dom"] });
    const best = dragRes.filter((r) => r.result && r.result.count).sort((a, b) => b.result.count - a.result.count)[0];
    dragInfo = best ? best.result : null;
    if (dragInfo) {
      log(`drag inventory: ${dragInfo.count} zones, ${(dragInfo.wordBank || []).length} labels, ${(dragInfo.imageLabels || []).length} image labels, imageDesc: ${(dragInfo.imageDesc || "").slice(0, 80) || "(none)"}`);
      if (dragInfo.wordBank && dragInfo.wordBank.length) log(`  word bank: ${dragInfo.wordBank.join(", ")}`);
      if (dragInfo.imageLabels && dragInfo.imageLabels.length) dragInfo.imageLabels.forEach((il) => log(`  image label ${il.index}: alt="${il.alt}" at (${il.left},${il.top})`));
      if (dragInfo.zoneInfo) dragInfo.zoneInfo.forEach((z) => log(`  zone ${z.idx}: (${z.left},${z.top})-(${z.right},${z.bottom}) "${z.text}"`));
    }
  }
  // prefer the text of the frame that holds the fields, unless it's nearly empty
  const pageText = (frameText.length > 200 ? frameText : longest).slice(0, 14000);

  let transcripts = null;
  if ($("useaudio").checked && !$("skipAudio").checked && !isWebAssign(tab)) {
    try {
      const play = await findPlayButtons(tab.id);
      if (play.nums.length) {
        const clips = await captureClips(tab.id, play.frameId, play.nums, (t) => setStatus(t));
        transcripts = await transcribeClips(clips, (t) => setStatus(t), $("audiolang").value);
      }
    } catch (e) { log("audio skipped: " + e.message); setStatus("Couldn't record the audio (" + e.message + ") — solving without it…", "warn"); }
  }

  setStatus("Taking screenshots…");
  let shots = [];
  try { shots = await captureShots(tab, $("fullpage").checked); } catch (e) { log("screenshot failed: " + e.message); }

  // Extract full-resolution content images (floor plans, diagrams, etc.) — not affected by browser zoom
  setStatus("Extracting images…");
  let contentImages = [];
  try { contentImages = await extractContentImages(tab); } catch (e) { log("image extract failed: " + e.message); }

  // Extract individual label images at full resolution (for image-based drag exercises)
  let labelImages = [];
  if (mode === "drag" && dragInfo && dragInfo.imageLabels && dragInfo.imageLabels.length) {
    setStatus("Extracting label images…");
    try {
      const [liRes] = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: (selectors) => {
        const results = [];
        for (const sel of selectors) {
          try {
            const container = document.querySelector(sel);
            if (!container) continue;
            const img = container.tagName === "IMG" ? container : container.querySelector("img");
            if (!img || !img.naturalWidth) continue;
            const canvas = document.createElement("canvas");
            canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0);
            const data = canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
            results.push({ selector: sel, data, alt: img.alt || "", width: img.naturalWidth, height: img.naturalHeight });
          } catch { /* skip images we can't extract (CORS) */ }
        }
        return results;
      }, args: [dragInfo.imageLabels.map((il) => il.selector)] });
      labelImages = (liRes && liRes.result) || [];
      log(`extracted ${labelImages.length} label images at full resolution`);
    } catch (e) { log("label image extraction failed: " + e.message); }
  }

  // Build the image content: full-res content images FIRST (clearer), then page screenshots for context
  const content = [];

  // For image-label exercises: send each label image individually with its index
  if (labelImages.length) {
    content.push({ type: "text", text: `DRAGGABLE PICTURE LABELS — each image below is one label you need to drag to the right category:` });
    for (let i = 0; i < labelImages.length; i++) {
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: labelImages[i].data } });
      content.push({ type: "text", text: `[Image ${i + 1} — alt: "${labelImages[i].alt || "none"}"]` });
    }
  }

  for (const img of contentImages) {
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: img.data } });
    if (img.alt) content.push({ type: "text", text: `[The image above has alt text: "${img.alt}"]` });
  }
  for (const data of shots) {
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
  }
  const audioDragMatch = transcripts && mode === "drag";

  // Build drag-mode context with zone positions, word bank, and image description
  let dragContext = "";
  const hasImageLabels = mode === "drag" && dragInfo && dragInfo.imageLabels && dragInfo.imageLabels.length > 0;
  if (mode === "drag" && dragInfo) {
    if (hasImageLabels) {
      // IMAGE LABEL MODE: labels are pictures, not text words
      dragContext += `\nIMAGE LABELS MODE — The draggable labels are PICTURES (not text). Each picture shows a piece of furniture or object.\n`;
      dragContext += `IMAGE LABELS (${dragInfo.imageLabels.length} pictures to drag):\n`;
      dragContext += dragInfo.imageLabels.map((il) => `  Image ${il.index + 1}: alt="${il.alt}" (at position ${il.left},${il.top})`).join("\n") + "\n";
      dragContext += `\nLook at the screenshot to identify what each picture shows. The alt text may help but CHECK THE ACTUAL IMAGE.\n`;
    }
    if (dragInfo.wordBank && dragInfo.wordBank.length && !hasImageLabels) {
      dragContext += `\nWORD BANK (you MUST only use labels from this list — copy them EXACTLY):\n${dragInfo.wordBank.join("\n")}\n`;
    }
    if (dragInfo.zoneInfo && dragInfo.zoneInfo.length) {
      dragContext += `\nDROP ZONES (${dragInfo.count} boxes, in fill order with screen positions):\n`;
      dragContext += dragInfo.zoneInfo.map((z) => `  Zone ${z.idx}: at screen position (${z.left}, ${z.top}) ${z.text ? `[currently: "${z.text}"]` : "[empty]"}`).join("\n") + "\n";
    }
    if (hasImageLabels) {
      // Check if drop zones have category headings (like "el salón", "la habitación", etc.)
      const headings = dragInfo.zoneInfo ? dragInfo.zoneInfo.map((z) => z.text).filter(Boolean) : [];
      const hasCategories = headings.some((h) => h.length > 2 && !/^\d+$/.test(h));
      if (hasCategories) {
        dragContext += `\nThis is a CATEGORIZATION exercise. The drop zone columns have category headings.\n`;
        dragContext += `For each IMAGE LABEL, decide which CATEGORY it belongs to.\n`;
        dragContext += `\nOutput FORMAT — use the category heading, then list which image numbers go there:\n`;
        dragContext += `CategoryName: Image 1, Image 3\nOtherCategory: Image 2, Image 5\netc.\n`;
        dragContext += `\nUse the EXACT category names from the drop zones. Use "Image N" to refer to each picture label.\n`;
      } else {
        dragContext += `\nOutput one image alt text per line in drop zone order. Use the alt text from IMAGE LABELS above.\n`;
      }
    }
    if (dragInfo.imageDesc) {
      dragContext += `\nIMAGE DESCRIPTION (from the page — use this to identify what each arrow points to):\n${dragInfo.imageDesc}\n`;
      dragContext += `\nUSE THE IMAGE DESCRIPTION to determine which label goes in which drop zone. The description tells you the layout of the image. Match each zone's arrow to what it points to based on the description's spatial info (clockwise, left-to-right, etc.).\n`;
    }
  }

  // Detect numbered image descriptions in the page text (e.g. "1.The closet 2.The office...")
  let numberedDescHint = "";
  const numberedDescMatch = pageText.match(/(?:numbered|numbering)[.\s]*(\d+\.\s*(?:The |A |An |La |El |Los |Las )[^\d]{3,}(?:\d+\.\s*(?:The |A |An |La |El |Los |Las )[^\d]{3,}){2,})/i);
  if (numberedDescMatch) {
    numberedDescHint = `\n\n⚠️ NUMBERED IMAGE DESCRIPTION FOUND IN PAGE TEXT — USE THIS AS YOUR ANSWER KEY:\n${numberedDescMatch[1].trim()}\nTranslate each numbered item into the target language. This description maps DIRECTLY to the numbered text boxes. Do NOT guess from the screenshot — use this description.`;
    log("found numbered image description in page text");
  }

  content.push({ type: "text", text:
    `MODE: ${mode === "fields" ? "FIELDS" : "DRAG"}\n` +
    (platform ? `PLATFORM: ${platform.name}\n` : "") +
    (shots.length > 1 ? `(${shots.length} screenshots, top to bottom of the activity)\n` : "") +
    `\nPAGE TEXT:\n${pageText}\n\n` +
    (inventory ? `FIELDS (${inventory.length}, in fill order):\n${JSON.stringify(inventory, null, 1)}` : "") +
    dragContext +
    numberedDescHint +
    (transcripts ? `\n\nAUDIO TRANSCRIPTS (by clip number):\n${transcripts.map((t) => t.num + ": " + t.text).join("\n")}` : "") +
    (audioDragMatch ? `\n\nThis is an AUDIO + DRAG MATCHING exercise. Each audio clip describes a specific part of the image. The labels are clip NUMBERS. For each transcript, identify the KEY NOUN (balcón, jardín, ascensor, patio, escalera, etc.), find that object in the image, and put that clip's number in the drop zone whose arrow points to it. Output ONLY clip numbers, one per line, in drop-zone order.` : "") });

  setStatus("Asking Claude…");
  const N = inventory ? inventory.length : 0;
  if (N) content.push({ type: "text", text: `Reply with ONLY a JSON array of exactly ${N} strings — one per field, in order. Use "" for a field with no answer.` });
  const messages = [{ role: "user", content }];
  const ask = () => callClaude(key, SYSTEM, null, messages, 16000);

  let raw, text;
  try { raw = await ask(); } catch (e) { setStatus(e.message, "err"); return null; }
  if (/NEED AUDIO:/i.test(raw)) {
    if ($("skipAudio").checked) {
      // User explicitly wants text-only — force the AI to answer from page text
      setStatus("Retrying without audio…");
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: "IGNORE the audio. The user wants you to answer based ONLY on the page text and screenshots. The words/phrases are shown in the page text — use your knowledge of Spanish pronunciation, grammar, and vocabulary to answer. Do NOT output NEED AUDIO." });
      try { raw = await ask(); } catch (e) { setStatus(e.message, "err"); return null; }
    } else if (/transcript|description.*video|víctor.*barra|descripci/i.test(pageText)) {
      // There IS transcript text — tell the AI to use it instead of asking for audio
      setStatus("Retrying — transcript found in page text…");
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: "There IS a Descriptive Transcript in the PAGE TEXT above — read it carefully and answer the questions based on that text. Do NOT output NEED AUDIO. The transcript describes what happens in the video. Use it to answer." });
      try { raw = await ask(); } catch (e) { setStatus(e.message, "err"); return null; }
    }
    if (/NEED AUDIO:/i.test(raw)) {
      setStatus("This activity needs audio. Try:\n• Check 'Skip audio' to answer from text only\n• Click 'Descriptive Transcript' on the page to expand it, then Solve again\n• Use 🔊 Grab audio to download and transcribe clips", "err");
      return null;
    }
  }

  if (N) {
    let arr = parseArray(raw);
    if (!arr || arr.length !== N) {
      setStatus("Fixing the answer format…");
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `That wasn't usable: I need a JSON array with exactly ${N} strings (you gave ${arr ? arr.length : "no array"}). The fields are listed in FIELDS above. Reply with only the array.` });
      try { raw = await ask(); } catch (e) { setStatus(e.message, "err"); return null; }
      arr = parseArray(raw);
    }
    if (!arr) { setStatus("Claude didn't return answers. Its reply:\n\n" + raw.slice(0, 600), "err"); return null; }
    text = arr.join("\n");
  } else {
    // Drag mode: clean up verbose responses
    text = cleanDragResponse(raw);
    // If it still looks verbose after cleaning, ask Claude to retry with just the labels
    if (isDragVerbose(text)) {
      setStatus("Fixing the answer format…");
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: "WRONG FORMAT. Output ONLY the label text, one per line. No sentences, no explanations, no descriptions. Just the labels that go in the drop boxes." });
      try {
        const retry = await ask();
        const cleaned = cleanDragResponse(retry);
        if (!isDragVerbose(cleaned)) text = cleaned;
      } catch (e) { /* keep the cleaned version */ }
    }

    // Image label post-processing: convert "Image N" references to alt text,
    // and split "Category: item1, item2, item3" into one line per item so each gets dragged individually.
    if (hasImageLabels && dragInfo.imageLabels.length) {
      const imgLabels = dragInfo.imageLabels;
      const lines = text.split("\n");
      const HEAD_RE_IMG = /^([^:]{1,60}):\s*(.*)$/;
      const expandedLines = [];
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        const headMatch = t.match(HEAD_RE_IMG);
        if (headMatch) {
          // Category heading with comma-separated items: "el salón: couch, sofa, rug" or "el salón: Image 1, Image 3"
          const heading = headMatch[1].trim();
          const refs = headMatch[2];
          // Split the refs by comma into individual items
          const items = refs.split(/,\s*/).map((ref) => {
            const r = ref.trim();
            // Convert "Image N" references to alt text
            const m = r.match(/^(?:image|img|label|pic|#)\s*(\d+)$/i);
            if (m) {
              const idx = parseInt(m[1], 10) - 1;
              if (idx >= 0 && idx < imgLabels.length) return imgLabels[idx].alt || `Image ${idx + 1}`;
            }
            return r;
          }).filter(Boolean);
          // Output EACH item as its own line: "heading: item" so each creates a separate drag task
          for (const item of items) {
            expandedLines.push(heading + ": " + item);
          }
        } else {
          // Single line "Image N" reference
          const m = t.match(/^(?:image|img|label|pic|#)\s*(\d+)$/i);
          if (m) {
            const idx = parseInt(m[1], 10) - 1;
            if (idx >= 0 && idx < imgLabels.length) {
              expandedLines.push(imgLabels[idx].alt || `Image ${idx + 1}`);
              continue;
            }
          }
          expandedLines.push(t);
        }
      }
      text = expandedLines.join("\n");
      log("image label expansion: " + expandedLines.length + " items → " + text.replace(/\n/g, " | "));
    }

    // For grouped drag (Category: label), also split comma-separated items even without image labels
    if (!hasImageLabels) {
      text = expandCommaSeparated(text);
    }

    // Word bank validation: if we have a word bank, replace any answer not in it with the closest match
    if (dragInfo && dragInfo.wordBank && dragInfo.wordBank.length && !hasImageLabels) {
      const wb = dragInfo.wordBank;
      const normWb = wb.map((w) => w.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim());
      const lines = text.split("\n");
      const HEAD_RE = /^([^:]{1,60}):\s*(.*)$/;
      const used = new Set();
      const fixedLines = lines.map((line) => {
        const t = line.trim();
        if (!t || HEAD_RE.test(t)) return line; // keep headings as-is
        const normT = t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
        // Exact match
        const exact = normWb.findIndex((w, i) => w === normT && !used.has(i));
        if (exact >= 0) { used.add(exact); return wb[exact]; }
        // Fuzzy: find best substring match
        let bestIdx = -1, bestScore = 0;
        normWb.forEach((w, i) => {
          if (used.has(i)) return;
          const s = w.includes(normT) ? normT.length / w.length : normT.includes(w) ? w.length / normT.length : 0;
          if (s > bestScore) { bestScore = s; bestIdx = i; }
        });
        if (bestIdx >= 0 && bestScore > 0.5) {
          log(`  word bank fix: "${t}" → "${wb[bestIdx]}" (${Math.round(bestScore * 100)}% match)`);
          used.add(bestIdx);
          return wb[bestIdx];
        }
        return line; // keep original if no match
      });
      text = fixedLines.join("\n");
    }
  }

  box.value = text; save();
  const lines = text.split("\n");
  if ($("savestudy").checked) saveStudy(tab, pageText, mode, inventory, transcripts, lines);

  // Count items per category for grouped drag answers
  const HEAD_RE_STATUS = /^([^:]{1,60}):\s*(.+)$/;
  const catCounts = {};
  lines.forEach((l) => {
    const m = l.trim().match(HEAD_RE_STATUS);
    if (m) { const cat = m[1].trim(); catCounts[cat] = (catCounts[cat] || 0) + 1; }
  });
  const catKeys = Object.keys(catCounts);

  let msg = `Got ${lines.length} item(s)` + (inventory ? ` for ${inventory.length} fields` : "") + ".";
  if (catKeys.length) {
    msg += "\n" + catKeys.map((c) => `  ${c}: ${catCounts[c]} item(s)`).join("\n");
  }
  let kind = "ok";
  if (dragInfo && dragInfo.count && !catKeys.length && lines.filter((l) => l.trim()).length !== dragInfo.count) {
    msg += ` ⚠ You have ${lines.filter((l) => l.trim()).length} answers for ${dragInfo.count} drop zones — check before filling.`;
    kind = "warn";
  }
  if (inventory && lines.length !== inventory.length) { msg += ` ⚠ Line count doesn't match — check before filling.`; kind = "warn"; }
  if (transcripts) msg += "\n\nHeard:\n" + transcripts.map((t) => `${t.num}) ${t.text}`).join("\n");
  if (dragInfo && dragInfo.imageDesc) msg += "\n\n📋 Used Image Description from the page.";
  setStatus(msg, kind);
  return { ok: true };
}

// ---------------- short response solve ----------------
async function solveShortResponse(tab, key) {
  setStatus("Reading the page…");
  // Get page text from all frames
  const texts = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => document.body ? document.body.innerText : "" });
  const pageText = texts.map((r) => r.result || "").sort((a, b) => b.length - a.length)[0] || "";
  if (!pageText.trim()) { setStatus("Couldn't read any text from this page.", "err"); return null; }

  // Take a screenshot for context
  let shots = [];
  try { shots = await captureShots(tab, $("fullpage").checked); } catch (e) { log("screenshot failed: " + e.message); }

  // Find text boxes on the page to know how many questions there are
  const fields = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
    const boxes = [...document.querySelectorAll("textarea, [contenteditable=true], iframe[id*=mce], div[role=textbox]")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    });
    return boxes.length;
  } });
  const fieldCount = Math.max(...fields.map((r) => r.result || 0), 0);

  // Build the reference context
  const refUrl = ($("refurl") && $("refurl").value.trim()) || "";
  const refNote = refUrl
    ? `\n\nREFERENCE SOURCE: The student's textbook is "${refUrl}". Use your knowledge of this textbook (OpenStax World History, or whatever this is) to give accurate, specific answers with real historical facts, names, and events from the book.`
    : "";

  setStatus("Asking Claude…");
  const content = shots.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }));
  const multi = fieldCount > 1;
  content.push({ type: "text", text:
    `PAGE TEXT:\n${pageText.slice(0, 12000)}\n${refNote}\n\n` +
    (multi
      ? `There are ${fieldCount} questions on this page. Answer each one separately. Format:\n1. [answer to question 1]\n2. [answer to question 2]\netc.\nWrite 2-4 sentences per answer. Output ONLY the numbered answers.`
      : `Answer the question on this page. Write 2-4 sentences. Output ONLY the answer text.`) });

  let raw;
  try { raw = await callClaude(key, SHORT_RESPONSE_SYSTEM, null, [{ role: "user", content }], 16000); }
  catch (e) { setStatus(e.message, "err"); return null; }

  const text = stripFences(raw);
  box.value = text; save();

  // For single-question pages, try to fill the text box directly
  if (!multi && fieldCount === 1) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: (answer) => {
        // Try textarea first
        const ta = document.querySelector("textarea:not([readonly])");
        if (ta && ta.getBoundingClientRect().width > 0) {
          const proto = HTMLTextAreaElement.prototype;
          Object.getOwnPropertyDescriptor(proto, "value").set.call(ta, answer);
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.dispatchEvent(new Event("change", { bubbles: true }));
          return;
        }
        // Try contenteditable
        const ce = document.querySelector("[contenteditable=true], div[role=textbox]");
        if (ce && ce.getBoundingClientRect().width > 0) {
          ce.focus();
          ce.innerHTML = answer.replace(/\n/g, "<br>");
          ce.dispatchEvent(new Event("input", { bubbles: true }));
          return;
        }
        // Try TinyMCE iframe
        const mce = document.querySelector("iframe[id*=mce]");
        if (mce && mce.contentDocument && mce.contentDocument.body) {
          mce.contentDocument.body.innerHTML = `<p>${answer.replace(/\n/g, "</p><p>")}</p>`;
        }
      }, args: [text] });
    } catch (e) { log("auto-fill failed: " + e.message); }
  }

  const lines = text.split("\n").filter((l) => l.trim());
  setStatus(`Got ${multi ? fieldCount + " answers" : "answer"} (${lines.length} line${lines.length > 1 ? "s" : ""}).` +
    (!multi && fieldCount === 1 ? " Filled the text box." : multi ? " Copy each answer to its box." : " Paste into the answer box."), "ok");
  return { ok: true };
}

async function solveClicked(forceFill = false) {
  if (busy) return;
  busy = true; setSolveLoading(true);
  try {
    const r = await solve();
    if (r && (forceFill || $("autofill").checked)) {
      setSolveLoading(true, "Filling…");
      const before = statusEl.textContent;
      await go("fill");
      if (/Heard:/.test(before)) statusEl.textContent += "\n\n" + before.slice(before.indexOf("Heard:"));
    }
  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { busy = false; setSolveLoading(false); }
}
$("solve").addEventListener("click", () => solveClicked(false));

// ---------------- grab page audio → transcribe → solve ----------------
// Finds audio URLs on the page, downloads them, transcribes, and sends to Claude.
function findPageMediaUrls() {
  const AUDIO_RE = /\.(mp3|m4a|ogg|wav|aac)(\?|#|$)/i;
  const VIDEO_RE = /\.(mp4|m4v|mov|avi|mkv|webm)(\?|#|$)/i;
  const audio = [], video = [], embeds = [];
  const seen = new Set();
  const add = (list, u) => { try { const h = new URL(u, location.href).href; if (!seen.has(h)) { seen.add(h); list.push(h); } } catch {} };
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };

  // ONLY grab media elements currently visible in the DOM — not stale cached ones from previous pages.
  // Step 1: visible <audio> and <video> elements + their <source> children
  document.querySelectorAll("audio").forEach((el) => {
    if (!vis(el) && !el.closest("[style*='display']")) return; // skip hidden ones cautiously
    if (el.currentSrc) add(audio, el.currentSrc);
    if (el.src) add(audio, el.src);
    el.querySelectorAll("source").forEach((s) => { if (s.src) add(audio, s.src); });
  });
  document.querySelectorAll("video").forEach((el) => {
    if (el.currentSrc) add(video, el.currentSrc);
    if (el.src) add(video, el.src);
    el.querySelectorAll("source").forEach((s) => { if (s.src) add(video, s.src); });
  });

  // Step 2: YouTube/Vimeo iframes
  document.querySelectorAll("iframe[src]").forEach((el) => {
    const s = el.src || "";
    if (/youtube\.com\/embed|player\.vimeo|dailymotion/i.test(s)) add(embeds, s);
  });
  document.querySelectorAll("a[href]").forEach((el) => {
    if (/youtube\.com\/watch|youtu\.be\//i.test(el.href) && vis(el)) add(embeds, el.href);
  });

  // Step 3: Only if we found nothing from live DOM elements, scan visible elements' attributes
  // (this catches pages that hide the <audio>/<video> src in data attributes)
  if (!audio.length && !video.length && !embeds.length) {
    document.querySelectorAll("*").forEach((el) => {
      if (!vis(el)) return; // only visible elements
      for (const attr of el.attributes) {
        const matches = attr.value.match(/[^\s"'()]+\.(mp3|m4a|ogg|wav|aac|webm|mp4|m4v)(\?[^\s"'()]*)?/gi);
        if (matches) matches.forEach((m) => {
          if (VIDEO_RE.test(m)) add(video, m);
          else add(audio, m);
        });
      }
    });
  }

  // Step 4: Last resort — check network log, but ONLY entries from the last 60 seconds
  // (avoids picking up stale audio from previous exercises on SPAs)
  if (!audio.length && !video.length && !embeds.length) {
    const now = performance.now();
    performance.getEntriesByType("resource").forEach((e) => {
      if (now - e.startTime > 60000) return; // skip anything older than 60s
      if (VIDEO_RE.test(e.name)) add(video, e.name);
      else if (AUDIO_RE.test(e.name) || e.initiatorType === "media") add(audio, e.name);
    });
  }

  const hasVideo = document.querySelectorAll("video").length > 0 || embeds.length > 0 || video.length > 0;
  return { audio, video, embeds, hasVideo };
}

$("grabAudio").addEventListener("click", async () => {
  if (busy) return;
  busy = true; $("solve").disabled = true;
  const grabBtn = $("grabAudio"); grabBtn.classList.add("busy");
  try {
    const tab = await activeTab();
    if (!tab) { setStatus("Couldn't find the activity tab.", "err"); return; }
    newLog("Grab audio", tab);
    setStatus("Looking for audio on the page…");

    // First click all play buttons to make the browser load media files
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
        document.querySelectorAll("button, a, [role=button]").forEach((el) => {
          const t = (el.textContent || el.value || "").trim().toLowerCase();
          if (/^(play|reproducir|listen|▶)/.test(t) && t.length < 20) el.click();
        });
        // Also try to trigger video players
        document.querySelectorAll("video").forEach((v) => { try { v.play(); setTimeout(() => v.pause(), 500); } catch {} });
      } });
      await sleep(2000);
    } catch (e) { log("play-all failed: " + e.message); }

    // Find audio/video URLs in all frames
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: findPageMediaUrls });
    const allAudio = [], allVideo = [], allEmbeds = [];
    let hasVideo = false;
    for (const r of res) {
      if (!r.result) continue;
      allAudio.push(...(r.result.audio || []));
      allVideo.push(...(r.result.video || []));
      allEmbeds.push(...(r.result.embeds || []));
      if (r.result.hasVideo) hasVideo = true;
    }
    // If page has a video player, grab only video + embeds (skip stale audio clips from other exercises)
    // If page has only audio (listening exercise), grab only audio
    let urls;
    if (hasVideo) {
      urls = [...new Set([...allVideo, ...allEmbeds])];
      log(`video page — found ${urls.length} video(s), skipping ${allAudio.length} audio clip(s)`);
    } else {
      urls = [...new Set(allAudio)];
      log(`audio page — found ${urls.length} audio clip(s), skipping ${allVideo.length} video(s)`);
    }
    log(`URLs: ${urls.join(", ").slice(0, 300)}`);

    if (!urls.length) {
      setStatus("No audio or video files found on this page. Try:\n• Click each PLAY button first, then Grab audio again\n• Use Solve with AI (with audio transcription on) to record from play buttons\n• Upload audio/video files with the Upload button", "warn");
      return;
    }

    setStatus(`Found ${urls.length} media file${urls.length > 1 ? "s" : ""}. Downloading…`);

    // Separate YouTube/embed URLs from direct media files
    const ytUrls = urls.filter((u) => /youtube\.com|youtu\.be|player\.vimeo/i.test(u));
    const directUrls = urls.filter((u) => !ytUrls.includes(u));

    // Try to get YouTube captions/transcript
    const ytTranscripts = [];
    for (const yt of ytUrls) {
      log(`  YouTube/embed: ${yt}`);
      try {
        // Extract video ID and try to fetch captions via the page
        const [captionRes] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: async (url) => {
          // Extract YouTube video ID
          const m = url.match(/(?:embed\/|watch\?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
          if (!m) return { error: "not a YouTube URL" };
          const vid = m[1];
          try {
            // Fetch the video page to find caption tracks
            const page = await (await fetch(`https://www.youtube.com/watch?v=${vid}`)).text();
            const capMatch = page.match(/"captionTracks":\s*(\[.*?\])/);
            if (!capMatch) return { error: "no captions found" };
            const tracks = JSON.parse(capMatch[1]);
            // Prefer Spanish, then English, then first available
            const track = tracks.find((t) => /es/.test(t.languageCode)) || tracks.find((t) => /en/.test(t.languageCode)) || tracks[0];
            if (!track || !track.baseUrl) return { error: "no usable caption track" };
            const xml = await (await fetch(track.baseUrl)).text();
            // Parse the XML captions
            const lines = [...xml.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((m) => m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"'));
            return { text: lines.join(" "), lang: track.languageCode };
          } catch (e) { return { error: e.message }; }
        }, args: [yt] });
        const r = captionRes.result;
        if (r && r.text) {
          ytTranscripts.push({ num: ytTranscripts.length + 1, text: r.text });
          log(`  YouTube caption (${r.lang}): "${r.text.slice(0, 100)}…"`);
        } else {
          log(`  YouTube caption failed: ${r && r.error}`);
        }
      } catch (e) { log(`  YouTube error: ${e.message}`); }
    }

    // Download direct media files
    const blobs = [];
    for (let i = 0; i < directUrls.length; i++) {
      try {
        const [dl] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: async (url) => {
          try {
            const r = await fetch(url);
            const buf = await r.arrayBuffer();
            return { data: Array.from(new Uint8Array(buf)), type: r.headers.get("content-type") || "audio/mpeg" };
          } catch (e) { return { error: e.message }; }
        }, args: [directUrls[i]] });
        const r = dl.result;
        if (r && r.data) {
          blobs.push({ num: i + 1, blob: new Blob([new Uint8Array(r.data)], { type: r.type }), url: directUrls[i] });
          log(`  downloaded ${i + 1}: ${directUrls[i].slice(-40)} (${(r.data.length / 1024).toFixed(0)} KB)`);
        } else {
          log(`  failed ${i + 1}: ${r && r.error}`);
        }
      } catch (e) { log(`  download error ${i + 1}: ${e.message}`); }
    }

    if (!blobs.length && !ytTranscripts.length) {
      setStatus("Found media URLs but couldn't download or transcribe them. Try the Upload button with manually downloaded files.", "err");
      return;
    }

    // Transcribe downloaded audio/video files
    const transcripts = [];
    for (const b of blobs) {
      setStatus(`Transcribing clip ${b.num} of ${blobs.length}…`);
      try {
        const clips = [{ num: b.num, blob: b.blob }];
        const result = await transcribeClips(clips, (t) => setStatus(t), $("audiolang").value);
        transcripts.push({ num: b.num, text: result[0].text });
        log(`  clip ${b.num}: "${result[0].text}"`);
      } catch (e) {
        transcripts.push({ num: b.num, text: "(failed: " + e.message + ")" });
      }
    }
    // Add YouTube/embed transcripts (already text, no Whisper needed)
    for (const yt of ytTranscripts) {
      transcripts.push({ num: transcripts.length + 1, text: yt.text });
    }

    // Ask Claude for answers
const key = cleanApiKey($("apikey").value);
    if (!key) {
      const transText = transcripts.map((t) => `${t.num}. ${t.text}`).join("\n");
      box.value = transText; save();
      setStatus(`Transcribed ${transcripts.length} clip${transcripts.length > 1 ? "s" : ""} (no API key — transcripts only).\n\n${transText}`, "warn");
      return;
    }

    setStatus("Reading page and asking Claude…");
    let pageText = "";
    let shots = [];
    try {
      const texts = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => document.body ? document.body.innerText : "" });
      pageText = texts.map((r) => r.result || "").sort((a, b) => b.length - a.length)[0] || "";
    } catch (e) { log("page read failed: " + e.message); }
    try { shots = await captureShots(tab, $("fullpage").checked); } catch (e) { log("screenshot failed: " + e.message); }

    const content = shots.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }));
    const isDrag = modeSel.value === "drag";
    const audioInstr = isDrag
      ? `This is an AUDIO + DRAG MATCHING exercise. Each audio clip describes a specific part of the image. The labels are clip NUMBERS. Match each number to the drop zone whose arrow points to what that clip describes.\n\nFor each transcript, identify the KEY NOUN (balcón, jardín, ascensor, escalera, patio, etc.), find that object in the image, and put that clip's number in the drop zone pointing to it.\n\nOutput ONLY the clip numbers, one per line, in drop-zone order (left to right, top to bottom). No words, no explanations.`
      : `Use the audio transcripts to answer. Each transcript is what was said in that clip number.`;
    content.push({ type: "text", text:
      `MODE: ${isDrag ? "DRAG" : modeSel.value === "fields" ? "FIELDS" : "SHORT RESPONSE"}\n\n` +
      `PAGE TEXT:\n${pageText.slice(0, 10000)}\n\n` +
      `AUDIO TRANSCRIPTS (by clip number):\n${transcripts.map((t) => `${t.num}: ${t.text}`).join("\n")}\n\n` +
      audioInstr });

    try {
      const raw = await callClaude(key, SYSTEM, null, [{ role: "user", content }], 16000);
      const text = modeSel.value === "drag" ? cleanDragResponse(raw) : stripFences(raw);
      box.value = text; save();
      setStatus(`Done — ${transcripts.length} clips transcribed and answered.\n\nHeard:\n${transcripts.map((t) => `${t.num}) ${t.text}`).join("\n")}`, "ok");
    } catch (e) {
      const transText = transcripts.map((t) => `${t.num}. ${t.text}`).join("\n");
      box.value = transText; save();
      setStatus(`Transcribed but Claude failed: ${e.message}\n\n${transText}`, "warn");
    }
  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { busy = false; $("solve").disabled = false; grabBtn.classList.remove("busy"); }
});

// ---------------- upload audio → transcribe → solve ----------------
$("uploadAudio").addEventListener("click", () => $("audioFiles").click());
$("audioFiles").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";  // reset so the same files can be re-selected
  if (!files.length) return;
  if (busy) return;
  busy = true; $("solve").disabled = true;
  try {
    // Sort files by name so clip order matches question order
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    setStatus(`Transcribing ${files.length} audio file${files.length > 1 ? "s" : ""}…`);
    newLog("Upload audio", null);

    const transcripts = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setStatus(`Transcribing file ${i + 1} of ${files.length}: ${f.name}…`);
      log(`file ${i + 1}: ${f.name} (${(f.size / 1024).toFixed(0)} KB, ${f.type})`);
      try {
        const blob = new Blob([await f.arrayBuffer()], { type: f.type || "audio/webm" });
        const clips = [{ num: i + 1, blob }];
        const result = await transcribeClips(clips, (t) => setStatus(t), $("audiolang").value);
        transcripts.push({ num: i + 1, name: f.name, text: result[0].text });
        log(`  → "${result[0].text}"`);
      } catch (err) {
        transcripts.push({ num: i + 1, name: f.name, text: "(failed: " + err.message + ")" });
        log(`  → error: ${err.message}`);
      }
    }

    // Show transcriptions
    const transText = transcripts.map((t) => `${t.num}. ${t.text}`).join("\n");
    setStatus(`Transcribed ${transcripts.length} clip${transcripts.length > 1 ? "s" : ""}.\n\n${transText}`, "ok");

    // Now ask Claude for answers if we have an API key
const key = cleanApiKey($("apikey").value);
    if (!key) {
      box.value = transText; save();
      setStatus(`Transcribed ${transcripts.length} clip${transcripts.length > 1 ? "s" : ""} (no API key — showing transcripts only).\n\n${transText}`, "warn");
    } else {
      // Read the page for context
      setStatus("Reading the page for context…");
      const tab = await activeTab();
      let pageText = "";
      let shots = [];
      if (tab) {
        try {
          const texts = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => document.body ? document.body.innerText : "" });
          pageText = texts.map((r) => r.result || "").sort((a, b) => b.length - a.length)[0] || "";
        } catch (e) { log("page read failed: " + e.message); }
        try { shots = await captureShots(tab, false); } catch (e) {}
      }

      setStatus("Asking Claude for answers…");
      const content = shots.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }));
      content.push({ type: "text", text:
        (pageText ? `PAGE TEXT:\n${pageText.slice(0, 10000)}\n\n` : "") +
        `AUDIO TRANSCRIPTS (by clip number):\n${transcripts.map((t) => `${t.num}: ${t.text}`).join("\n")}\n\n` +
        `Answer each question based on the audio transcripts and the page context. Output the answers in the format the activity expects (use the MODE shown on the page).` });

      try {
        const raw = await callClaude(key, SYSTEM, null, [{ role: "user", content }], 16000);
        const text = stripFences(raw);
        box.value = text; save();
        const lines = text.split("\n").filter((l) => l.trim());
        setStatus(`Got ${lines.length} answer${lines.length > 1 ? "s" : ""} from ${transcripts.length} audio clip${transcripts.length > 1 ? "s" : ""}.\n\nHeard:\n${transcripts.map((t) => `${t.num}) ${t.text}`).join("\n")}`, "ok");
      } catch (err) {
        // Still show the transcripts even if Claude fails
        box.value = transText; save();
        setStatus(`Transcribed but couldn't get answers: ${err.message}\n\n${transText}`, "warn");
      }
    }
  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { busy = false; $("solve").disabled = false; }
});

// keyboard shortcut (Alt+Shift+S) from background.js
chrome.runtime.onMessage.addListener((m) => { if (m && m.type === "solveFill") { chrome.storage.session.remove("pendingSolve"); solveClicked(true); } });
chrome.storage.session.get("pendingSolve", (d) => {
  if (d.pendingSolve && Date.now() - d.pendingSolve < 5000) { chrome.storage.session.remove("pendingSolve"); solveClicked(true); }
});

// ---------------- study list ----------------
function activityTitle(tab, pageText) {
  const lines = pageText.split("\n").map((l) => l.trim()).filter((l) => l.length > 3 && l.length < 90);
  // prefer lines that look like an exercise title in any language
  const titled = lines.find((l) => /^(Práctica|Actividad|Exercice|Übung|Esercizio|Exercise|Activity|Problem|Question|Section|Lesson|Chapter|Unit|[A-Z]\. |\d+\.\d+ )/i.test(l));
  const base = (titled || lines[0] || tab.title || "Activity").slice(0, 70);
  const host = (() => { try { return new URL(tab.url).hostname.replace(/^www\./, ""); } catch (e) { return ""; } })();
  return host && !base.includes(host) ? `${base} · ${host}` : base;
}
function saveStudy(tab, pageText, mode, inventory, transcripts, lines) {
  const pairs = [];
  if (inventory) {
    inventory.forEach((it, i) => {
      const a = (lines[i] || "").trim(); if (!a) return;
      let q = it.context || `Question ${it.label || it.line}`;
      const t = transcripts && transcripts.find((x) => x.num === it.label);
      if (t) q = `🔊 "${t.text}"`;
      if (it.options && it.options.length && !t) q += `  [${it.options.join(" / ")}]`;
      pairs.push({ q, a });
    });
  } else {
    let head = null;
    lines.forEach((l) => {
      const t = l.trim(); if (!t) return;
      const m = t.match(/^([^:]{1,60}):\s*(.*)$/);
      if (m) { head = m[1].trim(); if (m[2]) pairs.push({ q: m[2], a: head }); }
      else if (head) pairs.push({ q: t, a: head });
      else pairs.push({ q: `Drop box ${pairs.length + 1}`, a: t });
    });
  }
  if (!pairs.length) return;
  const title = activityTitle(tab, pageText);
  chrome.storage.local.get("study", (d) => {
    const study = d.study || {};
    study[title] = { updated: Date.now(), pairs };
    chrome.storage.local.set({ study, studyCurrent: title });
  });
}

let studyView = "cards", cardIdx = 0, flipped = false, order = null;
function renderStudy() {
  chrome.storage.local.get(["study", "studyCurrent"], (d) => {
    const study = d.study || {};
    const names = Object.keys(study).sort((a, b) => study[b].updated - study[a].updated);
    const sel = $("sets");
    const prev = sel.value || d.studyCurrent;
    sel.replaceChildren(...names.map((n) => new Option(n, n)));
    if (names.includes(prev)) sel.value = prev;
    const body = $("studyBody");
    if (!names.length) { body.innerHTML = `<p class="empty">Solve an activity and its questions and answers land here as flashcards.</p>`; return; }
    const pairs = (study[sel.value] || study[names[0]]).pairs;
    if (!pairs.length) { body.innerHTML = `<p class="empty">This activity has no saved answers.</p>`; return; }
    if (!order || order.length !== pairs.length) order = pairs.map((_, i) => i);
    if (studyView === "list") {
      body.innerHTML = `<div class="list">${pairs.map((p) => `<div>${esc(p.q)}<br><b>${esc(p.a)}</b></div>`).join("")}</div>`;
      return;
    }
    cardIdx = Math.min(cardIdx, pairs.length - 1);
    const p = pairs[order[cardIdx]];
    body.innerHTML = `<div class="flashcard" id="card"><div class="q">${esc(p.q)}</div>${flipped ? `<div class="a">${esc(p.a)}</div>` : `<small>Click to reveal</small>`}</div>
      <div class="row"><button class="btn" id="prevC">Previous</button><button class="btn" id="nextC">Next</button></div>
      <div class="count">${cardIdx + 1} / ${pairs.length}</div>`;
    const card = $("card");
    card.tabIndex = 0; // make it focusable for keyboard nav
    card.onclick = () => { flipped = !flipped; renderStudy(); };
    card.focus();
    $("prevC").onclick = () => { cardIdx = (cardIdx - 1 + pairs.length) % pairs.length; flipped = false; renderStudy(); };
    $("nextC").onclick = () => { cardIdx = (cardIdx + 1) % pairs.length; flipped = false; renderStudy(); };
  });
}
// Keyboard navigation for flashcards (arrow keys + space)
document.addEventListener("keydown", (e) => {
  if (studyView !== "cards" || !document.getElementById("studyTab")?.classList.contains("on")) return;
  if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); $("nextC")?.click(); }
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); $("prevC")?.click(); }
  else if (e.key === " ") { e.preventDefault(); $("card")?.click(); }
});
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
$("sets").addEventListener("change", () => { cardIdx = 0; flipped = false; order = null; chrome.storage.local.set({ studyCurrent: $("sets").value }); renderStudy(); });
const setView = (v) => {
  studyView = v;
  ["viewCards", "viewList"].forEach((id) => {
    const el = $(id), active = (id === "viewCards" && v === "cards") || (id === "viewList" && v === "list");
    el.style.fontWeight = active ? "600" : "";
    el.style.background = active ? "var(--accent-soft)" : "";
    el.style.color = active ? "var(--accent)" : "";
  });
  renderStudy();
};
$("viewCards").addEventListener("click", () => setView("cards"));
$("viewList").addEventListener("click", () => setView("list"));
$("shuffle").addEventListener("click", () => {
  if (!order) return;
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  cardIdx = 0; flipped = false; setView("cards");
});
$("exportCsv").addEventListener("click", () => chrome.storage.local.get("study", (d) => {
  const study = d.study || {};
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const rows = [["Activity", "Question", "Answer"].map(q).join(",")];
  Object.entries(study).forEach(([t, s]) => s.pairs.forEach((p) => rows.push([t, p.q, p.a].map(q).join(","))));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + rows.join("\n")], { type: "text/csv" }));
  a.download = "study-list.csv";
  a.click();
}));
// Export for Anki (tab-separated .txt that Anki imports directly)
$("exportAnki").addEventListener("click", () => chrome.storage.local.get("study", (d) => {
  const study = d.study || {};
  const rows = [];
  Object.entries(study).forEach(([title, s]) => s.pairs.forEach((p) => {
    // Anki format: front<TAB>back<TAB>tags
    const front = String(p.q).replace(/\t/g, " ");
    const back = String(p.a).replace(/\t/g, " ");
    const tag = title.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    rows.push(`${front}\t${back}\t${tag}`);
  }));
  if (!rows.length) { setStatus("No study data to export.", "warn"); return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/plain" }));
  a.download = "study-anki.txt";
  a.click();
  setStatus(`Exported ${rows.length} cards for Anki. Import with File → Import in Anki.`, "ok");
}));
$("delSet").addEventListener("click", () => {
  const name = $("sets").value; if (!name || !confirm(`Delete "${name}" from your study list?`)) return;
  chrome.storage.local.get("study", (d) => { const s = d.study || {}; delete s[name]; chrome.storage.local.set({ study: s }, renderStudy); });
});

// ---------------- graph inspector ----------------
$("inspect").addEventListener("click", async () => {
  const tab = await activeTab();
  setStatus("Inspecting the graph…");
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, world: "MAIN", func: inspectGraph });
    const frames = res.map((r) => ({ frameId: r.frameId, ...(r.result || {}) }));
    const withGraph = frames.filter((f) => f.containers && f.containers.length);
    const report = { made: new Date().toISOString(), extension: chrome.runtime.getManifest().version, frames: withGraph.length ? withGraph : frames.map((f) => ({ frameId: f.frameId, url: f.url, globals: f.globals })) };
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 1)], { type: "application/json" }));
    a.download = "graph-inspect.json";
    a.click();
    setStatus(withGraph.length
      ? `Saved graph-inspect.json (${withGraph.length} graph area${withGraph.length > 1 ? "s" : ""} found). Upload it in the chat.`
      : "Saved graph-inspect.json, but no graph area was detected. Upload it anyway; it still shows how the page is built.", withGraph.length ? "ok" : "warn");
  } catch (e) { setStatus("Error: " + e.message, "err"); }
});

// ---------------- WebAssign: solve the whole page, then click + type / draw ----------------
const qLabel = (it) => {
  const head = (it.question ? "Q" + it.question : it.kind) + (it.letter ? ` (${it.letter})` : "");
  const lbl = (it.label || "").trim();
  const rest = (lbl || it.part || it.near || "").replace(/^\(?[a-z]{1,3}\)\s*/i, "").replace(/Press Space or Enter to edit this math answer\.?/i, "").trim().slice(0, 44);
  return rest ? `${head} ${rest}` : head;
};
// what a WebAssign answer looks like as plain text, whatever shape Claude gave it
const plainOf = (a) => (a == null ? "" : Array.isArray(a) ? a.join("; ") : typeof a === "object" ? String(a.plain ?? a.typed ?? "") : String(a));
let waAnswers = null, waItems = null;
async function detectWebAssign(tab) {
  if (!isWebAssign(tab)) return null;
  const onlyVisible = $("scope").value === "visible";
  const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: waScan, args: [onlyVisible] });
  const r = res[0] && res[0].result;
  if (r && !r.count && r.offscreen) { setStatus(`Nothing on screen to solve (${r.offscreen} answer spots are further down). Scroll to the questions, or set “Solve” to Whole page.`, "warn"); throw new Error("__handled__"); }
  if (r && r.count) log(`scan: ${r.questionCount} questions, ${r.count} answer spots` + (onlyVisible ? " (on screen only)" : "") + " — " + Object.entries(r.perQuestion || {}).map(([k, v]) => `${k}:${v}`).join(" "));
  if (r && r.uncovered && r.uncovered.length) r.uncovered.forEach((u) => log(`   ⚠ Q${u.number} has NO detected answer spot — “${u.text}” — html: ${u.html}`));
  if (r && r.missingParts && r.missingParts.length) r.missingParts.forEach((m) => {
    log(`   ⚠ Q${m.number} (${m.part}) has NO detected answer spot — “${m.text}”`);
    log(`      inputs in Q${m.number}: ${(m.inputs || []).join(" | ") || "(none)"}`);
    log(`      part html: ${m.html}`);
  });
  return r && r.count ? r : null;
}
async function solveWebAssign(tab, key, wa) {
  const t0 = Date.now();
  let shots = [];
  const shotNotes = [];
  // multiple choice with pictures or math: put A/B/C stickers on the choices and photograph each group up close
  const visualGroups = wa.items.filter((i) => (i.kind === "radio" || i.kind === "checkbox") && i.pictures).map((i) => i.id);
  if (visualGroups.length) {
    setStatus(`Photographing ${visualGroups.length} picture question${visualGroups.length > 1 ? "s" : ""} with lettered choices…`);
    try {
      const run1 = async (func, args) => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args }))[0].result;
      await run1(waChoiceStickers, [true, visualGroups]);
      const scroll0 = await run1(() => scrollY, []);
      for (const id of visualGroups.slice(0, 8)) {
        const frame = await run1(waFrameChoices, [id]);
        await sleep(350);
        const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 80 });
        shots.push(await cropShot(url, frame));
        const it = wa.items.find((x) => x.id === id);
        shotNotes.push(`Image ${shots.length}: ${qLabel(it)} — the yellow letters on the choices are the option letters for field ${id}.`);
        await sleep(550);   // Chrome allows ~2 captures per second
      }
      await run1(waChoiceStickers, [false, []]);
      await run1((y) => scrollTo(0, y), [scroll0]);
      log(`photographed ${shots.length} lettered choice group(s)`);
    } catch (e) { log("choice photos failed: " + e.message); try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waChoiceStickers, args: [false, []] }); } catch (x) {} }
  }
  if (wa.needsImages && !shots.length) { setStatus("Question has a graph/picture — capturing it…"); try { shots = await captureShots(tab, false); } catch (e) {} }
  const fields = wa.items.map(({ id, kind, question, part, label, near, options, current }) => ({ id, kind, question, part, ...(label ? { label } : {}), near, ...(options ? { options } : {}), ...(current ? { current } : {}) }));
  const content = shots.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }));
  content.push({ type: "text", text: (shotNotes.length ? shotNotes.join("\n") + "\n\n" : "") + `PAGE TEXT:\n${wa.text}\n\nFIELDS:\n${JSON.stringify(fields)}\n\nReply with only the JSON object (${wa.items.length} keys). Make it compact: minified JSON on one line, MathML with no spaces between tags, and no explanations — every extra character risks running past the length limit.` });

  const kinds = {}; wa.items.forEach((i) => (kinds[i.kind] = (kinds[i.kind] || 0) + 1));
  const perQ = Object.entries(wa.perQuestion || {}).map(([k, v]) => `${k}: ${v}`).join(", ");
  if (wa.uncovered && wa.uncovered.length) log("coverage warning: " + wa.uncovered.map((u) => "Q" + u.number).join(", "));
  setStatus(`Solving ${Object.keys(wa.perQuestion || {}).length} of ${wa.questionCount || "?"} questions, ${wa.items.length} answer spots (${Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(", ")})…\n${perQ}`);
  let raw = await callClaude(key, WA_SYSTEM, content, null, 32000);
  let obj = parseObj(raw) || {};
  const want = wa.items.map((i) => i.id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const missing = want.filter((id) => obj[id] === undefined);
    if (!missing.length) break;
    setStatus(`Getting ${missing.length} answer${missing.length > 1 ? "s" : ""} that were skipped…`);
    const more = await callClaude(key, WA_SYSTEM, null, [{ role: "user", content }, { role: "assistant", content: raw },
      { role: "user", content: `You skipped these fields: ${missing.join(", ")}. Answer ONLY those, as one JSON object with exactly those keys.` }]);
    Object.assign(obj, parseObj(more) || {});
  }
  const stillMissing = want.filter((id) => obj[id] === undefined);
  waAnswers = obj; waItems = wa.items;
  const optText = (it, L) => { const o = (it.options || []).find((x) => x.startsWith(String(L).trim().toUpperCase() + ")")); return o || L; };
  const shownOf = (it) => {
    const a = obj[it.id];
    if (a === undefined || a === null) return "";
    if (it.kind === "graph") return (a && a.plain) ? a.plain : "graph";
    if ((it.kind === "radio" || it.kind === "select") && typeof a === "string") return optText(it, a);
    if (it.kind === "checkbox" && Array.isArray(a)) return a.map((L) => optText(it, L)).join("; ");
    return plainOf(a);
  };
  // the answer box is now purely line by line: one answer per field, in fill order, nothing else
  box.value = wa.items.map((it) => shownOf(it) || "").join("\n"); save();
  // a labelled map of which line is which goes to the log, so you can still trace them
  wa.items.forEach((it, i) => log(`line ${i + 1} — ${qLabel(it)}: ${shownOf(it) || "(none)"}`));
  if ($("savestudy").checked) {
    const pairs = wa.items.filter((it) => obj[it.id] !== undefined).map((it) => { const a = obj[it.id]; return { q: qLabel(it) + (it.near && !qLabel(it).includes(it.near.slice(0, 20)) ? " — " + it.near.slice(0, 120) : ""), a: plainOf(a) }; });
    chrome.storage.local.get("study", (d) => { const s = d.study || {}; const title = activityTitle(tab, wa.text); s[title] = { updated: Date.now(), pairs }; chrome.storage.local.set({ study: s, studyCurrent: title }); });
  }
  const missed = [...(wa.uncovered || []).map((u) => "Q" + u.number), ...(wa.missingParts || []).filter((m) => !(wa.uncovered || []).some((u) => u.number === m.number)).map((m) => `Q${m.number} (${m.part})`)];
  const cov = missed.length ? `\n⚠ No answer spot found for ${missed.join(", ")} — snapshots are in the debug log. Send the log and I'll add that type.` : "";
  setStatus(`Solved ${want.length - stillMissing.length} of ${want.length} answer spots in ${((Date.now() - t0) / 1000).toFixed(0)}s.` + cov +
    (stillMissing.length ? ` Still missing: ${stillMissing.join(", ")}.` : "") + " Click Fill.", stillMissing.length ? "warn" : "ok");
  return { ok: true };
}

const toolKey = (t) => { t = String(t || "").toLowerCase();
  if (/no.?sol/.test(t)) return "nosolution";
  if (/parab/.test(t)) return /horiz|sideways|x ?=/.test(t) ? "hparabola" : "parabola";
  if (/circ/.test(t)) return "circle"; if (/ray/.test(t)) return "ray"; if (/seg/.test(t)) return "segment";
  if (/line/.test(t)) return "line"; if (/point|dot/.test(t)) return "point"; return t; };

async function fillWebAssign(tab) {
  const present = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waFieldsPresent,
    args: [waItems.map((i) => i.field).filter(Boolean), waItems.filter((i) => !i.field).map((i) => i.id)] }))[0].result;
  if (!present || !present.all) {
    setStatus(`The saved answers are for a different page (${present ? present.found : 0} of ${present ? present.total : "?"} boxes match). Solving this page first…`, "warn");
    waAnswers = null; waItems = null;
    const r = await solve();
    if (!r || !waAnswers) return;
  }
  return fillWebAssignNoDebugger(tab);
}
// ---------------- Check boxes: show where every answer will go, no debugger needed ----------------
async function checkBoxes() {
  const tab = await activeTab();
  newLog("Check boxes", tab);
  if (!/webassign\.net/i.test(tab.url || "")) {
    // other sites: numbered order preview is the check
    return go("preview");
  }
  const scan = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: waScan, args: [$("scope").value === "visible"] }))[0].result;
  if (!scan || !scan.count) { setStatus("No answer boxes found on this page.", "err"); return; }
  const targets = scan.items.map((it) => ({ id: it.id, kind: it.kind, field: it.field, label: (it.question ? "Q" + it.question : it.kind) + (it.letter ? ` (${it.letter})` : "") }));
  const res = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waMarkAll, args: [targets] }))[0].result;
  let zoomNote = "";
  try { const z = await chrome.tabs.getZoom(tab.id); if (Math.abs(z - 1) > 0.01) zoomNote = `\nBrowser zoom is ${Math.round(z * 100)}%. Fill converts clicks for this, but 100% (Ctrl+0) is the most reliable.`; } catch (e) {}
  const ok = res.filter((r) => r.status === "ok").length, bad = res.filter((r) => r.status === "bad"), off = res.filter((r) => r.status === "offscreen").length, miss = res.filter((r) => r.status === "missing").length;
  res.forEach((r, i) => log(`${targets[i].label} [${targets[i].kind}] → ${r.status}${r.why ? " (" + r.why + ")" : ""}`));
  setStatus(`${scan.count} answer spots found — ${Object.entries(scan.perQuestion || {}).map(([k, v]) => `${k}: ${v}`).join(", ")}\n\n` +
    `On screen: ${ok} verified (green)${bad.length ? `, ${bad.length} blocked (red): ${bad.map((r) => targets[res.indexOf(r)].label + " — covered by " + r.why).join("; ")}` : ""}.\n` +
    (off ? `${off} further down (gray) — they're checked again right before typing.\n` : "") + (miss ? `${miss} couldn't be located.\n` : "") +
    "Markers disappear after 12 seconds." + zoomNote, bad.length || miss || zoomNote ? "warn" : "ok");
}
$("checkBoxes").addEventListener("click", checkBoxes);

// ---------------- WebAssign fill WITHOUT the debugger ----------------
const num = (v) => String(Math.round(+v * 1000) / 1000);
let GRAPH_T = {};   // learned WebAssign XML templates per shape: { "parabola|vertical": { sample, confirmed } }
chrome.storage.local.get("graphTemplates", (d) => { GRAPH_T = d.graphTemplates || {}; });
const saveTemplates = () => chrome.storage.local.set({ graphTemplates: GRAPH_T });
const tKey = (t, ps) => t + (ps ? "|" + ps : "");
function toolToKey(tool) {
  const k = toolKey(tool);
  if (k === "parabola") return tKey("parabola", "vertical");
  if (k === "hparabola") return tKey("parabola", "horizontal");
  if (k === "points" || k === "plot" || k === "dot") return "point";
  return k;
}
// split an <os> block into objects and remember one template per shape type
function learnFromXml(xml, confirmed) {
  const found = [];
  for (const m of (xml || "").matchAll(/<o>([\s\S]*?)<\/o>/g)) {
    const body = m[1], t = (body.match(/<t>([^<]+)<\/t>/) || [])[1], ps = (body.match(/<ps>([^<]+)<\/ps>/) || [])[1];
    if (!t) continue;
    const key = tKey(t, t === "parabola" ? ps : "");
    GRAPH_T[key] = { sample: "<o>" + body + "</o>", confirmed: GRAPH_T[key] && GRAPH_T[key].confirmed || !!confirmed };
    found.push(key);
  }
  saveTemplates();
  return found;
}
function fromTemplate(sample, id, points, dashed) {
  let o = sample.replace(/<id>[^<]*<\/id>/, `<id>${id}</id>`);
  points.forEach(([x, y], i) => {
    const k = i + 1;
    o = o.replace(new RegExp(`<x${k}>[^<]*</x${k}>`), `<x${k}>${num(x)}</x${k}>`).replace(new RegExp(`<dx${k}>[^<]*</dx${k}>`), `<dx${k}>${num(x)}</dx${k}>`)
         .replace(new RegExp(`<y${k}>[^<]*</y${k}>`), `<y${k}>${num(y)}</y${k}>`).replace(new RegExp(`<dy${k}>[^<]*</dy${k}>`), `<dy${k}>${num(y)}</dy${k}>`);
  });
  if (dashed !== undefined) o = o.replace(/<s>[^<]*<\/s>/, `<s>${dashed ? "dashed" : "solid"}</s>`);
  return o;
}
function drawToXml(draw) {
  let id = 200; const out = []; const skipped = []; const unconfirmed = [];
  const c = (k, [x, y]) => `<x${k}>${num(x)}</x${k}><dx${k}>${num(x)}</dx${k}><y${k}>${num(y)}</y${k}><dy${k}>${num(y)}</dy${k}>`;
  for (const o of draw || []) {
    const tool = toolKey(o.tool), key = toolToKey(o.tool), p = o.points || [], s = o.dashed ? "dashed" : "solid";
    const tpl = GRAPH_T[key];
    const pieces = key === "point" ? p.map((pt) => [pt]) : [p];
    for (const pts of pieces) {
      if (!pts.length) continue;
      if (tpl) { out.push(fromTemplate(tpl.sample, ++id, pts, o.dashed)); if (!tpl.confirmed) unconfirmed.push(key); continue; }
      // no template yet: best-known format (vertical parabola matches WebAssign exactly)
      if ((tool === "parabola" || tool === "hparabola") && pts.length >= 2)
        out.push(`<o><id>${++id}</id><t>parabola</t><s>${s}</s><ps>${tool === "hparabola" ? "horizontal" : "vertical"}</ps>${c(1, pts[0])}${c(2, pts[1])}</o>`);
      else if (["line", "ray", "segment", "circle"].includes(tool) && pts.length >= 2)
        out.push(`<o><id>${++id}</id><t>${tool}</t><s>${s}</s>${c(1, pts[0])}${c(2, pts[1])}</o>`);
      else if (key === "point") out.push(`<o><id>${++id}</id><t>point</t>${c(1, pts[0])}</o>`);
      else { skipped.push(o.tool); continue; }
      if (key !== "parabola|vertical") unconfirmed.push(key);
    }
  }
  return { xml: out.join(""), skipped, unconfirmed: [...new Set(unconfirmed)] };
}
// does the graph's own description show what we meant to draw?
const TYPE_WORD = { "parabola|vertical": /parabola/i, "parabola|horizontal": /parabola/i, line: /\bline\b/i, ray: /\bray\b/i, segment: /segment/i, circle: /circle/i, point: /point/i };
function checkGraph(aria, draw) {
  const desc = (aria || "").replace(/^A graph with viewport[^.]*\.\s*/, "");
  if (!draw || !draw.length) return { ok: /has 0 object|no solution/i.test(aria || ""), desc };
  const fmt = (v) => String(Math.round(+v * 100) / 100);
  const problems = [];
  for (const o of draw) {
    const key = toolToKey(o.tool), p = (o.points || [])[0];
    if (TYPE_WORD[key] && !TYPE_WORD[key].test(desc)) problems.push(`no ${key.replace("|", " ")} shown`);
    if (p && !desc.includes(`(${fmt(p[0])}, ${fmt(p[1])})`)) problems.push(`(${fmt(p[0])}, ${fmt(p[1])}) not shown`);
  }
  return { ok: !problems.length && !/has 0 object/i.test(aria || ""), problems, desc };
}

// Build WebAssign-style MathML from a plain answer ("0", "-2", "3/4", "-3,2,4", "[-3,2]U4",
// "[6,infinity)", "sqrt(5)", "x^2"). Used when Claude returns a math field as a bare string
// instead of {plain, mathml} — so simple numeric/interval answers still fill.
function plainToMathML(input) {
  let s = input == null ? "" : (typeof input === "object" ? (input.plain ?? input.typed ?? input.value ?? "") : String(input));
  s = String(s).trim();
  if (!s) return "";
  if (/^(no\s*solution|none|no\s*real\s*solution)$/i.test(s)) return `<math xmlns="http://www.w3.org/1998/Math/MathML"><mtext>no solution</mtext></math>`;
  s = s.replace(/[−–—]/g, "-").replace(/[·×]/g, "*").replace(/⋃/g, "∪").replace(/<=/g, "≤").replace(/>=/g, "≥")
       .replace(/\b(infinity|inf)\b/gi, "∞").replace(/\bpi\b/gi, "π");
  const toks = [];
  const re = /\s*([0-9]+\.?[0-9]*|\.[0-9]+|[A-Za-z]+|∞|π|[()[\]{}]|,|\^|\/|\+|\*|-|∪|≤|≥|=|<|>)/g;
  let m; while ((m = re.exec(s))) toks.push(m[1]);
  if (!toks.length) return "";
  let i = 0; const peek = () => toks[i], eat = () => toks[i++];
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const list = () => { let out = union(); while (peek() === ",") { eat(); out += "<mo>,</mo>" + union(); } return out; };
  const union = () => { let out = add(); while (peek() === "∪") { eat(); out += "<mo>&#x222A;</mo>" + add(); } return out; };
  const add = () => { let out = mul(); while (peek() === "+" || peek() === "-") { const op = eat(); out += `<mo>${op}</mo>` + mul(); } return out; };
  const mul = () => { let out = frac(); while (peek() === "*") { eat(); out += "<mo>&#x22C5;</mo>" + frac(); } return out; };
  const frac = () => { let out = pow(); while (peek() === "/") { eat(); out = `<mfrac><mrow>${out}</mrow><mrow>${pow()}</mrow></mfrac>`; } return out; };
  const pow = () => { let b = atom(); if (peek() === "^") { eat(); b = `<msup><mrow>${b}</mrow><mrow>${atom()}</mrow></msup>`; } return b; };
  const atom = () => {
    const t = peek();
    if (t === undefined) return "";
    if (t === "(" || t === "[" || t === "{") { eat(); const cm = { "(": ")", "[": "]", "{": "}" }; const inner = list(); let close = cm[t]; if (peek() === ")" || peek() === "]" || peek() === "}") close = eat(); return `<mfenced open="${t}" close="${close}">${inner ? `<mrow>${inner}</mrow>` : ""}</mfenced>`; }
    if (t === "-" || t === "+") { eat(); return `<mo>${t}</mo>` + atom(); }
    if (t === "∞") { eat(); return "<mo>&#x221E;</mo>"; }
    if (t === "π") { eat(); return "<mi>&#x3C0;</mi>"; }
    if (/^[0-9]/.test(t)) { eat(); return `<mn>${t}</mn>`; }
    if (/^sqrt$/i.test(t)) { eat(); if (peek() === "(") { eat(); const inner = list(); if (peek() === ")") eat(); return `<msqrt>${inner}</msqrt>`; } return `<msqrt>${atom()}</msqrt>`; }
    if (/^DNE$/i.test(t)) { eat(); return "<mi>DNE</mi>"; }
    if (/^[A-Za-z]+$/.test(t)) { eat(); return `<mi>${esc(t)}</mi>`; }
    eat(); return `<mo>${esc(t)}</mo>`;
  };
  let body = ""; try { body = list(); } catch (e) { body = ""; }
  return body ? `<math xmlns="http://www.w3.org/1998/Math/MathML">${body}</math>` : "";
}

async function fillWebAssignNoDebugger(tab) {
  newLog("Fill (no debugger)", tab);
  const run1 = async (func, args, world) => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args, ...(world ? { world } : {}) }))[0].result;
  const label = qLabel;
  const report = [];
  let direct = 0, shownCount = 0;
  const pendingGraphs = [];

  const domAns = {};
  for (const it of waItems) if (["text", "select", "radio", "checkbox"].includes(it.kind) && waAnswers[it.id] !== undefined) domAns[it.id] = waAnswers[it.id];
  if (Object.keys(domAns).length) {
    setStatus("Filling boxes, dropdowns and choices…");
    let r = await run1(waFillDom, [domAns], "MAIN");
    if (!r || typeof r !== "object") { log(`   waFillDom (MAIN world) returned ${JSON.stringify(r)} — retrying in the page's isolated world`); r = {}; }
    // any box that didn't stick in the MAIN world: retry it in the default (isolated) world,
    // which tolerates frozen prototypes / Trusted Types that can abort the MAIN-world pass
    const redo = {};
    for (const id of Object.keys(domAns)) { const s = r[id]; if (!s || s === "missing" || /^[✗?]/.test(s)) redo[id] = domAns[id]; }
    if (Object.keys(redo).length) {
      log(`   retrying ${Object.keys(redo).length} box(es) in the isolated world: ${Object.keys(redo).join(", ")}`);
      let r2 = null;
      try { r2 = await run1(waFillDom, [redo]); } catch (e) { log("   isolated-world fill error: " + e.message); }
      if (r2 && typeof r2 === "object") for (const id of Object.keys(r2)) { if (!r[id] || /^[✗?]/.test(r[id]) || r[id] === "missing") r[id] = r2[id]; }
    }
    for (const it of waItems) if (domAns[it.id] !== undefined) {
      let s = (r && r[it.id]) || "✗ not filled";
      const body = s.replace(/^[✓✗?] ?/, "");
      if (it.options && /^[A-Z](, [A-Z])*$/.test(body)) s = s[0] + " " + body.split(", ").map((L) => it.options.find((o) => o.startsWith(L + ")")) || L).join("; ");
      report.push(`${s.startsWith("✓") ? "✓" : s.startsWith("?") ? "?" : "✗"} ${label(it)}: ${s.replace(/^[✓✗?] ?/, "")}`);
    }
  }

  const rest = waItems.filter((it) => ["math", "graph"].includes(it.kind) && waAnswers[it.id] !== undefined);
  let n = 0;
  for (const it of rest) {
    const a = waAnswers[it.id];
    setStatus(`Filling answer ${++n} of ${rest.length}…`);
    log(`— ${label(it)}${it.waNumber ? " (WebAssign #" + it.waNumber + ")" : ""} [${it.kind} ${it.field}] answer: ${JSON.stringify(a).slice(0, 160)}`);
    try {
      if (it.kind === "math") {
        // write WebAssign's saved MathML straight into the answer field — the one method that reliably works
        let mathml = (a && typeof a === "object" && a.mathml) ? a.mathml : plainToMathML(a);
        if (mathml && (!a || typeof a !== "object" || !a.mathml)) log("   built MathML from plain answer: " + mathml.slice(0, 140));
        if (!mathml) { const snap = await run1(waSnapshot, [it.field], "MAIN"); log("   no MathML from Claude; snapshot: " + JSON.stringify(snap && snap.info)); report.push(`✗ ${label(it)}: no answer format — type “${plainOf(a)}” yourself`); continue; }
        const r = await run1(waWriteMath, [it.field, mathml]);
        log(`   write result: ${JSON.stringify(r)}`);
        if (r && r.stored) {
          direct++;
          const shown = await run1(waRenderMath, [it.field, mathml]);
          if (shown && shown.shown) shownCount++; else log("   couldn't draw it in the box: " + (shown && shown.why));
          report.push(`✓ ${label(it)}: ${r.stored}`);
        }
        else {
          const snap = await run1(waSnapshot, [it.field], "MAIN");
          if (snap && snap.found) log("   FAILED WRITE — snapshot: " + JSON.stringify(snap.info));
          report.push(`✗ ${label(it)}: couldn't write to this box — snapshot saved to the log. Type “${plainOf(a)}” yourself for now.`);
        }
      } else {
        const g0 = a && typeof a === "object" ? a : {};
        let draw = Array.isArray(g0.draw) ? g0.draw : null;
        if ((!draw || !draw.length) && Array.isArray(g0.points) && g0.points.length) draw = [{ tool: "points", points: g0.points }];
        const noSol = (draw || []).some((o) => toolKey(o.tool) === "nosolution");
        const g = noSol ? { xml: "", skipped: [], unconfirmed: [] } : drawToXml(draw);
        if (!g.xml && !noSol) {
          const snap = await run1(waSnapshot, [it.field], "MAIN");
          if (snap && snap.found) log("   UNKNOWN GRAPH — snapshot: " + JSON.stringify(snap.info));
          report.push(`✗ ${label(it)}: couldn't build this graph (${g.skipped.join(", ") || "no shape given"}). Snapshot saved to the debug log.`);
          continue;
        }
        const r = await run1(waWriteGraph, [it.field, g.xml]);
        log(`   graph XML: ${g.xml || "(empty — no solution)"}`);
        if (r && r.ok) {
          direct++;
          pendingGraphs.push({ field: it.field, label: label(it), draw: noSol ? [] : draw, plain: plainOf(a) });
          report.push(`… ${label(it)}: ${plainOf(a)} — written; verified after reload` + (g.unconfirmed.length ? ` (format not yet confirmed for: ${g.unconfirmed.join(", ")})` : "") + (g.skipped.length ? ` — couldn't do: ${g.skipped.join(", ")}` : ""));
        } else report.push(`✗ ${label(it)}: ${(r && r.why) || "the graph didn't accept the answer"}`);
      }
    } catch (e) { report.push(`✗ ${label(it)}: ${e.message}`); log("   error: " + e.message); }
  }
  for (const it of waItems) if (waAnswers[it.id] === undefined) report.push(`✗ ${label(it)}: Claude gave no answer for this ${it.kind}`);
  report.forEach((l) => log("result: " + l));
  const good = report.filter((l) => l.startsWith("✓") || l.startsWith("…")).length;
  const bad = report.filter((l) => !l.startsWith("✓") && !l.startsWith("…")).length;
  if (pendingGraphs.length) await chrome.storage.session.set({ graphVerify: { tabId: tab.id, graphs: pendingGraphs, at: Date.now() } });
  const notShown = direct - shownCount;   // graphs and any box we couldn't draw into
  // "Save Progress" stores the answers on WebAssign's side (it never submits); its page reload then shows them.
  let saved = false;
  if (notShown > 0 && $("autosave").checked) {
    try { saved = !!(await run1(waSaveProgress, [])); } catch (e) { log("save progress error: " + e.message); }
    log(saved ? "clicked Save Progress" : "no Save Progress button found");
  }
  const reloading = !saved && notShown > 0 && $("autoreload").checked;
  const after = saved ? "Clicked Save Progress, so they'll show when the page comes back."
    : reloading ? "Reloading…" : "Use “Reload page” if you want to see them.";
  setStatus(`${good} of ${waItems.length} filled — saved to WebAssign.\n\n` + report.join("\n") +
    (notShown > 0 ? `\n\n${notShown} answer${notShown > 1 ? "s are" : " is"} saved but won't show on screen until the page reloads (graphs always need this). ${after}` : "") +
    `\n\n${bad ? "Lines marked ? or ✗ need a look. " : ""}Check the page before submitting.`, bad ? "warn" : "ok");
  if (reloading) { await sleep(900); await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waReload }); }
  else $("reloadPage").style.display = notShown > 0 && !saved ? "" : "none";
}
$("copyAnswers").addEventListener("click", async () => {
  const t = box, btn = $("copyAnswers");
  if (!t.value.trim()) { setStatus("Nothing to copy yet — Solve first.", "warn"); return; }
  try { await navigator.clipboard.writeText(t.value); }
  catch (e) { t.focus(); t.select(); document.execCommand("copy"); }
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = "Copy"), 1200);
});

// ---------------- Fix errors: scan correct/incorrect markers, re-solve wrong ones ----------------
$("fixErrors").addEventListener("click", async () => {
  if (busy) return;
  busy = true; $("solve").disabled = true;
  const btn = $("fixErrors");
  btn.disabled = true; btn.classList.add("busy");
  const origText = btn.textContent;
  btn.textContent = "Scanning…";
  try {
const key = cleanApiKey($("apikey").value);
    if (!key) { setStatus("Add your Anthropic API key first.", "err"); $("opts").open = true; return; }
    const tab = await activeTab();
    if (!tab) { setStatus("Couldn't find the activity tab.", "err"); return; }
    const mode = modeSel.value;

    setStatus("Scanning for correct/incorrect markers…");
    newLog("Fix errors", tab);

    // Take a screenshot so Claude can see the check results (green checks, red X's)
    let shots = [];
    try { shots = await captureShots(tab, true); } catch (e) { log("screenshot failed: " + e.message); }

    // Also scan DOM for correct/incorrect indicators
    const scanResults = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
      const results = [];
      // Find all answer fields (text inputs, textareas, selects, and drag labels in drop zones)
      const fields = [...document.querySelectorAll("input[type=text], textarea, select")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });

      for (let i = 0; i < fields.length; i++) {
        const el = fields[i];
        const value = el.tagName === "SELECT" ? (el.options[el.selectedIndex] || {}).text || "" : el.value;
        if (!value.trim()) continue;

        let correct = null;

        // Walk up to find the nearest container that might have correct/incorrect markers
        const containers = [];
        let node = el;
        for (let d = 0; d < 6 && node; d++) { containers.push(node); node = node.parentElement; }

        for (const c of containers) {
          if (correct !== null) break;
          const txt = c.textContent || "";
          // "Correct" / "Incorrect" text labels
          if (/\bIncorrect\b/i.test(txt)) { correct = false; break; }
          if (/\bCorrect\b/i.test(txt) && !/\bIncorrect\b/i.test(txt)) { correct = true; break; }

          // Check for icon elements (checkmarks, X marks, colored icons)
          const icons = [...c.querySelectorAll("img, svg, i, span, [class*=icon], [class*=check], [class*=correct], [class*=wrong], [class*=status], [aria-label]")];
          for (const ico of icons) {
            if (correct !== null) break;
            const attrs = ((ico.className || "") + " " + (ico.getAttribute("aria-label") || "") + " " + (ico.getAttribute("alt") || "") + " " + (ico.getAttribute("title") || "")).toLowerCase();
            if (/incorrect|wrong|error|fail|✗|✘|❌/.test(attrs)) correct = false;
            else if (/\bcorrect\b|right|success|✓|✔|☑/.test(attrs) && !/incorrect/.test(attrs)) correct = true;
          }

          // Check colors: green = correct, red = incorrect
          if (correct === null) {
            const s = getComputedStyle(c);
            const colors = [s.borderColor, s.borderLeftColor, s.borderBottomColor, s.outlineColor, s.backgroundColor, s.color].join(" ");
            // Green shades
            if (/rgb\(\s*0,\s*1[2-9]\d|rgb\(\s*34,\s*139|rgb\(\s*22,\s*163|rgb\(\s*5,\s*150|#0[a-f]8|#2[2-8]8b|green/i.test(colors) &&
                !/rgb\(\s*2[0-5]\d,\s*[0-5]\d,|red|#[cdef][0-3]/i.test(colors)) correct = true;
            // Red shades
            if (/rgb\(\s*2[0-5]\d,\s*[0-5]\d,\s*[0-5]\d|rgb\(\s*220,\s*38|rgb\(\s*239,\s*68|rgb\(\s*185,\s*28|#[cdef][0-3][0-3]|red/i.test(colors) &&
                !/green|rgb\(\s*0,\s*1[2-9]/i.test(colors)) correct = false;
          }
        }

        // Determine question number
        let num = i + 1;
        const label = el.closest("td, div, li, tr, [class*=question]");
        if (label) {
          const m = label.textContent.match(/(?:^|\s)(\d{1,3})\.\s/);
          if (m) num = parseInt(m[1], 10);
        }

        results.push({ num, value: value.trim(), correct });
      }

      // Also check drag-and-drop zones
      const ZONE_RE = /drop[-_]?zone|drop.?target|drop.?area|dnd[-_]?target|droppable/i;
      const zones = [...document.querySelectorAll("[class], [id]")].filter((el) => {
        const c = (el.className || "") + " " + (el.id || "");
        return ZONE_RE.test(c) && el.getBoundingClientRect().width > 20;
      });
      if (zones.length > 0 && results.length === 0) {
        // For drag exercises, check the zone containers for correct/incorrect indicators
        zones.forEach((z, i) => {
          const label = z.textContent.trim();
          if (!label) return;
          let correct = null;
          let node = z;
          for (let d = 0; d < 4 && node; d++) {
            const txt = node.textContent || "";
            if (/\bIncorrect\b/i.test(txt)) { correct = false; break; }
            if (/\bCorrect\b/i.test(txt) && !/\bIncorrect\b/i.test(txt)) { correct = true; break; }
            const s = getComputedStyle(node);
            const colors = [s.borderColor, s.backgroundColor, s.outlineColor].join(" ");
            if (/rgb\(\s*2[0-5]\d,\s*[0-5]\d,\s*[0-5]\d|red/i.test(colors)) { correct = false; break; }
            if (/rgb\(\s*0,\s*1[2-9]\d|green/i.test(colors) && !/red/i.test(colors)) { correct = true; break; }
            node = node.parentElement;
          }
          results.push({ num: i + 1, value: label, correct, isDrag: true });
        });
      }

      return {
        results,
        total: results.length,
        correct: results.filter((r) => r.correct === true).length,
        wrong: results.filter((r) => r.correct === false).length,
        unknown: results.filter((r) => r.correct === null).length
      };
    } });

    // Merge results from all frames
    const allResults = scanResults.flatMap((r) => (r.result && r.result.results) || []);
    const correctCount = allResults.filter((r) => r.correct === true).length;
    const wrongCount = allResults.filter((r) => r.correct === false).length;
    const unknownCount = allResults.filter((r) => r.correct === null).length;

    log(`scan: ${allResults.length} answers — ${correctCount} correct, ${wrongCount} wrong, ${unknownCount} unknown`);
    allResults.forEach((r) => log(`  #${r.num}: "${r.value}" → ${r.correct === true ? "✓" : r.correct === false ? "✗" : "?"}`));

    if (allResults.length === 0) {
      // No DOM markers found — use screenshot-only approach
      setStatus("No correct/incorrect markers found. Click \"Check My Work\" on the page first, then try Fix Errors again.", "warn");
      log("hint: click Check My Work on the page so the correct/incorrect markers appear");
    }

    // Build feedback for Claude
    const currentAnswers = box.value.split("\n");
    const correctOnes = allResults.filter((r) => r.correct === true).map((r) => `#${r.num}: "${r.value}" ✓ CORRECT`);
    const wrongOnes = allResults.filter((r) => r.correct === false).map((r) => `#${r.num}: "${r.value}" ✗ WRONG`);

    if (wrongCount === 0 && correctCount === 0 && unknownCount > 0) {
      // Couldn't detect markers — ask Claude to look at the screenshot
      setStatus("Couldn't read the markers — asking Claude to look at the screenshot…");
    } else if (wrongCount === 0 && correctCount > 0) {
      setStatus(`All ${correctCount} answers are correct! Nothing to fix.`, "ok");
      return;
    }

    // Ask Claude to fix the wrong answers
    setStatus(`Found ${correctCount} correct, ${wrongCount} wrong. Asking Claude for fixes…`);

    const content = [];
    for (const data of shots) {
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
    }

    // Extract full-res images too for better accuracy
    let contentImages = [];
    try { contentImages = await extractContentImages(tab); } catch (e) { log("image extract failed: " + e.message); }
    for (const img of contentImages) {
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: img.data } });
    }

    // Read page text
    const texts = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => document.body ? document.body.innerText : "" });
    const pageText = texts.map((r) => r.result || "").sort((a, b) => b.length - a.length)[0] || "";

    let feedbackText = "FIX ERRORS MODE\n\n";
    feedbackText += "I already submitted answers to this exercise. The teacher/system marked some correct and some wrong.\n\n";

    if (correctOnes.length || wrongOnes.length) {
      feedbackText += "RESULTS FROM CHECK:\n";
      if (correctOnes.length) feedbackText += correctOnes.join("\n") + "\n";
      if (wrongOnes.length) feedbackText += wrongOnes.join("\n") + "\n";
      feedbackText += "\n";
    }

    feedbackText += "My previous answers were:\n" + currentAnswers.map((a, i) => `${i + 1}. ${a}`).join("\n") + "\n\n";

    if (wrongCount > 0) {
      feedbackText += "RULES:\n";
      feedbackText += "- Keep ALL correct answers EXACTLY the same — do NOT change them\n";
      feedbackText += "- For WRONG answers, give me a DIFFERENT answer. The previous answer was wrong, so DON'T repeat it\n";
      feedbackText += "- Look at the screenshot carefully for any visual clues about the right answer\n";
    } else {
      feedbackText += "I couldn't detect which are right/wrong from the DOM. LOOK AT THE SCREENSHOT — green checkmarks or highlights mean correct, red X marks or highlights mean wrong.\n";
      feedbackText += "- Keep correct answers the same\n";
      feedbackText += "- For wrong answers, give different answers\n";
    }

    if (mode === "drag") {
      // Get drag inventory for word bank and image labels
      const dragRes = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: run, args: ["inventory", "drag", [], "dom"] });
      const best = dragRes.filter((r) => r.result && r.result.count).sort((a, b) => b.result.count - a.result.count)[0];
      const dragInfo = best ? best.result : null;
      if (dragInfo && dragInfo.wordBank && dragInfo.wordBank.length) {
        feedbackText += `\nWORD BANK (only use labels from this list):\n${dragInfo.wordBank.join("\n")}\n`;
      }
      if (dragInfo && dragInfo.imageLabels && dragInfo.imageLabels.length) {
        feedbackText += `\nIMAGE LABELS (the draggable items are pictures with these alt texts):\n`;
        feedbackText += dragInfo.imageLabels.map((il) => `  Image ${il.index + 1}: alt="${il.alt}"`).join("\n") + "\n";
        feedbackText += `\nUse the alt text to identify items. Output in format: CategoryName: alt_text (ONE item per line, NEVER comma-separated)\n`;
      }
      feedbackText += "\nLOOK AT THE SCREENSHOT — items have green 'Correct' or red 'Incorrect' labels on them.\n";
      feedbackText += "Keep ALL items marked 'Correct' in their SAME category. Move ONLY items marked 'Incorrect' to a DIFFERENT category.\n";
      feedbackText += "Output every item, one per line: CategoryName: item_alt_text\n";
    } else {
      feedbackText += "\nOutput the FULL list of answers, one per line, in the same order. Keep correct answers unchanged, replace wrong answers with new ones.\n";
    }

    feedbackText += `\nPAGE TEXT:\n${pageText.slice(0, 10000)}\n`;

    content.push({ type: "text", text: feedbackText });

    const messages = [{ role: "user", content }];
    let raw;
    try { raw = await callClaude(key, SYSTEM, null, messages, 16000); }
    catch (e) { setStatus(e.message, "err"); return; }

    // Parse the response
    let text;
    if (mode === "drag") {
      text = expandCommaSeparated(cleanDragResponse(raw));
    } else {
      const arr = parseArray(raw);
      if (arr) {
        text = arr.join("\n");
      } else {
        // Try to extract numbered answers
        text = stripFences(raw).replace(/^\d+\.\s*/gm, "");
      }
    }

    box.value = text; save();
    log("fix errors output: " + text.replace(/\n/g, " | "));

    // Count changes by category
    const newLines = text.split("\n").filter((l) => l.trim());
    const oldLines = currentAnswers.filter((l) => l.trim());
    const oldSet = new Set(oldLines.map((l) => l.trim().toLowerCase()));
    const changed = newLines.filter((l) => !oldSet.has(l.trim().toLowerCase()));

    let msg = `Got ${newLines.length} items. ${changed.length} changed from before.`;
    if (changed.length) msg += "\nChanged:\n" + changed.map((l) => "  → " + l).join("\n");
    msg += "\n\nReset All on the page, then click Fill.";
    setStatus(msg, changed.length ? "ok" : "warn");

    // Auto-fill if the option is on
    if ($("autofill").checked) {
      await go("fill");
    }

  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { busy = false; $("solve").disabled = false; btn.disabled = false; btn.classList.remove("busy"); btn.textContent = origText; }
});

$("reloadPage").addEventListener("click", async () => {
  const tab = await activeTab();
  if (!tab) return;
  $("reloadPage").style.display = "none";
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waReload });
  setStatus("Reloading — the answers written into WebAssign should now show in their boxes.", "ok");
});

// forget answers from a previous page as soon as the tab loads something new
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading" && waAnswers) {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => { if (t && t.id === tabId) { waAnswers = null; waItems = null; log("page changed — cleared answers from the previous page"); } });
  }
});

// ---------------- graph verification after reload ----------------
async function readGraphWhenReady(tabId, field) {
  for (let t = 0; t < 12; t++) {
    await sleep(500);
    try {
      const s = (await chrome.scripting.executeScript({ target: { tabId }, func: waGraphState, args: [field] }))[0].result;
      if (s && s.aria) return s;
    } catch (e) {}
  }
  return null;
}
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "complete") return;
  const { graphVerify, graphTest } = await chrome.storage.session.get(["graphVerify", "graphTest"]);
  if (graphTest && graphTest.tabId === tabId) return continueGraphTest(tabId);
  if (!graphVerify || graphVerify.tabId !== tabId || Date.now() - graphVerify.at > 10 * 60 * 1000) return;
  await chrome.storage.session.remove("graphVerify");
  const lines = [];
  for (const g of graphVerify.graphs) {
    const s = await readGraphWhenReady(tabId, g.field);
    const r = checkGraph(s && s.aria, g.draw);
    log(`graph check ${g.label}: ${r.ok ? "OK" : "PROBLEM " + (r.problems || []).join("; ")} — ${r.desc}`);
    if (r.ok && s && s.xml) learnFromXml(objectsOf(s.xml), true);
    lines.push(`${r.ok ? "✓" : "✗"} ${g.label}: ${r.ok ? g.plain : "didn't draw as planned — " + (r.problems || []).join("; ") + ". Draw “" + g.plain + "” by hand."}`);
  }
  setStatus("Graphs checked after reload:\n\n" + lines.join("\n"), lines.some((l) => l.startsWith("✗")) ? "warn" : "ok");
});

// ---------------- Learn graph shapes: read what's drawn by hand ----------------
async function learnGraphs() {
  const tab = await activeTab();
  newLog("Learn graph shapes", tab);
  const fields = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waListGraphs }))[0].result || [];
  if (!fields.length) { setStatus("No graphs on this page. Open a graph question, draw a shape by hand, then click this again.", "err"); return; }
  const learned = [];
  for (const f of fields) {
    const s = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waGraphState, args: [f] }))[0].result;
    const os = objectsOf(s && s.xml);
    log(`graph ${f}: ${os || "(empty)"}`);
    learned.push(...learnFromXml(os, true));
  }
  const all = Object.entries(GRAPH_T).map(([k, v]) => `${k.replace("|", " ")}${v.confirmed ? " ✓" : ""}`);
  setStatus(learned.length ? `Learned WebAssign's format for: ${[...new Set(learned)].map((k) => k.replace("|", " ")).join(", ")}.\n\nKnown shapes now: ${all.join(", ")}.`
                           : "Nothing drawn on the graph yet. Draw one shape by hand (for example a line), then click Learn graph shapes again.", learned.length ? "ok" : "warn");
}

// ---------------- Graph test: write each shape, reload, check what WebAssign draws ----------------
const TEST_SHAPES = [
  { name: "vertical parabola", draw: [{ tool: "parabola", points: [[1, 6], [0, 7]] }] },
  { name: "horizontal parabola", draw: [{ tool: "hparabola", points: [[1, 2], [3, 3]] }] },
  { name: "line", draw: [{ tool: "line", points: [[-2, 1], [3, 4]] }] },
  { name: "ray", draw: [{ tool: "ray", points: [[1, -1], [4, 2]] }] },
  { name: "segment", draw: [{ tool: "segment", points: [[-3, -2], [2, 5]] }] },
  { name: "circle", draw: [{ tool: "circle", points: [[2, 1], [5, 5]] }] },
  { name: "points", draw: [{ tool: "points", points: [[-4, 3], [2, -5]] }] }
];
async function startGraphTest() {
  const tab = await activeTab();
  newLog("Graph test", tab);
  const fields = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waListGraphs }))[0].result || [];
  if (!fields.length) { setStatus("No graph on this page. Open a graph question (ideally via “Practice Another Version”) and click Graph test again.", "err"); return; }
  if (!confirm(`This tests ${TEST_SHAPES.length} shapes on the first graph here. The page reloads ${TEST_SHAPES.length + 1} times (about ${TEST_SHAPES.length * 4} seconds) and your original graph is put back at the end.\n\nBest done on a “Practice Another Version” question. Start?`)) return;
  const orig = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waGraphState, args: [fields[0]] }))[0].result;
  if (!orig || typeof orig.xml !== "string") { setStatus("Couldn't read the graph's current answer, so the test was cancelled (nothing was changed).", "err"); return; }
  await chrome.storage.session.set({ graphTest: { tabId: tab.id, field: fields[0], idx: 0, results: [], original: orig.xml, phase: "write" } });
  continueGraphTest(tab.id);
}
async function continueGraphTest(tabId) {
  const { graphTest: T } = await chrome.storage.session.get("graphTest");
  if (!T) return;
  if (T.phase === "check") {
    const shape = TEST_SHAPES[T.idx];
    const s = await readGraphWhenReady(tabId, T.field);
    const r = checkGraph(s && s.aria, shape.draw);
    const saved = s && s.xml && /<o>/.test(s.xml);
    log(`test ${shape.name}: ${r.ok ? "PASS" : "FAIL " + (r.problems || []).join("; ")} | saved: ${saved} | ${r.desc}`);
    if (r.ok) learnFromXml(objectsOf(s.xml), true);
    T.results.push({ name: shape.name, ok: r.ok, why: r.ok ? "" : (saved ? "saved but drawn wrong: " : "not kept after reload: ") + (r.problems || []).join("; ") });
    T.idx++; T.phase = "write";
  }
  if (T.idx >= TEST_SHAPES.length) {
    // put the original graph back, then report
    if (T.phase !== "restore") {
      T.phase = "restore"; await chrome.storage.session.set({ graphTest: T });
      await chrome.scripting.executeScript({ target: { tabId }, func: waWriteGraph, args: [T.field, objectsOf(T.original)] });
      await chrome.scripting.executeScript({ target: { tabId }, func: waReload });
      return;
    }
    await chrome.storage.session.remove("graphTest");
    const pass = T.results.filter((r) => r.ok).length;
    setStatus(`Graph test done: ${pass} of ${T.results.length} shapes work.\n\n` + T.results.map((r) => `${r.ok ? "✓" : "✗"} ${r.name}${r.ok ? "" : " — " + r.why}`).join("\n") +
      (pass < T.results.length ? "\n\nFor any ✗ shape: draw it by hand once and click “Learn graph shapes”, then run the test again. Send me the debug log if it still fails." : "\n\nAll shapes confirmed — graph fills now use these exact formats."), pass === T.results.length ? "ok" : "warn");
    return;
  }
  const shape = TEST_SHAPES[T.idx];
  setStatus(`Graph test ${T.idx + 1}/${TEST_SHAPES.length}: ${shape.name}…`);
  const g = drawToXml(shape.draw);
  log(`test ${shape.name}: writing ${g.xml}`);
  T.phase = "check"; await chrome.storage.session.set({ graphTest: T });
  await chrome.scripting.executeScript({ target: { tabId }, func: waWriteGraph, args: [T.field, g.xml] });
  await sleep(600);   // give WebAssign a moment to save the change
  await chrome.scripting.executeScript({ target: { tabId }, func: waReload });
}
$("learnGraphs").addEventListener("click", learnGraphs);
$("testGraphs").addEventListener("click", startGraphTest);
// the reload button also triggers graph verification (handled by the onUpdated listener)

// Crop a captured screenshot to the framed box. The capture is in screen pixels, the frame in page pixels.
async function cropShot(dataUrl, f) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  if (!f) { const c = new OffscreenCanvas(bmp.width, bmp.height); c.getContext("2d").drawImage(bmp, 0, 0); return b64(await c.convertToBlob({ type: "image/jpeg", quality: 0.82 })); }
  const k = bmp.width / f.vw;
  const sx = Math.max(0, f.left * k), sy = Math.max(0, f.top * k), sw = Math.min(bmp.width - sx, (f.right - f.left) * k), sh = Math.min(bmp.height - sy, (f.bottom - f.top) * k);
  const c = new OffscreenCanvas(Math.max(1, Math.round(sw)), Math.max(1, Math.round(sh)));
  c.getContext("2d").drawImage(bmp, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return b64(await c.convertToBlob({ type: "image/jpeg", quality: 0.82 }));
}
const b64 = (blob) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(blob); });
