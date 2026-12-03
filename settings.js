import { $, box, orderSel, modeSel, help } from "./core.js";

// ---------------- settings ----------------
const HELP = {
  fields: "Line 1 fills the first box, line 2 the second. Leave a line blank to skip a box. Or number them (\u201c1. D\u201d) to match each answer to its question number.",
  short: "Reads the question from the page and writes a short response. Set a Reference URL in Options for textbook-based answers.",
  drag: "One label per box in order, or a box name with a colon followed by its labels, like “Category:”."
};
const CHECKS = ["autofill", "useaudio", "fullpage", "savestudy", "autosave", "autoreload", "skipAudio"];
export const DEFAULT_MODEL = "claude-sonnet-5-5", FAST_MODEL = "claude-haiku-5-5";
export const modelName = () => ($("speed").value === "fast" ? FAST_MODEL : ($("model").value.trim() || DEFAULT_MODEL));
function updateMode() {
  help.textContent = HELP[modeSel.value] || "";
  $("pick").style.display = modeSel.value === "drag" ? "" : "none";
  const refHelp = $("refurlHelp"); if (refHelp) refHelp.style.display = modeSel.value === "short" ? "" : "none";
}
export function save() {
  const d = { answers: box.value, order: orderSel.value, mode: modeSel.value, apikey: $("apikey").value.trim(), model: $("model").value.trim(), audiolang: $("audiolang").value, speed: $("speed").value, scope: $("scope").value, refurl: ($("refurl") && $("refurl").value.trim()) || "" };
  CHECKS.forEach((c) => (d[c] = $(c).checked));
  chrome.storage.local.set(d);
}
chrome.storage.local.get(null, (d) => {
  if (d.answers) box.value = d.answers;
  if (d.order) orderSel.value = d.order;
  if (d.mode) modeSel.value = d.mode;
  if (d.apikey) $("apikey").value = d.apikey;
  if (d.model) $("model").value = d.model;
  if (typeof d.audiolang === "string") $("audiolang").value = d.audiolang;
  if (d.speed) $("speed").value = d.speed;
  if (d.scope) $("scope").value = d.scope;
  if (d.refurl && $("refurl")) $("refurl").value = d.refurl;
  CHECKS.forEach((c) => { if (typeof d[c] === "boolean") $(c).checked = d[c]; });
  updateMode();
});
[box, orderSel, $("apikey"), $("model"), $("audiolang"), $("speed"), $("scope"), $("refurl"), ...CHECKS.map($)].filter(Boolean).forEach((el) => el.addEventListener("change", save));
box.addEventListener("input", save);
modeSel.addEventListener("change", () => { updateMode(); save(); });

