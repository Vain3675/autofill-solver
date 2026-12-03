import { run } from "./page.js";
import { SYSTEM, WA_SYSTEM } from "./prompt.js";
import {
  waScan, waFillDom, waMarkAll, waSaveProgress, waWriteMath, waWriteGraph, waReload, waSnapshot,
  waFieldsPresent, waRenderMath, waGraphState, waListGraphs, waChoiceStickers, waFrameChoices
} from "./webassign.js";
import { inspectGraph } from "./inspect.js";
import { $, box, modeSel, sleep, state, hooks, setStatus, friendlyError, log, newLog, objectsOf, activeTab } from "./core.js";
import { save } from "./settings.js";
import { callClaude, stripFences, cleanDragResponse, parseArray, parseObj } from "./api.js";
import { captureShots, extractContentImages } from "./capture.js";
import { activityTitle } from "./study.js";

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
export async function detectWebAssign(tab) {
  if (!/webassign\.net/i.test(tab.url || "")) return null;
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
export async function solveWebAssign(tab, key, wa) {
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
  state.waAnswers = obj; state.waItems = wa.items;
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

export async function fillWebAssign(tab) {
  const present = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: waFieldsPresent,
    args: [state.waItems.map((i) => i.field).filter(Boolean), state.waItems.filter((i) => !i.field).map((i) => i.id)] }))[0].result;
  if (!present || !present.all) {
    setStatus(`The saved answers are for a different page (${present ? present.found : 0} of ${present ? present.total : "?"} boxes match). Solving this page first…`, "warn");
    state.waAnswers = null; state.waItems = null;
    const r = await hooks.solve();
    if (!r || !state.waAnswers) return;
  }
  return fillWebAssignNoDebugger(tab);
}
// ---------------- Check boxes: show where every answer will go, no debugger needed ----------------
async function checkBoxes() {
  const tab = await activeTab();
  newLog("Check boxes", tab);
  if (!/webassign\.net/i.test(tab.url || "")) {
    // other sites: numbered order preview is the check
    return hooks.go("preview");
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
  for (const it of state.waItems) if (["text", "select", "radio", "checkbox"].includes(it.kind) && state.waAnswers[it.id] !== undefined) domAns[it.id] = state.waAnswers[it.id];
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
    for (const it of state.waItems) if (domAns[it.id] !== undefined) {
      let s = (r && r[it.id]) || "✗ not filled";
      const body = s.replace(/^[✓✗?] ?/, "");
      if (it.options && /^[A-Z](, [A-Z])*$/.test(body)) s = s[0] + " " + body.split(", ").map((L) => it.options.find((o) => o.startsWith(L + ")")) || L).join("; ");
      report.push(`${s.startsWith("✓") ? "✓" : s.startsWith("?") ? "?" : "✗"} ${label(it)}: ${s.replace(/^[✓✗?] ?/, "")}`);
    }
  }

  const rest = state.waItems.filter((it) => ["math", "graph"].includes(it.kind) && state.waAnswers[it.id] !== undefined);
  let n = 0;
  for (const it of rest) {
    const a = state.waAnswers[it.id];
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
  for (const it of state.waItems) if (state.waAnswers[it.id] === undefined) report.push(`✗ ${label(it)}: Claude gave no answer for this ${it.kind}`);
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
  setStatus(`${good} of ${state.waItems.length} filled — saved to WebAssign.\n\n` + report.join("\n") +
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
  if (state.busy) return;
  state.busy = true; $("solve").disabled = true;
  const btn = $("fixErrors");
  btn.disabled = true;
  try {
    const key = $("apikey").value.replace(/[\s​-‍﻿ ]/g, "");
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
      setStatus("No answer markers found in the DOM. Using screenshot to detect errors…");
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
      text = cleanDragResponse(raw);
      // Expand comma-separated items into one per line (same as main solve)
      const HEAD_FIX = /^([^:]{1,60}):\s*(.*)$/;
      const fixLines = text.split("\n");
      const expanded = [];
      for (const line of fixLines) {
        const t = line.trim();
        if (!t) continue;
        const m = t.match(HEAD_FIX);
        if (m && m[2] && m[2].includes(",")) {
          const heading = m[1].trim();
          m[2].split(/,\s*/).filter(Boolean).forEach((item) => expanded.push(heading + ": " + item.trim()));
        } else {
          expanded.push(t);
        }
      }
      text = expanded.join("\n");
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
      await hooks.go("fill");
    }

  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { state.busy = false; $("solve").disabled = false; btn.disabled = false; }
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
  if (info.status === "loading" && state.waAnswers) {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([t]) => { if (t && t.id === tabId) { state.waAnswers = null; state.waItems = null; log("page changed — cleared answers from the previous page"); } });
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
