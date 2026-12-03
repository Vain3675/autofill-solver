// Audio capture + in-browser Whisper transcription for "Solve with AI".

// ---------- page-side helpers (run via chrome.scripting) ----------
function tagPlayButtons() {
  const numberFor = (el) => {
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let last = null, n;
    while ((n = tw.nextNode())) {
      if (el.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING) break;
      const m = n.textContent.trim().match(/^(\d{1,3})[.)]$/);
      if (m) last = +m[1];
    }
    return last;
  };
  document.querySelectorAll("[data-lbl-play]").forEach((e) => e.removeAttribute("data-lbl-play"));
  const cand = [...document.querySelectorAll("button,a,[role=button],input[type=button],div,span")].filter((e) => {
    const t = (e.value || e.textContent || "").trim();
    const r = e.getBoundingClientRect();
    return /^(re)?play\b|^reproducir|^écouter|^ecouter|^abspielen|^riproduci|^ouvir|^listen\b|^▶/i.test(t) && t.length < 20 && r.width > 0;
  });
  const inner = cand.filter((e) => !cand.some((o) => o !== e && e.contains(o)));
  const btns = [];
  inner.forEach((e) => { const b = e.closest("button,a,[role=button]") || e; if (!btns.includes(b)) btns.push(b); });
  let nums = btns.map(numberFor);
  if (!(nums.every((x) => x) && new Set(nums).size === nums.length)) nums = btns.map((_, i) => i + 1);
  btns.forEach((b, i) => b.setAttribute("data-lbl-play", nums[i]));
  return nums.sort((a, b) => a - b);
}
function clickPlayButton(n) {
  document.querySelectorAll("audio,video").forEach((m) => { try { m.pause(); } catch (e) {} });
  const b = document.querySelector(`[data-lbl-play="${n}"]`);
  if (!b) return false;
  b.scrollIntoView({ block: "center" });
  b.click();
  return true;
}
function stopAllMedia() {
  document.querySelectorAll("audio,video").forEach((m) => { try { m.pause(); } catch (e) {} });
  return true;
}

// ---------- panel-side ----------
async function getTabStream(tabId) {
  try {
    const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    return await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: id } }, video: false });
  } catch (e1) {
    try {
      return await new Promise((resolve, reject) =>
        chrome.tabCapture.capture({ audio: true, video: false }, (s) =>
          s ? resolve(s) : reject(new Error((chrome.runtime.lastError && chrome.runtime.lastError.message) || "capture failed"))));
    } catch (e2) {
      throw new Error("Couldn't record tab audio (" + e1.message + "). Click the extension icon on this tab, then try again.");
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tags the play buttons in every frame and returns the frame that has the most of them.
export async function findPlayButtons(tabId) {
  const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: tagPlayButtons });
  const best = res.filter((r) => Array.isArray(r.result) && r.result.length).sort((a, b) => b.result.length - a.result.length)[0];
  return best ? { frameId: best.frameId, nums: best.result } : { frameId: null, nums: [] };
}

// Plays each clip in the tab and records what actually comes out of the speakers,
// so every recording is guaranteed to belong to the button that was clicked.
export async function captureClips(tabId, frameId, nums, status) {
  const stream = await getTabStream(tabId);
  const ac = new AudioContext();
  const src = ac.createMediaStreamSource(stream);
  src.connect(ac.destination); // keep the audio audible while recording
  const analyser = ac.createAnalyser();
  analyser.fftSize = 2048;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const level = () => { analyser.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; return Math.sqrt(s / buf.length); };

  const clips = [];
  try {
    for (const [i, n] of nums.entries()) {
      status(`Recording clip ${i + 1} of ${nums.length}… (keep the panel open)`);
      const rec = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
      const chunks = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const stopped = new Promise((r) => (rec.onstop = r));
      rec.start();
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: clickPlayButton, args: [n] });
      const t0 = Date.now();
      let heard = false, lastLoud = 0;
      while (true) {
        await sleep(100);
        const now = Date.now();
        if (level() > 0.01) { heard = true; lastLoud = now; }
        if (heard && now - lastLoud > 2500) break;           // clip finished
        if (!heard && now - t0 > 8000) break;                // nothing played
        if (now - t0 > 180000) break;                        // safety cap
      }
      rec.stop();
      await stopped;
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: stopAllMedia });
      clips.push({ num: n, blob: heard ? new Blob(chunks, { type: "audio/webm" }) : null });
      await sleep(300);
    }
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    ac.close().catch(() => {});
  }
  return clips;
}

async function toPCM16k(blob) {
  const ctx = new AudioContext();
  let decoded;
  try { decoded = await ctx.decodeAudioData(await blob.arrayBuffer()); }
  finally { ctx.close().catch(() => {}); }
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const s = off.createBufferSource();
  s.buffer = decoded;
  s.connect(off.destination);
  s.start();
  return (await off.startRendering()).getChannelData(0);
}

let asrPromise = null;
async function getASR(status) {
  if (!asrPromise) {
    asrPromise = (async () => {
      const { pipeline, env } = await import("./lib/transformers.min.js");
      env.allowLocalModels = false;
      env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("lib/");
      env.backends.onnx.wasm.numThreads = 1;
      return pipeline("automatic-speech-recognition", "Xenova/whisper-base", {
        progress_callback: (p) => {
          if (p.status === "progress" && p.file && p.file.endsWith(".onnx"))
            status(`Downloading speech model (first time only)… ${Math.round(p.progress)}%`);
        }
      });
    })();
    asrPromise.catch(() => (asrPromise = null));
  }
  return asrPromise;
}

export async function transcribeClips(clips, status, language = "") {
  status("Loading speech model…");
  const asr = await getASR(status);
  const out = [];
  for (const c of clips) {
    if (!c.blob) { out.push({ num: c.num, text: "(no audio played)" }); continue; }
    status(`Transcribing clip ${c.num}…`);
    try {
      const pcm = await toPCM16k(c.blob);
      const opts = { task: "transcribe", chunk_length_s: 30, stride_length_s: 5 };
      if (language) opts.language = language;
      const r = await asr(pcm, opts);
      out.push({ num: c.num, text: (r.text || "").trim() });
    } catch (e) {
      out.push({ num: c.num, text: "(transcription failed: " + e.message + ")" });
    }
  }
  return out;
}
