import { sleep, log } from "./core.js";

// ---------------- extract full-res content images ----------------
// Grabs the main content image(s) on the page at full resolution (not affected by browser zoom)
export async function extractContentImages(tab) {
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
export async function captureShots(tab, full) {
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
