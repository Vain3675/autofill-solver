import { $ } from "./core.js";

// ---------------- study list ----------------
export function activityTitle(tab, pageText) {
  const lines = pageText.split("\n").map((l) => l.trim()).filter((l) => l.length > 3 && l.length < 90);
  // prefer lines that look like an exercise title in any language
  const titled = lines.find((l) => /^(Práctica|Actividad|Exercice|Übung|Esercizio|Exercise|Activity|Problem|Question|Section|Lesson|Chapter|Unit|[A-Z]\. |\d+\.\d+ )/i.test(l));
  const base = (titled || lines[0] || tab.title || "Activity").slice(0, 70);
  const host = (() => { try { return new URL(tab.url).hostname.replace(/^www\./, ""); } catch (e) { return ""; } })();
  return host && !base.includes(host) ? `${base} · ${host}` : base;
}
export function saveStudy(tab, pageText, mode, inventory, transcripts, lines) {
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
export function renderStudy() {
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
    $("card").onclick = () => { flipped = !flipped; renderStudy(); };
    $("prevC").onclick = () => { cardIdx = (cardIdx - 1 + pairs.length) % pairs.length; flipped = false; renderStudy(); };
    $("nextC").onclick = () => { cardIdx = (cardIdx + 1) % pairs.length; flipped = false; renderStudy(); };
  });
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
$("sets").addEventListener("change", () => { cardIdx = 0; flipped = false; order = null; chrome.storage.local.set({ studyCurrent: $("sets").value }); renderStudy(); });
const setView = (v) => {
  studyView = v;
  ["viewCards", "viewList"].forEach((id) => {
    const el = $(id), active = (id === "viewCards" && v === "cards") || (id === "viewList" && v === "list");
    el.style.fontWeight = active ? "600" : "";
    el.style.background = active ? "var(--accent-light)" : "";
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
$("delSet").addEventListener("click", () => {
  const name = $("sets").value; if (!name || !confirm(`Delete "${name}" from your study list?`)) return;
  chrome.storage.local.get("study", (d) => { const s = d.study || {}; delete s[name]; chrome.storage.local.set({ study: s }, renderStudy); });
});

