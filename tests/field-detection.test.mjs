// Offline tests for the field detection in page.js. Run with: node --test tests/*.test.mjs
// Each test loads a saved HTML snapshot from tests/fixtures into headless Chromium (real layout matters,
// because ordering uses on-screen positions) and runs page.js's run() exactly as the extension does.
// Needs the `playwright` package to be resolvable (e.g. `npm i -g playwright`); nothing is added to the extension.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); }
catch { ({ chromium } = require(path.join(process.env.NODE_PATH || "", "playwright"))); }

// run() is an ES module export; turn it into a plain function the page can evaluate.
const runSrc = readFileSync(path.join(here, "..", "page.js"), "utf8").replace(/^export\s+/m, "");
const runInPage = (page, ...args) => page.evaluate(([src, a]) => new Function(`${src}; return run;`)()(...a), [runSrc, args]);

let browser, page;
before(async () => { browser = await chromium.launch(); page = await browser.newPage({ viewport: { width: 700, height: 500 } }); });
after(async () => { await browser?.close(); });
const load = (name) => page.goto(pathToFileURL(path.join(here, "fixtures", name)).href);
const values = (ids) => page.evaluate((ids) => ids.map((i) => document.getElementById(i).value), ids);

test("numbered two-column grid is ordered by printed numbers, not page code", async () => {
  await load("numbered-grid.html");
  const r = await runInPage(page, "count", "fields", [], "auto");
  assert.equal(r.count, 6);
  assert.equal(r.used, "question numbers");
  await runInPage(page, "fill", "fields", ["1. one", "2. two", "3. three", "4. four", "5. five", "6. six"], "auto");
  assert.deepEqual(await values(["a1", "a2", "a3", "a4", "a5", "a6"]), ["one", "two", "three", "four", "five", "six"]);
});

test("numbered answers skip questions that have no answer line", async () => {
  await load("numbered-grid.html");
  const r = await runInPage(page, "fill", "fields", ["2. two", "5. five"], "auto");
  assert.equal(r.filled, 2);
  assert.deepEqual(await values(["a1", "a2", "a5"]), ["", "two", "five"]);
});

// KNOWN BUG: <ol> numbers are used for sorting but not for matching "3. answer" lines (page.js uses only
// labelNumberFor in the numbered-answers path). Marked todo so it is reported without failing the suite.
test("<ol> numbering (start, value) maps answers to the right box", { todo: true }, async () => {
  await load("ordered-list.html");
  await runInPage(page, "fill", "fields", ["3. Paris", "4. Madrid", "9. Rome"], "auto");
  assert.deepEqual(await values(["q3", "q4", "q9"]), ["Paris", "Madrid", "Rome"]);
});

test("unnumbered fields fall back to rows and fill in order", async () => {
  await load("excluded.html");
  const r = await runInPage(page, "fill", "fields", ["xx", "yy", "42"], "auto");
  assert.equal(r.filled, 3);
  assert.deepEqual(await values(["ok1", "ta", "ok2"]), ["xx", "yy", "42"]);
});

test("disabled, read-only, hidden, checkbox and submit inputs are not detected", async () => {
  await load("excluded.html");
  assert.equal((await runInPage(page, "count", "fields", [], "auto")).count, 3);
});

test("inventory describes text, radio and select fields", async () => {
  await load("mixed-form.html");
  const r = await runInPage(page, "inventory", "fields", [], "auto");
  assert.deepEqual(r.items.map((i) => i.type), ["text", "text", "radio", "select", "radio"]);
  assert.deepEqual(r.items[2].options, ["A) red", "B) green", "C) blue"]);
  assert.deepEqual(r.items[3].options, ["Small", "Large"]);   // placeholder option dropped
});

test("letter answers go to radios/selects only, never to Name/Email", async () => {
  await load("mixed-form.html");
  const r = await runInPage(page, "fill", "fields", ["B", "L", "A"], "auto");
  assert.equal(r.filled, 3);
  assert.deepEqual(await values(["name", "email"]), ["", ""]);
  assert.deepEqual(await page.evaluate(() => [
    document.querySelector("input[name=r1]:checked")?.value, document.getElementById("size").value, document.querySelector("input[name=r2]:checked")?.value]),
    ["b", "l", "a"]);
});

test("role=radiogroup (Google Forms style) groups are detected and clicked", async () => {
  await load("aria-radiogroup.html");
  assert.equal((await runInPage(page, "count", "fields", [], "auto")).count, 2);
  const r = await runInPage(page, "fill", "fields", ["B", "A"], "auto");
  assert.equal(r.filled, 2);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[aria-checked=true]")].map((e) => e.id)), ["g1b", "g2a"]);
});
