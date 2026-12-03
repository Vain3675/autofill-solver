// Runs inside the page (one frame at a time, or every frame for "count" and "pick") via chrome.scripting.
// Everything it needs is defined inside run(), because Chrome serializes the function into the page.
//
// action: "count" | "preview" | "fill" | "inventory" | "pick"
// kind:   "fields" | "drag"
// order:  "auto" | "rows" | "columns" | "dom"
export async function run(action, kind, answers, order) {
  answers = (answers || []).map((a) => (a == null ? "" : String(a)));
  const norm = (s) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^\w\s()/]/g, "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rectOf = (el) => el.getBoundingClientRect();
  const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const letterIndex = (v) => { const m = String(v).trim().match(/^\(?([A-Za-z])\)?$/); return m ? LETTERS.indexOf(m[1].toUpperCase()) : -1; };

  const badge = (el, text, color) => {
    const r = rectOf(el), b = document.createElement("div");
    b.className = "__lbl_badge";
    b.textContent = text;
    Object.assign(b.style, {
      position: "absolute", left: `${r.left + scrollX - 10}px`, top: `${r.top + scrollY - 10}px`,
      background: color, color: "#fff", font: "bold 12px sans-serif", padding: "2px 6px",
      borderRadius: "10px", zIndex: 2147483647, pointerEvents: "none"
    });
    document.body.appendChild(b);
  };
  const clearBadges = () => document.querySelectorAll(".__lbl_badge").forEach((b) => b.remove());

  // ---- ordering ----
  // Visual rows (or columns): cluster elements into lines first, then sort inside each line.
  // Clustering keeps the comparison consistent, which a plain "within 15px" comparator does not.
  const byLines = (els, axis) => {
    const rows = axis === "rows";
    const main = rows ? "top" : "left", cross = rows ? "left" : "top", gap = rows ? 15 : 40;
    const items = els.map((el) => ({ el, r: rectOf(el) })).sort((a, b) => a.r[main] - b.r[main]);
    const lines = [];
    for (const it of items) {
      const line = lines[lines.length - 1];
      if (line && it.r[main] - line[0].r[main] <= gap) line.push(it);
      else lines.push([it]);
    }
    return lines.flatMap((l) => l.sort((a, b) => a.r[cross] - b.r[cross]).map((it) => it.el));
  };

  // Printed question numbers ("1.", "2)") with where they sit on screen, collected once.
  let numLabels = null;
  const labels = () => {
    if (numLabels) return numLabels;
    numLabels = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.parentElement || n.parentElement.closest("script, style, option")) continue;
      const m = n.textContent.trim().match(/^(\d{1,3})[.)]$/);
      if (!m) continue;
      const range = document.createRange(); range.selectNodeContents(n);
      numLabels.push({ n, num: parseInt(m[1], 10), r: range.getBoundingClientRect() });
    }
    return numLabels;
  };
  // up and to the left of the box (allowing a little slack), i.e. where a question number belongs
  const upLeft = (L, f) => L.r.width > 0 && L.r.right <= f.left + 5 && L.r.top <= f.top + 10;
  // Nearest number before the element in the page code.
  const domLabelFor = (el) => {
    let last = null;
    for (const L of labels()) {
      if (el.compareDocumentPosition(L.n) & Node.DOCUMENT_POSITION_FOLLOWING) break;
      last = L;
    }
    return last;
  };
  // Closest number up and to the left on screen: the lowest one, and of those the rightmost.
  const screenLabelFor = (el) => {
    const f = rectOf(el);
    let best = null;
    for (const L of labels()) {
      if (!upLeft(L, f)) continue;
      if (!best || L.r.top > best.r.top + 10 || (Math.abs(L.r.top - best.r.top) <= 10 && L.r.left > best.r.left)) best = L;
    }
    return best;
  };
  // Page-code number, unless the screen shows it can't be this box's (two-column grids whose code
  // runs row by row put "4." before the second blank of 1). Then use what's on screen.
  const labelNumberFor = (el) => {
    const d = domLabelFor(el);
    if (d && d.r.width > 0 && d.r.right <= rectOf(el).left + 5) return { num: d.num, screen: false };   // a number to the right can't be this box's
    const s = screenLabelFor(el);
    if (s) return { num: s.num, screen: true };
    return d ? { num: d.num, screen: false } : null;
  };

  // Numbered lists (<ol>) draw their numbers with CSS, so there's no "1." text to find.
  const listNumberFor = (el) => {
    const li = el.closest("ol > li");
    if (!li) return null;
    if (li.hasAttribute("value")) return parseInt(li.getAttribute("value"), 10);
    const ol = li.parentElement;
    const items = [...ol.children].filter((c) => c.tagName === "LI");
    return (parseInt(ol.getAttribute("start"), 10) || 1) + items.indexOf(li);
  };

  // A box with no number of its own belongs with the box before it in the page (e.g. an extra blank).
  // Use a numbering only if most boxes got one and there's more than one distinct number.
  const known = (x) => x !== null && !isNaN(x);
  const usable = (nums) => nums.length > 0 && nums.filter(known).length >= nums.length / 2 && new Set(nums.filter(known)).size > 1;
  const fillGaps = (nums) => { let prev = 0; return nums.map((x) => (known(x) ? (prev = x) : prev)); };
  const byNumber = (els, nums) => els.map((_, i) => i).sort((a, b) => nums[a] - nums[b] || a - b).map((i) => els[i]);

  // els must come in page order; that order breaks ties.
  // "Smart page code": use DOM order but validate it looks visually sane.
  // If boxes in DOM order jump around (e.g. right before left in same row), auto-fix to rows.
  const isVisuallyOk = (els) => {
    if (els.length < 3) return true;
    const rects = els.map(rectOf);
    // Check: for elements on the same visual row (within 20px), are they left-to-right?
    let violations = 0;
    for (let i = 1; i < rects.length; i++) {
      const prev = rects[i - 1], cur = rects[i];
      // Same row (tops within 20px) but current is to the LEFT of previous = wrong order
      if (Math.abs(prev.top - cur.top) < 20 && cur.left < prev.left - 10) violations++;
      // Current is ABOVE previous by a lot = wrong order (went backwards)
      if (cur.top < prev.top - 30) violations++;
    }
    return violations <= 1; // allow 1 minor glitch
  };

  // Try to find printed question numbers for ANY order mode — this is the most reliable way to sort
  const detectNumbers = (els) => {
    const list = els.map(listNumberFor);
    if (usable(list)) return { els: byNumber(els, fillGaps(list)), used: "question numbers", method: "list" };
    const found = els.map(labelNumberFor);
    const nums = found.map((x) => (x ? x.num : null));
    if (usable(nums)) return { els: byNumber(els, fillGaps(nums)), used: "question numbers", method: found.some((x) => x && x.screen) ? "screen" : "labels" };
    return null;
  };

  const sortEls = (els) => {
    if (order === "rows") return { els: byLines(els, "rows"), used: "rows" };
    if (order === "columns") return { els: byLines(els, "columns"), used: "columns" };

    // For BOTH "dom" and "auto": always try question numbers first — they're the most reliable
    // signal, especially for multi-column layouts where DOM order ≠ visual order ≠ number order
    const numbered = detectNumbers(els);
    if (numbered) return numbered;

    if (order === "dom") {
      // No question numbers found — use DOM order with visual sanity check
      if (isVisuallyOk(els)) return { els, used: "page code" };
      return { els: byLines(els, "rows"), used: "page code (auto-fixed to rows)" };
    }
    // Auto fallback: rows
    return { els: byLines(els, "rows"), used: "rows (no question numbers found)" };
  };

  // ------------------------- DRAG AND DROP -------------------------
  if (kind === "drag") {
    const attrText = (el) => [el.getAttribute("class"), el.id, el.getAttribute("aria-label"), el.getAttribute("role"),
      ...[...el.attributes].filter((a) => a.name.startsWith("data-")).map((a) => a.name + " " + a.value)].join(" ");

    if (action === "pick") {
      clearBadges();
      if (window.__lblPickCleanup) window.__lblPickCleanup();
      document.querySelectorAll("[data-lbl-picked]").forEach((e) => { e.style.outline = ""; e.removeAttribute("data-lbl-picked"); });
      window.__lblZones = [];
      const onClick = (e) => {
        e.preventDefault(); e.stopPropagation();
        const el = e.target;
        window.__lblZones.push(el);
        el.style.outline = "3px solid #e11d48"; el.setAttribute("data-lbl-picked", "1");
        badge(el, window.__lblZones.length, "#e11d48");
      };
      const onKey = (e) => { if (e.key === "Escape" || e.key === "Enter") done(); };
      const done = () => {
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("keydown", onKey, true);
        const tip = document.getElementById("__lbl_tip"); if (tip) tip.remove();
        window.__lblPickCleanup = null;
      };
      window.__lblPickCleanup = done;
      document.addEventListener("click", onClick, true);
      document.addEventListener("keydown", onKey, true);
      const tip = document.createElement("div");
      tip.id = "__lbl_tip";
      tip.textContent = "Click each drop zone in answer order. Press Enter or Esc when done, then click Fill in the panel.";
      Object.assign(tip.style, { position: "fixed", top: "8px", left: "50%", transform: "translateX(-50%)", background: "#0b57a4",
        color: "#fff", font: "13px sans-serif", padding: "8px 12px", borderRadius: "8px", zIndex: 2147483647 });
      document.body.appendChild(tip);
      return { count: 1, picking: true };
    }

    // Find drop zones (picked ones win).
    let zones, used;
    if (window.__lblZones && window.__lblZones.length && window.__lblZones.every((z) => document.contains(z))) {
      zones = window.__lblZones; used = "picked";
    } else {
      // Match drop zones by class/id/role/data attributes
      const ZONE_RE = /drop.?zone|droppable|drop.?target|drop.?area|drop.?box|\bdrop\b|cdk.?drop|dnd.?target|dnd.?drop|sortable|blank.?zone|answer.?zone|target.?zone|placeholder.?zone/i;
      let cand = [...document.querySelectorAll("*")].filter((el) => {
        if (!visible(el)) return false;
        const r = rectOf(el);
        if (r.width < 30 || r.height < 15 || r.width > 600 || r.height > 300) return false;
        // Primary: check attributes
        if (ZONE_RE.test(attrText(el))) return true;
        // Secondary: elements with ondrop/ondragover handlers
        if (el.getAttribute("ondrop") || el.getAttribute("ondragover")) return true;
        return false;
      });
      cand = cand.filter((el) => !cand.some((o) => o !== el && el.contains(o))); // innermost only

      // Fallback: if no zones found by attributes, look for empty bordered boxes near draggable labels
      if (!cand.length) {
        const draggables = [...document.querySelectorAll("[draggable=true], [cdkdrag], [class*=draggable], [class*=drag-item], [class*=dragItem], [class*=label-item], [class*=chip]")].filter(visible);
        if (draggables.length) {
          // find empty-ish boxes (with borders or background) that could be targets
          cand = [...document.querySelectorAll("div, span, td, li, section")].filter((el) => {
            if (!visible(el)) return false;
            const r = rectOf(el);
            if (r.width < 40 || r.height < 20 || r.width > 500 || r.height > 200) return false;
            const s = getComputedStyle(el);
            const hasBorder = s.borderStyle !== "none" && s.borderWidth !== "0px" && s.borderColor !== "rgba(0, 0, 0, 0)";
            const hasOutline = s.outlineStyle !== "none" && s.outlineWidth !== "0px";
            const hasBg = s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent" && s.backgroundColor !== "rgb(255, 255, 255)";
            if (!hasBorder && !hasOutline && !hasBg) return false;
            // must be mostly empty (no long text content)
            const text = (el.textContent || "").trim();
            if (text.length > 30) return false;
            // must not be one of the draggable labels
            if (draggables.some((d) => d === el || d.contains(el) || el.contains(d))) return false;
            return true;
          });
          cand = cand.filter((el) => !cand.some((o) => o !== el && el.contains(o)));
        }
      }
      ({ els: zones, used } = sortEls(cand));
    }
    const HEAD_RE = /^([^:]{1,60}):\s*(.*)$/;
    const grouped = answers.some((l) => HEAD_RE.test(l.trim()));
    if (!zones.length && !grouped) return { count: 0, dragNoZones: true };

    // Find a drop box by the heading written above it (e.g. "en casa").
    const findZoneByName = (name) => {
      const want = norm(name);
      if (!want) return null;
      let heads = [...document.querySelectorAll("body *")].filter((el) => {
        if (!visible(el) || el.classList.contains("__lbl_badge")) return false;
        const t = norm(el.textContent);
        return t.startsWith(want) && t.length <= want.length + 15;
      });
      heads = heads.filter((h) => !heads.some((o) => o !== h && h.contains(o)));
      for (const h of heads) {
        const hr = rectOf(h);
        const below = zones.filter((z) => { const r = rectOf(z);
          return r.top >= hr.top - 5 && r.left < hr.right + 20 && r.right > hr.left - 20; })
          .sort((a, b) => rectOf(a).top - rectOf(b).top);
        if (below.length) return below[0];
        let el = document.elementFromPoint(hr.left + 15, hr.bottom + 30);
        while (el && el !== document.body) {
          const r = rectOf(el);
          if (r.width >= 60 && r.height >= 40 && !el.contains(h)) return el;
          el = el.parentElement;
        }
      }
      return null;
    };

    // Drag inventory: collect zone positions, word bank labels, and image description
    if (action === "inventory") {
      // Word bank: find draggable labels (the items on the left that get dragged into zones)
      const DRAG_RE = /drag|label|chip|tile|token|draggable|choice|option|item|cdkdrag|sortable/i;
      const LABEL_SECTION_RE = /labels|etiquetas|word.?bank|opciones|choices/i;
      const inZone = (el) => zones.some((z) => z.contains(el));

      // --- Detect image-based labels (picture drag labels) ---
      // These are exercises where each draggable label is a picture, not text.
      let imageLabels = [];
      const findDraggableImages = () => {
        // Find all draggable containers that contain an image
        const draggables = [...document.querySelectorAll("[draggable=true], [class*=drag], [class*=label-item], [class*=chip], [class*=tile]")].filter((el) => {
          if (!visible(el) || inZone(el)) return false;
          const img = el.tagName === "IMG" ? el : el.querySelector("img");
          if (!img) return false;
          const r = rectOf(img);
          return r.width > 30 && r.height > 30; // real images, not tiny icons
        });
        // Deduplicate: keep only the outermost draggable ancestor
        const unique = draggables.filter((el) => !draggables.some((o) => o !== el && o.contains(el)));
        return unique.map((el, i) => {
          const img = el.tagName === "IMG" ? el : el.querySelector("img");
          const r = rectOf(el);
          return {
            index: i,
            alt: (img.getAttribute("alt") || "").trim(),
            src: img.src || "",
            top: Math.round(r.top),
            left: Math.round(r.left),
            width: Math.round(r.width),
            height: Math.round(r.height),
            // Store a CSS selector path so we can find this element again during fill
            selector: buildSelector(el)
          };
        });
      };

      // Build a unique CSS selector for an element
      const buildSelector = (el) => {
        const parts = [];
        let node = el;
        for (let i = 0; i < 8 && node && node !== document.body; i++) {
          let s = node.tagName.toLowerCase();
          if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
          if (node.className && typeof node.className === "string") {
            const cls = node.className.trim().split(/\s+/).filter((c) => c.length < 40).slice(0, 3);
            if (cls.length) s += "." + cls.map((c) => CSS.escape(c)).join(".");
          }
          // Add nth-child for disambiguation
          if (node.parentElement) {
            const siblings = [...node.parentElement.children].filter((c) => c.tagName === node.tagName);
            if (siblings.length > 1) s += `:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`;
          }
          parts.unshift(s);
          node = node.parentElement;
        }
        return parts.join(" > ");
      };

      imageLabels = findDraggableImages();

      // Method 1: Look for a "Labels" section container and get its children
      let wordBank = [];
      const labelContainers = [...document.querySelectorAll("*")].filter((el) => {
        const t = (el.textContent || el.getAttribute("aria-label") || "").trim();
        return LABEL_SECTION_RE.test(t) && t.length < 20 && visible(el);
      });
      for (const container of labelContainers) {
        // Get the parent that holds both the "Labels" header and the actual labels
        const parent = container.parentElement;
        if (!parent) continue;
        const labels = [...parent.querySelectorAll("[draggable=true], [class*=drag], [class*=label], [class*=chip]")].filter((el) => {
          if (!visible(el) || inZone(el)) return false;
          // Accept labels with text OR images
          const t = (el.textContent || "").trim();
          const hasImg = el.tagName === "IMG" || el.querySelector("img");
          return (t && t.length <= 60) || hasImg;
        });
        if (labels.length >= 2) {
          wordBank = [...new Set(labels.map((el) => {
            const t = (el.textContent || "").trim();
            if (t && t.length <= 60 && !/^(Labels|Skip to|Drop Zones|Skip to Drop Zones|Empty drop zone|\[image\])/i.test(t)) return t;
            // For image-only labels, use alt text
            const img = el.tagName === "IMG" ? el : el.querySelector("img");
            const alt = img ? (img.alt || "").trim() : "";
            return alt || "[image]";
          }))].filter(Boolean);

          // Also capture image labels from this container
          if (!imageLabels.length) {
            imageLabels = labels.filter((el) => el.tagName === "IMG" || el.querySelector("img")).map((el, i) => {
              const img = el.tagName === "IMG" ? el : el.querySelector("img");
              const r = rectOf(el);
              return {
                index: i,
                alt: (img.getAttribute("alt") || "").trim(),
                src: img.src || "",
                top: Math.round(r.top), left: Math.round(r.left),
                width: Math.round(r.width), height: Math.round(r.height),
                selector: buildSelector(el)
              };
            });
          }
          break;
        }
      }

      // Method 2: Fallback — find any draggable elements (including images with alt text)
      if (!wordBank.length) {
        const labelEls = [...document.querySelectorAll("body *")].filter((el) => {
          if (!visible(el) || inZone(el) || el.classList.contains("__lbl_badge")) return false;
          if (["SCRIPT", "STYLE", "svg"].includes(el.tagName)) return false;
          // Get text from content OR alt text for images
          const t = (el.textContent || "").trim() || el.getAttribute("alt") || "";
          const hasImg = el.tagName === "IMG" || el.querySelector("img");
          if (!hasImg && (!t || t.length > 60 || t.length < 1)) return false;
          if (hasImg && !t) return true; // image with no text is still valid
          let p = el;
          for (let i = 0; i < 5 && p && p !== document.body; i++, p = p.parentElement) {
            if (p.getAttribute("draggable") === "true" || DRAG_RE.test([p.getAttribute("class"), p.id, p.getAttribute("role"), ...[...p.attributes].filter((a) => a.name.startsWith("data-")).map((a) => a.name + " " + a.value)].join(" "))) return true;
          }
          return false;
        });
        wordBank = [...new Set(labelEls.map((el) => {
          const t = (el.textContent || "").trim();
          if (t && t.length <= 60) return t;
          // For image-only labels, use alt text
          const alt = el.getAttribute("alt") || (el.querySelector("img[alt]") || {}).alt || "";
          return alt.trim() || "[image]";
        }))].filter((w) => w && w.length > 0 && !/^(Labels|Skip to|Drop Zones|Skip to Drop Zones|Empty drop zone|\[image\])/i.test(w));
      }

      // Zone positions relative to viewport
      const zoneInfo = zones.map((z, i) => {
        const r = rectOf(z);
        return { idx: i + 1, left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), text: (z.textContent || "").trim().slice(0, 30) };
      });

      // Image description: look for "Image Description" links/buttons and get their content
      let imageDesc = "";
      // Check for expanded description text
      const descEls = [...document.querySelectorAll("[class*=description], [id*=description], [aria-label*=description], details, [class*=transcript]")];
      for (const el of descEls) {
        const t = (el.textContent || "").trim();
        if (t.length > 30 && /room|house|building|floor|clock|left|right|top|bottom|center/i.test(t)) { imageDesc = t.slice(0, 1000); break; }
      }
      // Also try clicking "Image Description" link if present
      if (!imageDesc) {
        const links = [...document.querySelectorAll("a, button, [role=button]")].filter((el) => /image.?desc|descripci/i.test(el.textContent.trim()) && el.textContent.trim().length < 40);
        if (links.length) {
          links[0].click();
          // Wait for popup/modal to render (McGraw Hill modals take time)
          await wait(800);
          // Search for description text in modals, popups, dialogs, or any newly visible element
          const findDesc = () => {
            const candidates = [...document.querySelectorAll("[class*=modal], [class*=dialog], [class*=popup], [role=dialog], [class*=overlay], [class*=description], details[open], *")].filter((el) => {
              const t = (el.textContent || "").trim();
              return t.length > 40 && t.length < 2000 && visible(el) &&
                /room|house|building|floor|clockwise|left|right|garage|kitchen|bedroom|bathroom|living|garden|patio|laundry|closet|office|sofa|chair|table|lamp|sink|toilet|refrigerator|rug|carpet|hallway|puerta|cocina|dormitorio|baño|salón|comedor/i.test(t);
            });
            if (!candidates.length) return "";
            // Pick the shortest matching element (most specific, not a huge container)
            candidates.sort((a, b) => a.textContent.length - b.textContent.length);
            return candidates[0].textContent.trim().slice(0, 1500);
          };
          imageDesc = findDesc();
          // If nothing found, wait a bit more and try again
          if (!imageDesc) { await wait(600); imageDesc = findDesc(); }
          // Try to close the popup
          const close = document.querySelector("[class*=close], [aria-label*=close], button.close, .modal button, [class*=dismiss], [aria-label=Close]");
          if (close) { await wait(100); close.click(); }
        }
      }

      // Also check for "Descriptive Transcript" text (for video-based exercises)
      if (!imageDesc) {
        const transcriptEls = [...document.querySelectorAll("*")].filter((el) => {
          const t = (el.textContent || "").trim();
          return t.length > 50 && t.length < 2000 && /descriptive transcript|text description|video titled/i.test(t) && visible(el);
        });
        if (transcriptEls.length) {
          transcriptEls.sort((a, b) => a.textContent.length - b.textContent.length);
          imageDesc = transcriptEls[0].textContent.trim().slice(0, 1500);
        }
      }

      return { count: zones.length, used, drag: true, wordBank, zoneInfo, imageDesc, imageLabels };
    }

    if (action === "count" || action === "preview") {
      const draw = action === "preview";
      if (draw) clearBadges();
      if (grouped) {
        let n = 0; const seen = new Set();
        answers.forEach((l) => {
          const m = l.trim().match(HEAD_RE);
          if (!m || seen.has(norm(m[1]))) return;
          seen.add(norm(m[1]));
          const z = findZoneByName(m[1]);
          if (z) { if (draw) badge(z, m[1].trim(), "#e11d48"); n++; }
        });
        if (draw) setTimeout(clearBadges, 6000);
        return { count: n, used: "box headings", drag: true, dragNoZones: !n };
      }
      if (draw) { zones.forEach((z, i) => badge(z, i + 1, "#e11d48")); setTimeout(clearBadges, 6000); }
      return { count: zones.length, used, drag: true };
    }

    // Find a draggable label by its text OR image alt text.
    const DRAG_RE = /drag|label|chip|tile|token|draggable|choice|option|item|cdkdrag|sortable/i;
    const inZone = (el) => zones.some((z) => z.contains(el));
    // Get text representation of an element including its own alt and child img alts
    const labelText = (el) => {
      const own = el.getAttribute("alt") || el.getAttribute("aria-label") || "";
      const childAlts = [...el.querySelectorAll("img[alt]")].map((i) => i.alt).join(" ");
      return norm(el.textContent + " " + own + " " + childAlts);
    };

    // Climb an element up to its draggable ancestor
    const toDraggable = (el) => {
      let p = el;
      for (let i = 0; i < 6 && p && p !== document.body; i++, p = p.parentElement) {
        if (p.getAttribute("draggable") === "true" || p.hasAttribute("aria-grabbed") || p.tabIndex >= 0 ||
            DRAG_RE.test(attrText(p))) return p;
      }
      return el;
    };

    // Find a label by CSS selector (for image labels we identified during inventory)
    const findLabelBySelector = (selector) => {
      if (!selector) return null;
      try {
        const el = document.querySelector(selector);
        return el && visible(el) && !inZone(el) ? toDraggable(el) : null;
      } catch { return null; }
    };

    // Find a label by its image alt text — more aggressive matching for picture labels
    const findLabelByImageAlt = (text) => {
      const want = norm(text);
      if (!want) return null;
      const imgs = [...document.querySelectorAll("img[alt]")].filter((el) => visible(el) && !inZone(el));
      // Try exact alt match first
      for (const img of imgs) {
        const alt = norm(img.alt);
        if (alt === want) return toDraggable(img);
      }
      // Partial match — alt contains the wanted text or vice versa
      let best = null, bestLen = 0;
      for (const img of imgs) {
        const alt = norm(img.alt);
        if (alt.includes(want) && want.length > bestLen) { best = img; bestLen = want.length; }
        else if (want.includes(alt) && alt.length > bestLen) { best = img; bestLen = alt.length; }
      }
      return best ? toDraggable(best) : null;
    };

    const findLabel = (text) => {
      const want = norm(text);
      if (!want) return null;

      // Check if text looks like an image label reference: "Image 1", "Img1", "#1", "Label 1"
      const imgRef = text.match(/^(?:image|img|label|pic|#)\s*(\d+)$/i);
      if (imgRef) {
        // Find the nth draggable image on the page (0-indexed from the reference)
        const idx = parseInt(imgRef[1], 10) - 1;
        const dragImgs = [...document.querySelectorAll("[draggable=true] img, [class*=drag] img, [class*=label] img")].filter((el) => {
          const r = rectOf(el);
          return r.width > 30 && r.height > 30 && visible(el) && !inZone(el);
        });
        // Deduplicate by draggable parent
        const seen = new Set();
        const unique = dragImgs.filter((img) => {
          const p = toDraggable(img);
          if (seen.has(p)) return false;
          seen.add(p); return true;
        });
        if (idx >= 0 && idx < unique.length) return toDraggable(unique[idx]);
      }

      // Try image alt text match first (for picture labels)
      const byAlt = findLabelByImageAlt(text);
      if (byAlt) return byAlt;

      // Include IMG elements (for picture-based drag labels) — match by alt text
      const all = [...document.querySelectorAll("body *")].filter((el) =>
        visible(el) && !inZone(el) && !el.classList.contains("__lbl_badge") && !["SCRIPT", "STYLE", "svg"].includes(el.tagName));
      const score = (el) => {
        const t = labelText(el);
        if (!t || t.length > want.length + 40) return 0;
        if (t === want) return 3;
        if (t.startsWith(want)) return 2;
        if (t.includes(want)) return 1;
        return 0;
      };
      let best = null, bestScore = 0;
      for (const el of all) {
        const s = score(el);
        if (!s) continue;
        // prefer the deepest element with the best score
        if (s > bestScore || (s === bestScore && best && best.contains(el))) { best = el; bestScore = s; }
      }
      if (!best) return null;
      return toDraggable(best);
    };

    // --- drag strategies ---
    const center = (el) => { const r = rectOf(el); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
    const mouseOpts = (x, y, buttons = 1) => ({ bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons,
      pointerId: 1, pointerType: "mouse", isPrimary: true });
    const fireMouse = (el, type, x, y, buttons) => {
      const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, mouseOpts(x, y, buttons)));
    };
    const fireTouch = (el, type, x, y) => {
      try {
        const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x + scrollX, pageY: y + scrollY });
        const live = type === "touchend" ? [] : [t];
        el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, composed: true,
          touches: live, targetTouches: live, changedTouches: [t] }));
      } catch { /* Touch events aren't available on this page */ }
    };

    const strategies = {
      async pointer(src, dst) {
        const s = center(src), d = center(dst);
        fireMouse(src, "pointerover", s.x, s.y, 0); fireMouse(src, "mouseover", s.x, s.y, 0);
        fireMouse(src, "pointerdown", s.x, s.y); fireMouse(src, "mousedown", s.x, s.y);
        fireTouch(src, "touchstart", s.x, s.y);
        await wait(60);
        const steps = 15;
        for (let i = 1; i <= steps; i++) {
          const x = s.x + ((d.x - s.x) * i) / steps, y = s.y + ((d.y - s.y) * i) / steps;
          const t = document.elementFromPoint(x, y) || dst;
          fireMouse(t, "pointermove", x, y); fireMouse(t, "mousemove", x, y);
          fireMouse(document, "pointermove", x, y); fireMouse(document, "mousemove", x, y);
          fireTouch(src, "touchmove", x, y);
          await wait(20);
        }
        fireMouse(dst, "pointerover", d.x, d.y); fireMouse(dst, "mouseover", d.x, d.y);
        fireMouse(dst, "pointerenter", d.x, d.y); fireMouse(dst, "mouseenter", d.x, d.y);
        await wait(40);
        const t = document.elementFromPoint(d.x, d.y) || dst;
        fireMouse(t, "pointerup", d.x, d.y, 0); fireMouse(t, "mouseup", d.x, d.y, 0);
        fireMouse(document, "pointerup", d.x, d.y, 0); fireMouse(document, "mouseup", d.x, d.y, 0);
        fireTouch(src, "touchend", d.x, d.y);
      },
      async html5(src, dst) {
        const dt = new DataTransfer();
        const s = center(src), d = center(dst);
        const ev = (type, x, y) => new DragEvent(type, { ...mouseOpts(x, y), dataTransfer: dt });
        src.dispatchEvent(ev("dragstart", s.x, s.y));
        await wait(30);
        dst.dispatchEvent(ev("dragenter", d.x, d.y));
        dst.dispatchEvent(ev("dragover", d.x, d.y));
        await wait(30);
        dst.dispatchEvent(ev("drop", d.x, d.y));
        src.dispatchEvent(ev("dragend", d.x, d.y));
      },
      async click(src, dst) {
        src.click(); await wait(150); dst.click();
      },
      async keyboard(src, dst) {
        const key = (el, k) => {
          const space = k === " ";
          ["keydown", "keypress", "keyup"].forEach((t) => el.dispatchEvent(new KeyboardEvent(t, {
            key: k, code: space ? "Space" : k, keyCode: space ? 32 : 13, which: space ? 32 : 13, bubbles: true, cancelable: true })));
        };
        src.focus(); key(src, " "); await wait(120);
        dst.focus(); key(dst, "Enter"); await wait(60); key(dst, " ");
      }
    };

    const placed = (src, dst, text) => {
      // Check if the source moved into the destination OR got removed from its original spot
      if (!document.contains(src) || dst.contains(src)) return true;
      // Check for text labels that now appear in the destination
      const want = norm(text).slice(0, 18);
      if (want && norm(dst.textContent).includes(want)) return true;
      // For image labels: check if any img was added to the destination
      const dstImgs = dst.querySelectorAll("img");
      const srcImg = src.tagName === "IMG" ? src : src.querySelector("img");
      if (srcImg && dstImgs.length) {
        for (const img of dstImgs) { if (img.src === srcImg.src) return true; }
      }
      return false;
    };

    const tasks = [];
    if (grouped) {
      let current = null;
      answers.forEach((l, i) => {
        const t = l.trim(); if (!t) return;
        const m = t.match(HEAD_RE);
        if (m) {
          current = m[1].trim();
          if (m[2]) {
            // Split comma-separated items so each gets its own drag task
            const items = m[2].includes(",") ? m[2].split(/,\s*/).filter(Boolean) : [m[2]];
            items.forEach((item) => tasks.push({ line: i + 1, zoneName: current, label: item.trim() }));
          }
        }
        else if (current) tasks.push({ line: i + 1, zoneName: current, label: t });
      });
      used = "box headings";
    } else zones.forEach((z, i) => tasks.push({ line: i + 1, zone: z, label: answers[i] }));

    let working = window.__lblDragStrategy || null;
    let filled = 0; const misses = [];
    for (const task of tasks) {
      const text = (task.label || "").trim();
      if (!text) continue;
      const dst = task.zone || findZoneByName(task.zoneName);
      if (!dst) { misses.push(`${task.line} (box "${task.zoneName}" not found)`); continue; }

      // Re-find the label each time (DOM changes after each drag — elements move, re-order, etc.)
      let src = findLabel(text);
      if (!src) {
        // Label might be scrolled out — scroll the labels container and retry
        const labelsContainer = document.querySelector("[class*=label], [class*=Label], [aria-label*=label]");
        if (labelsContainer) {
          labelsContainer.scrollTop = labelsContainer.scrollHeight; // scroll to bottom
          await wait(100);
          src = findLabel(text);
          if (!src) {
            labelsContainer.scrollTop = 0; // try top too
            await wait(100);
            src = findLabel(text);
          }
        }
      }
      if (!src) { misses.push(`${task.line} (label "${text}" not found)`); continue; }

      // Scroll BOTH source and destination into view before dragging
      src.scrollIntoView({ block: "center", behavior: "instant" });
      await wait(150);
      // Re-read position after scroll (coordinates change when elements scroll)
      dst.scrollIntoView({ block: "nearest", behavior: "instant" });
      await wait(100);
      // Scroll source again so both are visible at the same time if possible
      src.scrollIntoView({ block: "nearest", behavior: "instant" });
      await wait(100);

      const tries = working ? [working] : ["pointer", "html5", "click", "keyboard"];
      let ok = false;
      for (const name of tries) {
        await strategies[name](src, dst);
        await wait(400); // extra time for the page to process the drop and update DOM
        if (placed(src, dst, text)) { ok = true; working = name; break; }
      }
      if (ok) filled++; else misses.push(String(task.line));

      // Small delay between drags to let the page settle (new slots may appear, layout may shift)
      if (ok) await wait(200);
    }
    window.__lblDragStrategy = working;
    return { count: tasks.length, filled, misses, used, drag: true, strategy: working };
  }

  // ------------------------- FIELDS -------------------------
  const TEXT_TYPES = ["text", "search", "email", "number", "tel", "url", ""];
  // Custom-styled radio buttons often hide the real input; count them if their label shows.
  const radioShown = (el) => visible(el) || [...(el.labels || [])].some(visible) || (!!el.closest("label") && visible(el.closest("label")));
  const fields = [];
  const seenRadio = new Set();
  document.querySelectorAll("input, textarea, select").forEach((el) => {
    if (el.disabled) return;
    if (el.tagName === "SELECT") { if (visible(el)) fields.push({ kind: "select", el }); return; }
    if (el.tagName === "TEXTAREA") { if (visible(el) && !el.readOnly) fields.push({ kind: "text", el }); return; }
    const t = (el.getAttribute("type") || "").toLowerCase();
    if (TEXT_TYPES.includes(t)) { if (visible(el) && !el.readOnly) fields.push({ kind: "text", el }); return; }
    if (t !== "radio" || !radioShown(el)) return;
    const key = el.name || el;
    if (seenRadio.has(key)) return;
    seenRadio.add(key);
    const group = el.name
      ? [...document.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`)].filter((r) => !r.disabled && radioShown(r))
      : [el];
    fields.push({ kind: "radio", el, group });
  });
  // Google Forms and similar apps draw their choices as role="radio" elements, not real inputs.
  document.querySelectorAll("[role=radiogroup]").forEach((g, gi) => {
    const group = [...g.querySelectorAll("[role=radio]")].filter((r) => visible(r) && r.getAttribute("aria-disabled") !== "true");
    if (group.length && !group.some((r) => r.matches("input"))) fields.push({ kind: "radio", el: group[0], group, gi });
  });
  // keep everything in page order (ordering choices below rely on it)
  fields.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  if (!fields.length) return { count: 0 };
  const isChecked = (r) => r.checked === true || r.getAttribute("aria-checked") === "true";

  const labelOf = (r) => {
    const holder = (r.labels && r.labels[0]) || r.closest("label");
    const t = r.getAttribute("aria-label") || r.getAttribute("data-value") || (holder && holder.textContent) || (r.nextSibling && r.nextSibling.textContent) || "";
    return t.trim() || r.value || "";
  };
  const { els: sortedEls, used } = sortEls(fields.map((f) => f.el));
  const byEl = new Map(fields.map((f) => [f.el, f]));
  const sorted = sortedEls.map((el) => byEl.get(el));
  const outlineTarget = (f) => (f.kind === "radio" ? f.group[0] : f.el);

  // Numbered answers ("1. D", "2) H", "14 - J"): each goes to the question printed with that number,
  // so extra fields (name, email…) and missing lines can't shift anything.
  const NUM_LINE = /^\s*(\d{1,3})\s*[.):\-]\s*(.*)$/;
  const nonBlank = answers.filter((l) => l.trim());
  const numbered = nonBlank.length > 0 && nonBlank.filter((l) => NUM_LINE.test(l)).length >= nonBlank.length * 0.6;
  let want = sorted.map((_, i) => answers[i] || "");
  let qnums = sorted.map(() => null);
  const unmatched = [];
  if (numbered) {
    const queue = new Map();
    nonBlank.forEach((l) => { const m = l.match(NUM_LINE); if (!m) return; const k = +m[1]; if (!queue.has(k)) queue.set(k, []); queue.get(k).push(m[2].trim()); });
    qnums = sorted.map((f) => { const ln = listNumberFor(f.el); if (known(ln)) return ln; const L = labelNumberFor(f.el); return L ? L.num : null; });
    want = qnums.map((k) => (k !== null && queue.has(k) && queue.get(k).length ? queue.get(k).shift() : ""));
    for (const [k, rest] of queue) if (rest.length) unmatched.push(k);
  }
  // Answers that are all single letters (A, B, F, J…) are multiple-choice picks: they go only to
  // radio buttons and dropdowns, never into text boxes like Name or Email.
  const letterMode = !numbered && nonBlank.length > 0 && nonBlank.every((l) => /^\(?[A-Za-z]\)?$/.test(l.trim()));
  const choiceNo = sorted.map(() => null);
  if (letterMode) {
    // a pasted list often loses its leading blank lines, so start from the first real answer
    let k = 0;
    while (k < answers.length && !answers[k].trim()) k++;
    const picks = answers.slice(k);
    let n = 0;
    want = sorted.map((f, i) => { if (f.kind === "text") return ""; choiceNo[i] = ++n; return picks[n - 1] || ""; });
  }

  if (action === "count") return { count: sorted.length, used };

  if (action === "inventory") {
    // One pass over the page's text, shared by every field below.
    const textOk = (n) => n.textContent.trim() && !n.parentElement.closest("select, option, script, style, button");
    const nodes = [];
    { const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) if (textOk(n)) nodes.push(n); }
    // index of the first text node that comes after (or inside) el
    const firstAfter = (el) => {
      let lo = 0, hi = nodes.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (el.compareDocumentPosition(nodes[mid]) & Node.DOCUMENT_POSITION_FOLLOWING) hi = mid; else lo = mid + 1; }
      return lo;
    };
    const clean = (s) => s.replace(/\s+/g, " ").trim();
    // (a)/(b)/(c)… part in effect after each text node; a new numbered question resets it
    const PART = /^\s*(\(\s*([a-z]|[ivx]{1,4})\s*\)|([a-z]|[ivx]{1,4})\)|Part\s+[A-Z0-9]+\b)/i;
    const QNUM = /^\s*\d{1,3}\s*[.)]\s*$/;
    const blockText = (n) => { const b = n.parentElement.closest("p, li, td, div, label, span") || n.parentElement; return clean(b.textContent || "").slice(0, 240); };
    const partAfter = [];
    { let part = ""; for (const n of nodes) { const t = n.textContent.trim(); if (QNUM.test(t)) part = ""; else if (PART.test(t)) part = blockText(n); partAfter.push(part); } }
    const partOf = (el) => { const i = firstAfter(el); return i > 0 ? partAfter[i - 1] : ""; };
    const around = (el) => {
      const idx = firstAfter(el);
      let before = "", after = "";
      for (let k = idx - 1; k >= 0 && before.length < 50; k--) before = clean(nodes[k].textContent) + " " + before;
      for (let k = idx; k < nodes.length && after.length < 25; k++) after += " " + clean(nodes[k].textContent);
      return { before: before.trim().slice(-60), after: after.trim().slice(0, 30) };
    };
    const ownText = (root) => {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let out = "", n;
      while ((n = w.nextNode())) if (!n.parentElement.closest("select, option, script, style")) out += " " + n.textContent;
      return clean(out);
    };
    const ctx = (el) => {
      let a = el.parentElement, t = "";
      for (let k = 0; k < 6 && a && a !== document.body; k++, a = a.parentElement) {
        t = ownText(a);
        if (t.length >= 15) break;
      }
      return t.slice(0, 220);
    };
    const PLACEHOLDER = /^(escoge|select|choose|choisir|wähle|seleccion|scegli|--)/i;
    const items = sorted.map((f, i) => {
      const at = f.kind === "radio" ? f.group[0].closest("div, td, li, fieldset") || f.el : f.el;
      const d = { line: i + 1, type: f.kind, label: (labelNumberFor(f.el) || { num: null }).num, context: ctx(at) };
      const p = partOf(at); if (p) d.part = p;
      if (f.kind !== "radio") Object.assign(d, around(f.el));
      if (f.kind === "select") d.options = [...f.el.options].filter((o, k) => !(k === 0 && (o.value === "" || PLACEHOLDER.test(o.text.trim())))).map((o) => o.text.trim()).filter(Boolean);
      if (f.kind === "radio") d.options = f.group.map((r, k) => `${LETTERS[k]}) ${labelOf(r)}`);
      return d;
    });
    return { count: sorted.length, used, items };
  }

  if (action === "preview") {
    clearBadges();
    sorted.forEach((f, i) => badge(outlineTarget(f), numbered ? (qnums[i] !== null ? `#${qnums[i]}: ${want[i] || "—"}` : "skip")
      : letterMode ? (choiceNo[i] ? `${choiceNo[i]}: ${want[i] || "—"}` : "skip") : i + 1, "#e11d48"));
    setTimeout(clearBadges, 8000);
    return { count: sorted.length, used: numbered ? "question numbers" : letterMode ? "choices only (text boxes skipped)" : used, numbered: numbered || letterMode, unmatched };
  }

  if (action !== "fill") return { count: sorted.length, used };

  const fire = (el) => ["input", "change", "blur"].forEach((t) => el.dispatchEvent(new Event(t, { bubbles: true })));
  const setText = (el, v) => {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
    fire(el);
  };
  const pick = (items, getText, want) => {
    const w = norm(want);
    if (!w) return undefined;
    return items.find((x) => norm(getText(x)) === w) ||
           items.find((x) => norm(getText(x)).startsWith(w)) ||
           items.find((x) => norm(getText(x)).includes(w));
  };
  const stripLetter = (v) => String(v).replace(/^[A-Z]\)\s*/, "");
  const findRadio = (f, v) => {
    const k = letterIndex(v);
    return (k >= 0 && f.group[k]) || pick(f.group, labelOf, stripLetter(v));
  };

  const where = (i) => (numbered ? `Q${qnums[i]}` : letterMode ? `choice ${choiceNo[i]}` : i + 1);
  // Apps like Google Forms may redraw a question after it's clicked, leaving our element stale:
  // look the same choice up again on the live page by its group and position.
  const liveRadio = (f, r) => {
    if (!r || document.contains(r) || f.gi === undefined) return r;
    const g = document.querySelectorAll("[role=radiogroup]")[f.gi];
    const opts = g ? [...g.querySelectorAll("[role=radio]")] : [];
    return opts[f.group.indexOf(r)] || r;
  };
  const clickChoice = (r) => { r.scrollIntoView({ block: "nearest" }); r.click(); };
  const radioOk = (f, v) => { const r = liveRadio(f, findRadio(f, v)); return !!r && isChecked(r); };

  let filled = 0; const misses = [];
  for (const [i, f] of sorted.entries()) {
    const v = (want[i] || "").trim();
    if (!v) continue;
    if (f.kind === "text") { setText(f.el, v); filled++; }
    else if (f.kind === "select") {
      const o = pick([...f.el.options], (o) => o.text, v) || [...f.el.options].find((o) => norm(o.value) === norm(v));
      if (o) { f.el.value = o.value; fire(f.el); filled++; } else misses.push(where(i));
    } else {
      const r = findRadio(f, v);
      if (r) { clickChoice(r); filled++; if (f.gi !== undefined) await wait(80); } else misses.push(where(i));   // give form apps time to save each click
    }
  }

  // Choices that didn't take: click them again (up to twice) before reporting.
  for (let attempt = 0; attempt < 2; attempt++) {
    await wait(500);
    const retry = sorted.filter((f, i) => f.kind === "radio" && (want[i] || "").trim() && !misses.includes(where(i)) && !radioOk(f, want[i].trim()));
    if (!retry.length) break;
    for (const f of retry) { const i = sorted.indexOf(f); const r = liveRadio(f, findRadio(f, want[i].trim())); if (r) { clickChoice(r); await wait(150); } }
  }

  // Read everything back and flag boxes that didn't take the answer.
  await wait(400);
  const bad = [], empty = [];
  sorted.forEach((f, i) => {
    const v = (want[i] || "").trim();
    if (!v) {
      if (numbered || (letterMode && f.kind === "text")) return;   // those weren't meant to be filled
      const blank = f.kind === "text" ? !f.el.value.trim() : f.kind === "select" ? f.el.selectedIndex <= 0 : !f.group.some((r) => isChecked(liveRadio(f, r)));
      if (blank) empty.push(where(i));
      return;
    }
    if (misses.includes(where(i))) return;   // already reported as "no match"
    let ok;
    if (f.kind === "text") ok = norm(f.el.value) === norm(v);
    else if (f.kind === "select") { const o = f.el.options[f.el.selectedIndex]; ok = !!o && (norm(o.text).includes(norm(v)) || norm(o.value) === norm(v)); }
    else ok = radioOk(f, v);
    const target = f.kind === "radio" ? liveRadio(f, f.group[0]) : f.el;
    target.style.outline = ok ? "" : "3px solid orange";
    if (!ok) bad.push(where(i));
  });
  return { count: sorted.length, filled, misses, used: numbered ? "question numbers" : letterMode ? "choices only (text boxes skipped)" : used, bad, empty, numbered, unmatched };
}

