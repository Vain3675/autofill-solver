import { sleep, setStatus } from "./core.js";
import { DEFAULT_MODEL, modelName } from "./settings.js";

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
      if (e.name === "AbortError") throw new Error("Request cancelled.");
      if (attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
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
export async function callClaude(key, system, content, messages, maxTokens) {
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
    const why = { refusal: "it declined to answer this page", end_turn: "it ended without writing anything", max_tokens: "it ran out of room" }[stop] || `stop reason "${stop}"`;
    throw new Error(`Claude returned an empty reply (${why}). Try Solve → “Only questions on screen”, or solve fewer questions at a time.`);
  }
  return txt;
}

export const stripFences = (s) => s.replace(/```[a-z]*\n?|```/gi, "").trim();

// Drag-mode responses sometimes come back as paragraphs of explanation instead of clean labels.
// Strip everything that looks like reasoning/description and keep only the label lines.
const DRAG_JUNK_RE = /^(based on|the image|i need|reading the|looking at|from (left|top)|let me|here (are|is)|the drop|this (is|shows)|to match|the (picture|scene|diagram)|i (can|will|see)|first,? |next,? |then,? |finally,? |so |therefore|in (this|the)|the activity|the page|now |note:|moving |starting |going )/i;
const LAYOUT_RE = /^(top|bottom|left|right|upper|lower|middle|center)\s+(row|side|column|section|area|part|half):/i;
export function cleanDragResponse(raw) {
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
export const isDragVerbose = (raw) => {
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
export const parseArray = (raw) => {
  const v = parseJson(raw, "[", "]");
  return Array.isArray(v) ? v.map((x) => (x == null ? "" : String(x).replace(/\s*\n\s*/g, " ").trim())) : null;
};
export const parseObj = (raw) => { const v = parseJson(raw, "{", "}"); return v && typeof v === "object" && !Array.isArray(v) ? v : null; };

