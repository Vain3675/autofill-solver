// WebAssign support. Page-side helpers run through chrome.scripting.

export function waScan(onlyVisible) {
  // ---- find EVERY answerable thing on the page ----
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  const skip = (el) => !!el.closest("header, nav, footer, [role=banner], [role=navigation], .dcg-container, .graphpad-toolbar-list, section[role=region], #mathtype-overlay, [role=dialog]");
  document.querySelectorAll("[data-af-id]").forEach((e) => e.removeAttribute("data-af-id"));
  const items = []; let n = 0;
  const add = (kind, els, extra) => { const id = "q" + (++n); els.forEach((e) => e.setAttribute("data-af-id", id)); items.push({ id, kind, ...extra, _el: els[0] }); return id; };

  // math boxes (hidden RA_ + visible editor) and graphs (RG_)
  const seenField = new Set();
  for (const h of document.querySelectorAll("input[type=hidden]")) {
    if (/_settings$/.test(h.id) || seenField.has(h.id)) continue;
    if (/^RA_\d/.test(h.id)) {
      const trig = [...document.querySelectorAll(`[data-boxid="${h.id}"]`)].find(vis);   // skip hidden copies (saved work, other versions)
      if (trig) { seenField.add(h.id); add("math", [h, trig], { field: h.id }); }
      else {
        const qc = h.closest(".waQBox, [id^=question]");
        const nearInput = (() => { let a = h.parentElement; for (let k = 0; k < 3 && a; k++, a = a.parentElement) if ([...a.querySelectorAll("input:not([type=hidden]), textarea, select")].some(vis)) return true; return false; })();
        if (qc && vis(qc) && !nearInput && !h.closest("[style*='display: none'], [hidden]")) { seenField.add(h.id); add("math", [h], { field: h.id, noBox: true }); }
      }
    } else if (/^RG_\d/.test(h.id)) {
      const holder = document.getElementById("graphpad_div_" + h.id);
      if (holder && vis(holder)) { seenField.add(h.id); add("graph", [h, holder], { field: h.id }); }
    }
  }
  // Catch every math-pad box by its visible "Open full math pad" trigger, not only by an
  // RA_<digits> hidden field. This is the reliable signal: on split (a)/(b) questions where one
  // part is a math box and another is a radio, part (a)'s field id may not match /^RA_\d/, so the
  // loop above misses it and the box gets dropped ("1 of 1 filled"). data-boxid == the field id.
  for (const trig of document.querySelectorAll("[data-boxid]")) {
    if (skip(trig) || !vis(trig) || trig.closest("[data-af-id]")) continue;
    const fid = trig.getAttribute("data-boxid");
    if (!fid || seenField.has(fid)) continue;
    const qc = trig.closest(".waQBox, [data-view-position], [id^=question]");
    if (!qc || !vis(qc)) continue;
    const hid = document.getElementById(fid);
    const backing = hid && hid.tagName === "INPUT" && hid.type === "hidden" ? hid : null;
    if (hid && !backing) continue;                     // data-boxid points at something that isn't an answer field
    seenField.add(fid);
    add("math", backing ? [backing, trig] : [trig], { field: fid, ...(backing ? {} : { noHidden: true }) });
  }
  // dropdowns
  for (const s of document.querySelectorAll("select")) {
    if (skip(s) || (!vis(s) && !s.closest("[class*=pulldown], [class*=Pulldown]"))) continue;
    const options = [...s.options].filter((o, k) => !(k === 0 && (o.value === "" || /^(-+|select|choose|escoge|\?)/i.test(o.text.trim())))).map((o) => o.text.trim()).filter(Boolean);
    if (options.length) add("select", [s], { options: options.map((o, k) => `${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[k] || k + 1}) ${o}`) });
  }
  // text boxes
  // the small container around each math editor (its own box, not the whole question)
  // the small container around each math editor: the box itself, never the whole question
  const mathBoxes = [...document.querySelectorAll("[data-boxid]")].filter(vis).map((trig) => {
    const tw = trig.getBoundingClientRect().width;
    let b = trig.parentElement;
    while (b && b.parentElement && b.getBoundingClientRect().width < tw + 40) b = b.parentElement;
    // only step out one more level if that wrapper is still box-sized and holds no other answer inputs
    const p = b && b.parentElement;
    if (p && p.getBoundingClientRect().width <= b.getBoundingClientRect().width + 80 && p.querySelectorAll("[data-boxid]").length === 1 &&
        ![...p.querySelectorAll("input:not([type=hidden]), select, textarea")].some((e) => e.getBoundingClientRect().width >= 25)) return p;
    return b;
  }).filter(Boolean);
  const inMathBox = (el) => mathBoxes.some((b) => b.contains(el));
  for (const t of document.querySelectorAll("input:not([type]), input[type=text], input[type=number], input[type=tel], textarea")) {
    if (skip(t) || !vis(t) || t.readOnly || t.disabled) continue;
    const tr = t.getBoundingClientRect();
    const inQ = !!t.closest(".waQBox, [data-view-position]");
    if (inQ ? (tr.width < 8 || tr.height < 4) : (tr.width < 25 || tr.height < 12)) continue;
    const mt = t.closest("[aria-label*='math' i], .mathtype, [class*=mathtype], [class*=MathType], .wrs_editor");
    if (inMathBox(t) || (mt && mt.getBoundingClientRect().width < 500)) continue;
    const inQuestion = !!t.closest(".waQBox, [data-view-position]");
    if (!inQuestion && /search|login|user|pass|email/i.test((t.name || "") + (t.id || "") + (t.placeholder || ""))) continue;
    add("text", [t], {});
  }
  // answer areas that are editable elements rather than <input> (contenteditable / role=textbox)
  for (const e of document.querySelectorAll("[contenteditable=true], [contenteditable=''], [role=textbox]")) {
    if (e.matches("input, textarea") || skip(e) || !vis(e) || e.closest("[data-af-id]") || e.querySelector("[data-af-id]")) continue;
    if (!e.closest(".waQBox, [data-view-position]") || inMathBox(e) || e.closest("[data-boxid]")) continue;
    if (e.parentElement && e.parentElement.closest("[contenteditable=true], [role=textbox]")) continue;   // outermost only
    add("text", [e], { editable: true });
  }
  // radio groups and checkbox groups
  const rendered = (e) => { for (let a = e; a && a !== document.body; a = a.parentElement) { const s = getComputedStyle(a); if (s.display === "none" || s.visibility === "hidden") return false; } return true; };
  // option text that keeps math and pictures: MathML → text, img → alt, svg → title
  const mathText = (m) => {
    const R = (n) => { if (n.nodeType === 3) return n.textContent; if (n.nodeType !== 1) return ""; const k = [...n.childNodes].map(R);
      switch (n.localName) { case "msup": return `${k[0]}^${k[1] && k[1].length > 1 ? "(" + k[1] + ")" : k[1]}`; case "msub": return `${k[0]}_${k[1]}`;
        case "mfrac": return `(${k[0]})/(${k[1]})`; case "msqrt": return `sqrt(${k.join("")})`; case "mroot": return `root(${k[1]},${k[0]})`;
        case "mfenced": return (n.getAttribute("open") ?? "(") + k.join(n.getAttribute("separators") ?? ",") + (n.getAttribute("close") ?? ")");
        case "annotation": case "annotation-xml": return ""; default: return k.join(""); } };
    return R(m).replace(/\s+/g, "");
  };
  const optionText = (holder, input) => {
    if (!holder) return "";
    const c = holder.cloneNode(true);
    if (input) c.querySelectorAll("input").forEach((e) => e.remove());
    c.querySelectorAll("script, style, .MJX_Assistive_MathML, mjx-assistive-mml").forEach((e) => e.remove());
    c.querySelectorAll("math").forEach((m) => m.replaceWith(" " + mathText(m) + " "));
    c.querySelectorAll("img").forEach((m) => m.replaceWith(m.alt ? ` [image: ${m.alt}] ` : " [image] "));
    c.querySelectorAll("svg").forEach((s) => { const t = s.querySelector("title"); s.replaceWith(t ? ` [diagram: ${t.textContent}] ` : " [diagram] "); });
    return (c.innerText || c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240);
  };
  const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const finishChoices = (type, g, holders, extra) => {
    let texts = g.map((e, k) => optionText(holders[k], e));
    const bare = texts.map((t) => t.replace(/\[(image|diagram)[^\]]*\]/g, "").trim());
    const visual = texts.some((t) => /\[(image|diagram)/.test(t)) || holders.some((h) => h && h.querySelector("img, svg, canvas, math"));
    const clash = new Set(bare.map((t) => t.toLowerCase())).size < bare.length || bare.some((t) => !t);
    const options = g.map((e, k) => `${LETTERS[k]}) ${clash && !bare[k] ? "(picture — see the lettered screenshot)" : texts[k] || "(picture — see the lettered screenshot)"}`);
    add(type, g, { options, letters: g.length, ...(visual || clash ? { pictures: true } : {}), ...(extra || {}) });
  };
  const readOrder = (a, b) => { const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return Math.abs(A.top - B.top) > 20 ? A.top - B.top : A.left - B.left; };
  for (const type of ["radio", "checkbox"]) {
    const groups = new Map();
    for (const i of document.querySelectorAll(`input[type=${type}]`)) {
      if (skip(i) || i.disabled || !rendered(i)) continue;
      const k = i.name || ("__" + items.length + Math.random());
      if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i);
    }
    for (const g of groups.values()) {
      // reading order (rows, then left to right) so A, B, C… match what you see
      g.sort((a, b) => readOrder(a.parentElement || a, b.parentElement || b));
      const holders = g.map((i) => (i.labels && i.labels[0]) || i.closest("label") || i.parentElement);
      // a parent that holds several options is too wide: use the nearest block around each input instead
      const fixed = holders.map((h, k) => (h && g.filter((x) => h.contains(x)).length > 1 ? (g[k].closest("td, li, p") || g[k].parentElement) : h));
      finishChoices(type, g, fixed);
    }
  }
  // styled choices that aren't real inputs (role=radio / role=checkbox), grouped by their radiogroup or shared parent
  for (const role of ["radio", "checkbox"]) {
    const groups = new Map();
    for (const e of document.querySelectorAll(`[role=${role}]`)) {
      if (e.matches("input") || skip(e) || !vis(e) || e.closest("[data-af-id]") || e.getAttribute("aria-disabled") === "true") continue;
      const g = e.closest("[role=radiogroup], [role=group]") || e.parentElement.parentElement || e.parentElement;
      if (!groups.has(g)) groups.set(g, []); groups.get(g).push(e);
    }
    for (const g of groups.values()) {
      g.sort(readOrder);
      finishChoices(role === "radio" ? "radio" : "checkbox", g, g, { styled: true });
    }
  }
  // custom dropdowns that aren't <select>
  for (const c of document.querySelectorAll("[role=combobox]:not(input):not(select), [aria-haspopup=listbox]:not(button[aria-label^='Draw'])")) {
    if (skip(c) || !vis(c) || c.closest("[data-af-id]") || c.closest(".graphpad-root") || inMathBox(c)) continue;
    add("combo", [c], { current: c.innerText.trim().slice(0, 80) });
  }

  // question containers on this page (numbering, rescue and coverage all use these)
  const qBoxes = [...document.querySelectorAll(".waQBox, [id^=question][data-view-position]")].filter((q, i, arr) => vis(q) && !arr.some((o) => o !== q && o.contains(q)));
  const partLabelsOf = (q) => {
    const walk = document.createTreeWalker(q, NodeFilter.SHOW_TEXT); let t; const out = [];
    while ((t = walk.nextNode())) { const m = t.textContent.trim().match(/^\(([a-h])\)/); if (m && !t.parentElement.closest("script,style,.dcg-container")) out.push({ letter: m[1], node: t }); }
    return out;
  };
  const between = (el, from, toNode) => (from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) && (!toNode || (toNode.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING));
  const letterCovered = (q, labels, letter, nodes) => nodes.some((p) => { const idx = labels.indexOf(p); const nxt = labels.slice(idx + 1).find((x) => x.letter !== letter); return [...q.querySelectorAll("[data-af-id]")].some((el) => between(el, p.node, nxt && nxt.node)); });

  // ---- sweep: guarantee EVERY answer box in each question is detected. Multi-box parts like
  // "Find h(-2), h(0), h(2), and h(3)" put several small boxes on one part, and read-only display
  // boxes / odd wrappers can slip past the main rules — this catches whatever they missed so no
  // box is ever left out ("3 of 6 filled" when there are really 9). Radios/checkboxes/selects are
  // already grouped above, so only fill-in boxes are swept here. ----
  const answerSel = "input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=button]):not([type=submit]):not([type=file]):not([type=image]):not([type=reset]), textarea, [data-boxid], [contenteditable=true], [contenteditable='']:not([contenteditable=false]), [role=textbox]";
  const addBox = (el) => {
    const boxid = el.getAttribute("data-boxid") || (el.closest("[data-boxid]") && el.closest("[data-boxid]").getAttribute("data-boxid"));
    if (boxid) { if (seenField.has(boxid)) return; seenField.add(boxid); const hid = document.getElementById(boxid); const backing = hid && hid.tagName === "INPUT" && hid.type === "hidden" ? hid : null; add("math", backing ? [backing, el] : [el], { field: boxid, ...(backing ? {} : { noHidden: true }) }); return; }
    if (el.matches("input, textarea")) add("text", [el]);
    else add("text", [el], { editable: true });
  };
  for (const q of qBoxes) {
    for (const el of q.querySelectorAll(answerSel)) {
      if (el.hasAttribute("data-af-id") || el.closest("[data-af-id]")) continue;      // already detected
      if (skip(el) || !vis(el) || el.disabled) continue;
      if (el.matches("input, textarea") && el.readOnly && !el.closest("[data-boxid]")) { /* still add: WebAssign shows some answer boxes read-only */ }
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 8) continue;
      if (inMathBox(el) && !el.hasAttribute("data-boxid")) continue;                   // internal part of a math box already added
      if (el.closest("[class*=mathtype i], .wrs_editor, .dcg-container")) continue;    // a math-pad's own editor, not a separate answer
      if (el.matches("input, textarea") && /(^|\b)(search|login|username|user_?name|passwd|password|email)(\b|$)/i.test((el.name || "") + " " + (el.id || "") + " " + (el.placeholder || ""))) continue;
      addBox(el);
    }
  }

  if (!items.length) return { count: 0 };

  // ---- context: question number, part letter, nearby words ----
  const ownText = (root) => { const t = root.cloneNode(true); t.querySelectorAll("script,style,select,.dcg-container,.graphpad-toolbar-list,section[role=region]").forEach((e) => e.remove()); return (t.innerText || t.textContent || "").replace(/\s+/g, " ").trim(); };
  const partRe = /^\(?([a-z]|i{1,3}|iv|v)\)/i;
  // the short label printed right before a box ("h(0) =", "domain", "range", "x ="), used to tell
  // several boxes of one part apart. Walk backward in reading order, stop at the previous answer box.
  const cleanLabel = (s) => { s = (s || "").replace(/\s+/g, " ").trim();
    const sent = s.match(/[.?]\s+([^.?]*)$/);                 // only the text after the last sentence break
    const tail = (sent ? sent[1] : s).trim();
    const m = tail.match(/([A-Za-z]\s*\(\s*[-–−]?\s*\d[^)]*\)\s*=?|[A-Za-z][A-Za-z0-9']*\s*=|domain|range|net change|slope|midpoint|distance)\s*$/i);
    if (m) return m[0].replace(/\s+/g, " ").trim();
    return tail.length <= 22 ? tail : ""; };
  const labelBefore = (el, q) => {
    const myId = el.getAttribute("data-af-id") || "\0";      // el's own hidden/trigger share this id — don't stop on them
    const diff = (x) => x.getAttribute("data-af-id") !== myId;
    const stop = (n) => {
      if (n.nodeType !== 1 || n === el || n.getAttribute("data-af-id") === myId) return false;
      if ((n.matches("input:not([type=hidden]),textarea,select,[data-boxid]") || n.hasAttribute("data-af-id")) && diff(n)) return true;
      return [...n.querySelectorAll("input:not([type=hidden]),textarea,select,[data-boxid],[data-af-id]")].some(diff);
    };
    let acc = "", cur = el;
    for (let hops = 0; hops < 80 && cur && cur !== q && cur !== document.body; hops++) {
      let sib = cur.previousSibling;
      while (sib) {
        if (stop(sib)) return cleanLabel(acc);
        const txt = sib.nodeType === 3 ? sib.textContent : (sib.nodeType === 1 ? (sib.innerText || sib.textContent || "") : "");
        if (txt) acc = txt + acc;
        if (acc.replace(/\s+/g, "").length >= 36) return cleanLabel(acc);
        sib = sib.previousSibling;
      }
      cur = cur.parentElement;
    }
    return cleanLabel(acc);
  };
  const qOrder = [];
  for (const it of items) {
    const el = it._el.type === "hidden" ? (document.querySelector(`[data-boxid="${it.field}"]`) || document.getElementById("graphpad_div_" + it.field) || it._el) : it._el;
    const q = el.closest("[data-view-position]") || el.closest(".waQBox") || el.closest("[id^=question], [id^=Question], .question, li[id]");
    if (q && !qOrder.includes(q)) qOrder.push(q);
    // Q1, Q2… = order on this page; WebAssign's own number kept for the log
    const pageNo = qBoxes.indexOf(q) >= 0 ? qBoxes.indexOf(q) + 1 : (q ? qOrder.indexOf(q) + 1 : 0);
    it.question = pageNo ? String(pageNo) : "";
    it.waNumber = q ? (q.getAttribute("data-view-position") || "") : "";
    let a = el.parentElement, t = "";
    for (let k = 0; k < 6 && a && a !== document.body; k++, a = a.parentElement) { t = ownText(a); if (t.length >= 15) break; }
    it.near = t.slice(0, 260);
    if (it.kind === "text" || it.kind === "math") { const lb = labelBefore(el, q); if (lb && lb.length <= 40) it.label = lb; }
    const tw = document.createTreeWalker(q || document.body, NodeFilter.SHOW_TEXT); let part = "", x;
    while ((x = tw.nextNode())) { if (el.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING) break; const s = x.textContent.trim(); if (partRe.test(s)) part = s.slice(0, 160); }
    it.part = part;
    it.letter = ((part.match(/^\(?([a-z]|i{1,3}|iv|v)\)/i) || [])[1] || "").toLowerCase();
    delete it._el;
  }

  // ---- optionally keep only questions that are on screen ----
  let kept = items;
  if (onlyVisible) {
    const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; };
    kept = items.filter((it) => {
      const el = document.querySelector(`[data-af-id="${it.id}"]:not([type=hidden])`) || document.querySelector(`[data-af-id="${it.id}"]`);
      const q = el && el.closest("[id^=question], [id^=Question], .question, .waQBox, .standard, li[id]");
      return el && (onScreen(el) || (q && onScreen(q)));
    });
    const keep = new Set(kept.map((i) => i.id));
    items.forEach((it) => { if (!keep.has(it.id)) document.querySelectorAll(`[data-af-id="${it.id}"]`).forEach((e) => e.removeAttribute("data-af-id")); });
    if (!kept.length) return { count: 0, offscreen: items.length };
  }
  // ---- coverage check: every part must have an answer spot. A part letter counts as covered if
  // ANY of its occurrences has an answer spot (labels often repeat in a descriptive preamble), so
  // a part is flagged only when it's genuinely missing everywhere. ----
  const missingParts = [];
  for (const q of qBoxes) {
    const num = String(qBoxes.indexOf(q) + 1);
    const labels = partLabelsOf(q);
    const byLetter = new Map();
    labels.forEach((p) => { if (!byLetter.has(p.letter)) byLetter.set(p.letter, []); byLetter.get(p.letter).push(p); });
    for (const [letter, nodes] of byLetter) {
      if (letterCovered(q, labels, letter, nodes)) continue;
      // report the LAST occurrence — the real answer area, not the preamble mention
      const p = nodes[nodes.length - 1];
      const idx = labels.indexOf(p);
      const next = labels.slice(idx + 1).find((x) => x.letter !== letter);
      let html = "", node = p.node.parentElement;
      for (let hops = 0; node && hops < 12 && html.length < 1500; hops++) {
        if (next && node.contains(next.node) && !node.contains(p.node)) break;
        html += node.outerHTML.replace(/\s+/g, " ").replace(/<svg[\s\S]*?<\/svg>/g, "<svg/>").slice(0, 600) + " ⟫ ";
        node = node.nextElementSibling || (node.parentElement !== q ? node.parentElement.nextElementSibling : null);
      }
      // every input in this question, and why the scan skipped it
      const why = (e) => {
        if (e.hasAttribute("data-af-id")) return "USED";
        if (e.hasAttribute("data-boxid")) { const b = document.getElementById(e.getAttribute("data-boxid")); return b ? `math box → field ${e.getAttribute("data-boxid")}` : `math box (no backing field ${e.getAttribute("data-boxid")})`; }
        if (e.type === "hidden") return "hidden type";
        const r = e.getBoundingClientRect(), s = getComputedStyle(e);
        if (s.display === "none" || s.visibility === "hidden" || !r.width) return "not visible";
        if (e.readOnly) return "read-only"; if (e.disabled) return "disabled";
        if (r.width < 8 || r.height < 4) return `too small ${Math.round(r.width)}x${Math.round(r.height)}`;
        if (mathBoxes.some((b) => b.contains(e))) return "inside a math box";
        return "not matched by any rule";
      };
      const inputs = [...q.querySelectorAll("input, textarea, select, [data-boxid], [contenteditable=true], [role=textbox], [role=radio], [role=combobox]")].map((e) =>
        `${e.tagName.toLowerCase()}${e.type ? "[" + e.type + "]" : ""}${e.name ? " name=" + e.name : ""}${e.id ? " id=" + e.id : ""}${e.className && typeof e.className === "string" ? " ." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : ""} → ${why(e)}`).filter((s) => !/hidden type/.test(s)).slice(0, 25);
      missingParts.push({ number: num, part: letter, text: p.node.textContent.trim().slice(0, 120), html: html.slice(0, 1800), inputs });
    }
  }
  const uncovered = qBoxes.filter((q) => !q.querySelector("[data-af-id]")).map((q) => {
    const c = q.cloneNode(true); c.querySelectorAll("script,style,svg,.dcg-container").forEach((e) => e.remove());
    return { number: String(qBoxes.indexOf(q) + 1),
             text: (c.innerText || c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
             html: c.outerHTML.replace(/\s+/g, " ").slice(0, 1500) };
  });
  const perQuestion = {};
  kept.forEach((it) => { const k = it.question ? "Q" + it.question : "other"; perQuestion[k] = (perQuestion[k] || 0) + 1; });

  // ---- readable page text with a [qN] marker where each answer goes ----
  const c = document.body.cloneNode(true);
  c.querySelectorAll("script,style,noscript,header,nav,footer,.dcg-container,.graphpad-toolbar-list,section[role=region],#mathtype-overlay").forEach((e) => e.remove());
  c.querySelectorAll("sup").forEach((e) => e.replaceWith("^(" + e.textContent + ")"));
  c.querySelectorAll("sub").forEach((e) => e.replaceWith("_(" + e.textContent + ")"));
  const marked = new Set();
  c.querySelectorAll("[data-af-id]").forEach((e) => {
    const id = e.getAttribute("data-af-id");
    if (e.type === "radio" || e.type === "checkbox") { e.replaceWith(marked.has(id) ? " ○ " : ` [${id}] ○ `); marked.add(id); return; }
    if (e.type === "hidden") { e.remove(); return; }
    if (marked.has(id)) { e.remove(); return; }
    marked.add(id); e.replaceWith(` [${id}] `);
  });
  const text = (c.innerText || c.textContent || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const needsImages = items.some((i) => i.pictures) || [...document.querySelectorAll("img")].some((i) => { const r = i.getBoundingClientRect(); return r.width > 90 && r.height > 60 && !i.closest(".graphpad-root,.dcg-container,header,nav"); });
  return { count: kept.length, items: kept, perQuestion, needsImages, text: text.slice(0, 70000), questionCount: qBoxes.length, uncovered, missingParts };
}

// Fill everything that doesn't need real keystrokes (text boxes, dropdowns, radio, checkboxes).
export function waFillDom(answers) {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  const txt = (e) => (e ? (e.innerText || e.textContent || "") : "").replace(/\s+/g, " ").trim();
  const alts = (e) => (e ? [...e.querySelectorAll("img[alt]")].map((m) => m.alt.trim()).filter(Boolean).join(" ") : "");
  const labelOfAt = (i, idx) => {
    const holder = (i.labels && i.labels[0]) || i.closest("label") || i.parentElement;
    const t = txt(holder), a = alts(holder);
    if (t && t !== "on") return t + (a ? " " + a : "");
    if (a) return a;
    if ((holder && holder.querySelector("img, svg, canvas")) || !i.value || i.value === "on") return `picture ${idx + 1}`;
    return i.value;
  };
  const sortRead = (g) => g.sort((a, b) => { const A = (a.parentElement || a).getBoundingClientRect(), B = (b.parentElement || b).getBoundingClientRect(); return Math.abs(A.top - B.top) > 20 ? A.top - B.top : A.left - B.left; });
  const pick = (arr, get, want) => { const w = norm(want); return arr.find((x) => norm(get(x)) === w) || arr.find((x) => norm(get(x)).startsWith(w)) || arr.find((x) => norm(get(x)).includes(w)) || arr.find((x) => w.includes(norm(get(x))) && norm(get(x)).length > 2); };
  const fire = (el) => ["input", "change", "blur"].forEach((t) => el.dispatchEvent(new Event(t, { bubbles: true })));
  const letterOf = (v) => { const s = String(v).trim(); const m = s.match(/^\(?([A-Za-z])\)?(?:[.):]|\s|$)/); if (!m) return -1;
    // a bare letter ("C"), or a clear "C)"/"C."/"(C)" prefix even when the full option text follows ("C) [-3,2]U4")
    const strong = /^\(?[A-Za-z]\)/.test(s) || /^[A-Za-z][.):]/.test(s);
    return (strong || s.length <= 3) ? m[1].toUpperCase().charCodeAt(0) - 65 : -1; };
  const readOrder = (a, b) => { const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return Math.abs(A.top - B.top) > 20 ? A.top - B.top : A.left - B.left; };
  const out = {};
  for (const [id, v] of Object.entries(answers)) {
   try {
    let els = [...document.querySelectorAll(`[data-af-id="${id}"]`)];
    if (!els.length) { out[id] = "missing"; continue; }
    if (els[0].type === "radio" || els[0].type === "checkbox" || (els[0].getAttribute && /^(radio|checkbox)$/.test(els[0].getAttribute("role") || ""))) els = sortRead(els);
    const rawLabels = els.map((i, k) => labelOfAt(i, k));
    const dup = new Set(rawLabels.map((l) => l.toLowerCase())).size < rawLabels.length;
    const labelOf = (i) => (dup ? `picture ${els.indexOf(i) + 1}` : labelOfAt(i, els.indexOf(i)));
    const el = els[0];
    if (el.tagName === "SELECT") {
      const real = [...el.options].filter((o, k) => !(k === 0 && (o.value === "" || /^(-+|select|choose|escoge|\?)/i.test(o.text.trim()))) && o.text.trim());
      const li = letterOf(v);
      const o = (li >= 0 && real[li]) || pick([...el.options], (o) => o.text, String(v).replace(/^[A-Z]\)\s*/, "")) || [...el.options].find((o) => norm(o.value) === norm(v));
      if (o) { el.value = o.value; fire(el); out[id] = "✓ " + (li >= 0 ? String(v).trim().toUpperCase().replace(/[^A-Z]/g, "") : o.text.trim()); } else out[id] = `✗ no option “${v}”`;
    } else if ((el.type === "radio" || (el.getAttribute && el.getAttribute("role") === "radio")) && letterOf(Array.isArray(v) ? v[0] : v) >= 0) {
      const g = els.slice().sort((a, b) => readOrder(a.tagName === "INPUT" ? (a.parentElement || a) : a, b.tagName === "INPUT" ? (b.parentElement || b) : b));
      const r = g[letterOf(Array.isArray(v) ? v[0] : v)];
      if (r) { r.click(); if (r.tagName === "INPUT" && !r.checked) { r.checked = true; fire(r); }
        const ok = r.tagName === "INPUT" ? r.checked : r.getAttribute("aria-checked") === "true";
        out[id] = (ok ? "✓ " : "? ") + String(Array.isArray(v) ? v[0] : v).trim().toUpperCase().replace(/[^A-Z]/g, ""); }
      else out[id] = `✗ there is no option ${v}`;
    } else if ((el.type === "checkbox" || (el.getAttribute && el.getAttribute("role") === "checkbox")) && (Array.isArray(v) ? v : String(v).split(/[\s,;|]+/)).filter(Boolean).every((x) => letterOf(x) >= 0)) {
      const g = els.slice().sort((a, b) => readOrder(a.tagName === "INPUT" ? (a.parentElement || a) : a, b.tagName === "INPUT" ? (b.parentElement || b) : b));
      const want = new Set((Array.isArray(v) ? v : String(v).split(/[\s,;|]+/)).filter(Boolean).map(letterOf));
      g.forEach((b, k) => { const on = want.has(k); const is = b.tagName === "INPUT" ? b.checked : b.getAttribute("aria-checked") === "true"; if (on !== is) b.click(); });
      out[id] = "✓ " + ([...want].sort().map((k) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[k]).join(", ") || "none checked");
    } else if (el.getAttribute && el.getAttribute("role") === "radio" && el.tagName !== "INPUT") {
      const lab = (e, k) => ((e.getAttribute("aria-label") || e.innerText || e.textContent || "").replace(/\s+/g, " ").trim() || [...e.querySelectorAll("img[alt]")].map((m) => m.alt).join(" ") || `picture ${k + 1}`);
      const sorted = sortRead(els);
      const r = pick(sorted, (e) => lab(e, sorted.indexOf(e)), v);
      if (r) { r.click(); out[id] = (r.getAttribute("aria-checked") === "true" ? "✓ " : "? ") + lab(r, sorted.indexOf(r)).slice(0, 60); } else out[id] = `✗ no choice “${v}”`;
    } else if (el.type === "radio") {
      const r = pick(els, labelOf, v); if (r) { r.click(); if (!r.checked) { r.checked = true; fire(r); } out[id] = "✓ " + labelOf(r).trim().slice(0, 60); } else out[id] = `✗ no choice “${v}”`;
    } else if (el.type === "checkbox") {
      const want = (Array.isArray(v) ? v : String(v).split(/\s*[;|]\s*/)).filter(Boolean);
      const chosen = want.map((w) => pick(els, labelOf, w)).filter(Boolean);
      els.forEach((b) => { const on = chosen.includes(b); if (b.checked !== on) b.click(); });
      out[id] = chosen.length ? "✓ " + chosen.map((b) => labelOf(b).trim().slice(0, 30)).join("; ") : "✓ none checked";
    } else if (el.isContentEditable || (el.getAttribute && el.getAttribute("role") === "textbox" && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) {
      el.focus();
      try { document.execCommand("selectAll", false); document.execCommand("insertText", false, String(v)); } catch (e) {}
      if (norm(el.textContent) !== norm(v)) { el.textContent = String(v); el.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(v), inputType: "insertText" })); }
      fire(el); el.blur();
      out[id] = norm(el.textContent) === norm(v) ? "✓ " + el.textContent.trim() : "? " + el.textContent.trim();
    } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      // set the value through the native setter, but never let a frozen/redefined
      // prototype (some pages replace it) throw and take the whole batch down
      try { const d = Object.getOwnPropertyDescriptor(proto, "value"); if (d && d.set) d.set.call(el, String(v)); else el.value = String(v); }
      catch (e) { try { el.value = String(v); } catch (e2) {} }
      fire(el);
      out[id] = norm(el.value) === norm(v) ? "✓ " + el.value : "? " + el.value;
    } else {
      // element didn't match any known kind — record it instead of leaving it silently unfilled
      out[id] = `✗ can't fill a <${el.tagName.toLowerCase()}${el.type ? " type=" + el.type : ""}> here`;
    }
   } catch (e) { out[id] = out[id] || ("? " + (e && e.message || e)); }
  }
  try { if (window.waHtmlPulldown && window.waHtmlPulldown.refresh) window.waHtmlPulldown.refresh(); } catch (e) {}
  return out;
}

// Visual check: marks every answer spot on the page (green = verified click spot, red = problem, gray = off screen).
export function waMarkAll(targets) {
  document.querySelectorAll(".__af_mark").forEach((e) => e.remove());
  const mk = (x, y, text, color, w, h) => {
    const m = document.createElement("div"); m.className = "__af_mark";
    Object.assign(m.style, { position: "absolute", left: `${x + scrollX}px`, top: `${y + scrollY}px`, zIndex: 2147483647, pointerEvents: "none",
      font: "bold 11px system-ui,sans-serif", color: "#fff", background: color, borderRadius: "9px", padding: "1px 6px", transform: "translate(-50%,-50%)", whiteSpace: "nowrap" });
    m.textContent = text; document.body.appendChild(m);
    if (w) { const o = document.createElement("div"); o.className = "__af_mark"; Object.assign(o.style, { position: "absolute", left: `${x - w / 2 + scrollX}px`, top: `${y - h / 2 + scrollY}px`, width: `${w}px`, height: `${h}px`, border: `2px solid ${color}`, borderRadius: "6px", zIndex: 2147483646, pointerEvents: "none" }); document.body.appendChild(o); }
  };
  const res = [];
  for (const t of targets) {
    let el = null, x = 0, y = 0;
    if (t.kind === "math") {
      const trig = [...document.querySelectorAll(`[data-boxid="${t.field}"]`)].find((e) => e.getBoundingClientRect().width > 0);
      if (trig) { let b = trig.parentElement; while (b && b.getBoundingClientRect().width < trig.getBoundingClientRect().width + 40) b = b.parentElement; el = b || trig;
        const r = el.getBoundingClientRect(); x = Math.round(Math.max(r.left + 4, Math.min(r.left + 18, trig.getBoundingClientRect().left - 20))); y = Math.round(r.top + r.height / 2); }
    } else if (t.kind === "graph") {
      const h = document.getElementById("graphpad_div_" + t.field); el = h && (h.querySelector(".dcg-graph-outer") || h);
      if (el) { const r = el.getBoundingClientRect(); x = Math.round(r.left + r.width / 2); y = Math.round(r.top + r.height / 2); }
    } else {
      el = document.querySelector(`[data-af-id="${t.id}"]`);
      if (el) { const r = el.getBoundingClientRect(); x = Math.round(r.left + Math.min(r.width / 2, 20)); y = Math.round(r.top + r.height / 2); }
    }
    if (!el) { res.push({ id: t.id, status: "missing" }); continue; }
    const r = el.getBoundingClientRect();
    const on = r.bottom > 0 && r.top < innerHeight;
    let status = "offscreen", why = "";
    if (on) {
      const hit = document.elementFromPoint(x, y);
      status = hit && (el === hit || el.contains(hit)) && !(t.kind === "math" && hit.closest("[data-boxid]")) ? "ok" : "bad";
      if (status === "bad") why = hit ? hit.tagName.toLowerCase() + (hit.getAttribute("aria-label") ? `[${hit.getAttribute("aria-label").slice(0, 30)}]` : "") : "nothing";
    }
    const color = status === "ok" ? "#15803d" : status === "bad" ? "#b91c1c" : "#6b7280";
    mk(r.left + r.width / 2, r.top + r.height / 2, "", color, r.width + 6, r.height + 6);
    mk(x, y, t.label, color);
    res.push({ id: t.id, status, why });
  }
  setTimeout(() => document.querySelectorAll(".__af_mark").forEach((e) => e.remove()), 12000);
  return res;
}

// Click WebAssign's "Save Progress" (saves without submitting; the page reloads with every answer shown).
export function waSaveProgress() {
  const b = [...document.querySelectorAll("button, input[type=button], input[type=submit], a")].find((e) =>
    /^\s*save(\s+(progress|work|answers?))?\s*$/i.test((e.value || e.textContent || e.getAttribute("aria-label") || "").trim()) && e.getBoundingClientRect().width > 0);
  if (!b) return false;
  b.click();
  return true;
}

// Write WebAssign's saved MathML straight into a math answer field.
export function waWriteMath(field, mathml) {
  try {
    const el = document.getElementById(field) || document.querySelector(`input[name="${field}"]`);
    if (!el) return { stored: null, diag: { field, error: "no element with this id/name" } };
    const before = el.value;
    el.value = mathml;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    const after = el.value;
    // readable version for the report — never allowed to break the write
    let stored = null;
    try {
      const d = new DOMParser().parseFromString(after, "text/xml");
      if (!d.querySelector("parsererror")) {
        const R = (n) => { if (n.nodeType === 3) return n.textContent; const k = [...n.childNodes].map(R);
          switch (n.localName) { case "msup": return `${k[0]}^${k[1].length > 1 ? "(" + k[1] + ")" : k[1]}`; case "mfrac": return `(${k[0]})/(${k[1]})`;
            case "msqrt": return `sqrt(${k.join("")})`; case "mfenced": return (n.getAttribute("open") ?? "(") + k.join(n.getAttribute("separators") ?? ",") + (n.getAttribute("close") ?? ")"); default: return k.join(""); } };
        stored = R(d.documentElement).replace(/\s+/g, " ").trim() || null;
      }
    } catch (e) {
      // parser blocked (e.g. Trusted Types) — fall back to stripping tags
      stored = after.replace(/<[^>]+>/g, "").replace(/\s+/g, "").trim() || null;
    }
    const ok = !!after && after.includes("<math") && (after !== before || after === mathml);
    return { stored: ok ? (stored || "(written)") : null, diag: { field, changed: after !== before, exact: after === mathml } };
  } catch (err) {
    return { stored: null, diag: { field, error: String(err && err.message || err) } };
  }
}

// Write graph objects straight into GraphPad's saved answer (keeps the question's own grid settings).
export function waWriteGraph(field, objectsXml) {
  const el = document.getElementById(field);
  if (!el) return { ok: false, why: "graph not found" };
  const cur = el.value || "";
  let val;
  if (/<os\s*\/>|<os>[\s\S]*?<\/os>/.test(cur)) val = cur.replace(/<os\s*\/>|<os>[\s\S]*?<\/os>/, "<os>" + objectsXml + "</os>");
  else val = `<?xml version="1.0"?>\n<cp v="1.0"><xmin>-10</xmin><xmax>10</xmax><ymin>-10</ymin><ymax>10</ymax><os>${objectsXml}</os></cp>`;
  el.value = val;
  el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

export function waReload() { location.reload(); return true; }

// Full structural snapshot of a graph/answer element, so an unknown widget can be diagnosed from one log.
export function waSnapshot(field) {
  const holder = document.getElementById("graphpad_div_" + field) || document.getElementById(field);
  const hidden = document.getElementById(field);
  if (!holder && !hidden) return { found: false };
  const root = (holder && holder.closest("[id^=question], .question, .waQBox, li[id]")) || (holder || hidden).parentElement;
  const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + "…" : s);
  const el = holder || hidden;
  const info = {
    field, savedValue: clip(hidden && hidden.value, 500),
    holderTag: el.tagName, holderClass: typeof el.className === "string" ? el.className : "",
    canvases: [...(root || document).querySelectorAll("canvas, svg")].map((c) => ({ tag: c.tagName, w: c.width || c.clientWidth, h: c.height || c.clientHeight, cls: (typeof c.className === "string" ? c.className : (c.className.baseVal || "")).slice(0, 60) })),
    controls: [...(root || document).querySelectorAll("button, [role=button], a[href='#'], input, select")].slice(0, 40).map((b) => ({ tag: b.tagName, type: b.type || "", text: (b.value || b.textContent || "").replace(/\s+/g, " ").trim().slice(0, 24), label: (b.getAttribute("aria-label") || b.title || "").slice(0, 30) })),
    aria: [...(root || document).querySelectorAll("[aria-label]")].slice(0, 8).map((e) => e.getAttribute("aria-label").slice(0, 60)),
    html: clip((root || el).outerHTML.replace(/\s+/g, " ").replace(/<svg[\s\S]*?<\/svg>/g, "<svg/>"), 3000)
  };
  return { found: true, info };
}

// Are the answer boxes we have answers for actually on this page?
export function waFieldsPresent(fields, afIds) {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  let found = 0, total = 0;
  for (const f of fields || []) { total++; const t = [...document.querySelectorAll(`[data-boxid="${f}"]`)].find(vis) || document.getElementById("graphpad_div_" + f); if (t) found++; }
  for (const id of afIds || []) { total++; if (document.querySelector(`[data-af-id="${id}"]`)) found++; }
  return { found, total, all: total > 0 && found === total };
}

// Show a written answer inside its box right away (native MathML), so no page reload is needed.
// Runs in the extension's sandbox, where the page's parser restrictions don't apply.
export function waRenderMath(field, mathml) {
  try {
    const trig = [...document.querySelectorAll(`[data-boxid="${field}"]`)].find((t) => t.getBoundingClientRect().width > 0);
    if (!trig) return { shown: false, why: "box not found" };
    let box = trig.parentElement;
    while (box && box.getBoundingClientRect().width < trig.getBoundingClientRect().width + 40) box = box.parentElement;
    if (!box) return { shown: false, why: "box not found" };
    // keep WebAssign's own MathML holder in sync, if it has one
    box.querySelectorAll("div, span").forEach((d) => { if (!d.children.length && /^\s*<math/.test(d.textContent || "")) d.textContent = mathml; });
    const doc = new DOMParser().parseFromString(mathml, "application/xml");
    if (doc.querySelector("parsererror")) return { shown: false, why: "bad MathML" };
    const math = document.importNode(doc.documentElement, true);
    box.querySelectorAll(".__af_render").forEach((e) => e.remove());
    // hide the old rendered picture of the previous answer
    box.querySelectorAll("img").forEach((img) => { if (!img.closest("[data-boxid]")) img.style.display = "none"; });
    const holder = document.createElement("span");
    holder.className = "__af_render";
    holder.title = "Filled by Autofill Solver";
    holder.style.cssText = "display:inline-flex;align-items:center;min-height:1.6em;padding:0 6px;font-size:1.15em;vertical-align:middle;";
    holder.appendChild(math);
    trig.parentElement.insertBefore(holder, trig);
    return { shown: true };
  } catch (e) { return { shown: false, why: String(e.message || e) }; }
}

// Current saved graph XML plus the graph's own spoken description of what it shows.
export function waGraphState(field) {
  const hidden = document.getElementById(field);
  const holder = document.getElementById("graphpad_div_" + field);
  const outer = holder && holder.querySelector(".dcg-graph-outer[aria-label]");
  return { found: !!hidden, xml: hidden ? hidden.value : "", aria: outer ? outer.getAttribute("aria-label") : "" };
}
// Every graph field on the page.
export function waListGraphs() {
  return [...document.querySelectorAll("input[type=hidden]")].filter((h) => /^RG_\d/.test(h.id) && !/_settings$/.test(h.id) && document.getElementById("graphpad_div_" + h.id)).map((h) => h.id);
}

// Put big A/B/C… stickers on every choice (or remove them). Returns picture questions to photograph.
export function waChoiceStickers(show, ids) {
  document.querySelectorAll(".__af_sticker").forEach((e) => e.remove());
  if (!show) return [];
  const readOrder = (a, b) => { const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return Math.abs(A.top - B.top) > 20 ? A.top - B.top : A.left - B.left; };
  const out = [];
  for (const id of ids) {
    let els = [...document.querySelectorAll(`[data-af-id="${id}"]`)];
    if (!els.length) continue;
    els = els.sort((a, b) => readOrder(a.tagName === "INPUT" ? (a.parentElement || a) : a, b.tagName === "INPUT" ? (b.parentElement || b) : b));
    els.forEach((e, k) => {
      const holder = e.tagName === "INPUT" ? ((e.labels && e.labels[0]) || e.closest("label") || e.parentElement) : e;
      // the option's picture if it has one, otherwise the option itself
      const pic = holder.querySelector("img, svg, canvas") || (holder.parentElement && holder.parentElement.querySelectorAll("input[data-af-id='" + id + "']").length === 1 && holder.parentElement.querySelector("img, svg, canvas")) || holder;
      const r = pic.getBoundingClientRect();
      const s = document.createElement("div");
      s.className = "__af_sticker";
      s.textContent = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[k];
      Object.assign(s.style, { position: "absolute", left: `${r.left + scrollX + 4}px`, top: `${r.top + scrollY + 4}px`, zIndex: 2147483647, pointerEvents: "none",
        font: "bold 20px/1 system-ui, sans-serif", color: "#111", background: "#ffe14d", border: "2px solid #111", borderRadius: "6px", padding: "3px 8px" });
      document.body.appendChild(s);
    });
    const q = els[0].closest("[data-view-position], .waQBox") || els[0].parentElement;
    out.push({ id, q });
  }
  // one entry per question, with the id of its first sticker group
  const seen = new Set();
  return out.filter((o) => (seen.has(o.q) ? false : seen.add(o.q))).map((o) => o.id);
}
// Scroll a choice group into view and report the on-screen box around its choices (for cropping the screenshot).
export function waFrameChoices(id) {
  const all = [...document.querySelectorAll(`[data-af-id="${id}"]`)];
  if (!all.length) return null;
  const blockOf = (e) => {
    const h = e.tagName === "INPUT" ? ((e.labels && e.labels[0]) || e.closest("label") || e.parentElement) : e;
    return h.parentElement && h.parentElement.querySelectorAll(`[data-af-id="${id}"]`).length === 1 ? h.parentElement : h;
  };
  const box = () => {
    let top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity;
    for (const e of all) { const r = blockOf(e).getBoundingClientRect(); top = Math.min(top, r.top); bottom = Math.max(bottom, r.bottom); left = Math.min(left, r.left); right = Math.max(right, r.right); }
    return { top, bottom, left, right };
  };
  const b0 = box();
  // center the choices on screen (keep a strip above for the question text)
  window.scrollBy(0, b0.top - Math.max(90, (innerHeight - (b0.bottom - b0.top)) / 2));
  const b = box();
  return { top: Math.max(0, Math.round(b.top - 80)), bottom: Math.min(innerHeight, Math.round(b.bottom + 12)),
           left: Math.max(0, Math.round(b.left - 12)), right: Math.min(innerWidth, Math.round(b.right + 12)), vw: innerWidth, vh: innerHeight };
}
