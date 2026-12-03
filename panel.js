import { run } from "./page.js";
import { SYSTEM, SHORT_RESPONSE_SYSTEM } from "./prompt.js";
import { findPlayButtons, captureClips, transcribeClips } from "./audio.js";
import { $, box, orderSel, modeSel, statusEl, isWebAssign, sleep, state, hooks, setStatus, friendlyError, log, newLog, getLog, activeTab } from "./core.js";
import { save } from "./settings.js";
import { callClaude, stripFences, cleanDragResponse, isDragVerbose, parseArray } from "./api.js";
import { captureShots, extractContentImages } from "./capture.js";
import { saveStudy, renderStudy } from "./study.js";
import { detectWebAssign, solveWebAssign, fillWebAssign } from "./webassign-ui.js";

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

$("copyLog").addEventListener("click", async () => {
  const btn = $("copyLog");
  try { await navigator.clipboard.writeText(getLog().join("\n") || "(log is empty)"); btn.textContent = "Copied"; }
  catch (e) { btn.textContent = "Couldn't copy — select the log text instead"; }
  setTimeout(() => (btn.textContent = "Copy log"), 1500);
});

// ---------------- tabs ----------------
document.querySelectorAll("header nav button").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("header nav button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.id === b.dataset.tab));
  if (b.dataset.tab === "studyTab") renderStudy();
}));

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
  if (action === "fill" && state.waAnswers && isWebAssign(tab)) return fillWebAssign(tab);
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

// ---------------- solve ----------------
async function solve() {
  // strip spaces, zero-width and other invisible characters that sneak in when pasting
  const key = $("apikey").value.replace(/[\s\u200B-\u200D\uFEFF\u00A0]/g, "");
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
  const mode = modeSel.value;
  setStatus("Reading the page…");

  newLog("Solve", tab);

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
      const HEAD_RE_SPLIT = /^([^:]{1,60}):\s*(.*)$/;
      const lines = text.split("\n");
      const needsSplit = lines.some((l) => {
        const m = l.trim().match(HEAD_RE_SPLIT);
        return m && m[2] && m[2].includes(",");
      });
      if (needsSplit) {
        const expanded = [];
        for (const line of lines) {
          const m = line.trim().match(HEAD_RE_SPLIT);
          if (m && m[2] && m[2].includes(",")) {
            const heading = m[1].trim();
            m[2].split(/,\s*/).filter(Boolean).forEach((item) => expanded.push(heading + ": " + item.trim()));
          } else {
            expanded.push(line);
          }
        }
        text = expanded.join("\n");
      }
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
  if (state.busy) return;
  state.busy = true; setSolveLoading(true);
  try {
    const r = await solve();
    if (r && (forceFill || $("autofill").checked)) {
      setSolveLoading(true, "Filling…");
      const before = statusEl.textContent;
      await go("fill");
      if (/Heard:/.test(before)) statusEl.textContent += "\n\n" + before.slice(before.indexOf("Heard:"));
    }
  } catch (e) { setStatus(friendlyError(e), "err"); }
  finally { state.busy = false; setSolveLoading(false); }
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
  if (state.busy) return;
  state.busy = true; $("solve").disabled = true;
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
    const key = $("apikey").value.replace(/[\s​-‍﻿ ]/g, "");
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
    } catch (e) {}
    try { shots = await captureShots(tab, $("fullpage").checked); } catch (e) {}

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
  finally { state.busy = false; $("solve").disabled = false; }
});

// ---------------- upload audio → transcribe → solve ----------------
$("uploadAudio").addEventListener("click", () => $("audioFiles").click());
$("audioFiles").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";  // reset so the same files can be re-selected
  if (!files.length) return;
  if (state.busy) return;
  state.busy = true; $("solve").disabled = true;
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
    const key = $("apikey").value.replace(/[\s​-‍﻿ ]/g, "");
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
  finally { state.busy = false; $("solve").disabled = false; }
});

// keyboard shortcut (Alt+Shift+S) from background.js
chrome.runtime.onMessage.addListener((m) => { if (m && m.type === "solveFill") { chrome.storage.session.remove("pendingSolve"); solveClicked(true); } });
chrome.storage.session.get("pendingSolve", (d) => {
  if (d.pendingSolve && Date.now() - d.pendingSolve < 5000) { chrome.storage.session.remove("pendingSolve"); solveClicked(true); }
});

// Let webassign-ui.js call back into the main flows without importing this file (avoids a circular import).
hooks.solve = solve;
hooks.go = go;
