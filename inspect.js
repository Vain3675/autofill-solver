// Collects the structure of a graphing widget so graph solving can be built against it.
// Runs in the page's MAIN world so it can see the page's own JavaScript objects.
export function inspectGraph() {
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  const attrs = (el) => { const o = {}; for (const a of el.attributes) if (a.value.length < 200) o[a.name] = a.value; return o; };
  const trunc = (s, n) => (s && s.length > n ? s.slice(0, n) + "…[cut]" : s);
  const GRAPH_RE = /graph|desmos|dcg|plot|canvas|jsx|board|calculator|geometry|coordinate/i;
  const out = { url: location.href, title: document.title, viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio } };

  // page globals that look graph-related
  const globals = {};
  for (const k of Object.getOwnPropertyNames(window)) {
    if (!GRAPH_RE.test(k) && !/^(WA|wa|webassign|WebAssign|Cengage|cengage|GT|gt)/.test(k)) continue;
    try { const v = window[k]; globals[k] = typeof v === "object" && v ? { type: "object", keys: Object.keys(v).slice(0, 40) } : typeof v; } catch (e) {}
  }
  out.globals = globals;
  if (window.Desmos) { try { out.desmos = { keys: Object.keys(window.Desmos).slice(0, 60), version: window.Desmos.version || null }; } catch (e) {} }

  // candidate graph containers
  const cands = [...document.querySelectorAll("body *")].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 250 || r.height < 200) return false;
    const s = [el.id, el.getAttribute("class"), el.getAttribute("aria-label"), el.getAttribute("role"), el.tagName].join(" ");
    return GRAPH_RE.test(s) || el.tagName === "CANVAS" || el.tagName === "svg";
  });
  const inner = cands.filter((el) => !cands.some((o) => o !== el && el.contains(o) && o.getBoundingClientRect().width > 250));
  out.containers = cands.slice(0, 25).map((el) => ({ tag: el.tagName, attrs: attrs(el), rect: rectOf(el), innermost: inner.includes(el) }));
  if (!cands.length) return out;

  // the biggest graph-ish area = the graph
  const graph = cands.sort((a, b) => { const A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return B.width * B.height - A.width * A.height; })[0];
  const g = graph.getBoundingClientRect();
  const near = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > g.left - 150 && r.left < g.right + 400 && r.bottom > g.top - 150 && r.top < g.bottom + 100; };

  out.canvases = [...document.querySelectorAll("canvas, svg")].filter(near).slice(0, 15).map((el) => ({ tag: el.tagName, attrs: attrs(el), rect: rectOf(el) }));
  out.buttons = [...document.querySelectorAll("button, [role=button], [role=menuitem], [role=radio], [aria-label], [title]")].filter(near)
    .filter((el) => el.getBoundingClientRect().width < 120).slice(0, 80)
    .map((el) => ({ tag: el.tagName, text: (el.textContent || "").trim().slice(0, 40), attrs: attrs(el), rect: rectOf(el) }));
  // numeric axis labels with positions (lets us map pixels <-> coordinates)
  const ticks = [];
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = tw.nextNode()) && ticks.length < 80) {
    const t = n.textContent.trim();
    if (!/^[−-]?\d+(\.\d+)?$/.test(t) || !n.parentElement || !near(n.parentElement)) continue;
    const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect();
    ticks.push({ text: t, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), parent: n.parentElement.tagName });
  }
  out.tickLabels = ticks;
  out.inputs = [...document.querySelectorAll("input, textarea, select, [contenteditable=true]")].filter(near).slice(0, 40)
    .map((el) => ({ tag: el.tagName, attrs: attrs(el), value: el.value, rect: rectOf(el) }));
  const objPanel = [...document.querySelectorAll("body *")].find((el) => /^Objects$/i.test((el.textContent || "").trim()) && near(el));
  if (objPanel) { let p = objPanel; for (let i = 0; i < 3 && p.parentElement; i++) p = p.parentElement; out.objectsPanelHTML = trunc(p.outerHTML, 8000); }
  out.graphHTML = trunc(graph.outerHTML, 12000);
  // any framework handle attached to the graph element
  out.graphElementProps = Object.getOwnPropertyNames(graph).filter((k) => !/^on/.test(k)).slice(0, 30);
  return out;
}
