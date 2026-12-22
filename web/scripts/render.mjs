// Opens the built page in the system's Chrome or Chromium and measures it.
// Testnet is answered from test/fixtures, so the result does not depend on the network or the time of day.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { answer, rpcUrl, states } from "../test/fixtures/states.mjs";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!existsSync(join(root, "index.html"))) throw new Error("web/dist is missing. Run npm --prefix web run build");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/plain" };
const files = createServer(async (request, response) => {
  const path = normalize(new URL(request.url, "http://x").pathname);
  try {
    const body = await readFile(join(root, path === "/" ? "index.html" : path));
    response.writeHead(200, { "content-type": types[extname(path) || ".html"] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(ready => files.listen(0, "127.0.0.1", ready));
const base = `http://127.0.0.1:${files.address().port}/`;

const paths = [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium"];
const executablePath = paths.find(path => path && existsSync(path));
const browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });

let failures = 0;
const errors = [], outside = [];
const check = (ok, name, info = "") => {
  if (!ok) failures++;
  console.log(ok ? "ok  " : "FAIL", name, info);
};

// The charts are drawn after the page is ready and again after each resize. Reading them earlier finds none or the old one.
const drawn = page => page.waitForFunction(() => [...document.querySelectorAll(".plot, .dplot")].every(e => {
  const svg = e.querySelector("svg");
  // The style sheet can stretch an old drawing to the new size. Its viewBox keeps the size it was drawn for.
  const { width, height } = svg?.viewBox.baseVal ?? {};
  return e.clientWidth < 200 || (width === e.clientWidth && height === e.clientHeight);
}), null, { timeout: 10_000 });

// `live` is one of the states, "down" or "silent". It can be changed while the page is open.
async function open({ query = "", live = "now", width = 1280, height = 720, motion = "reduce" }) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: motion });
  const name = `${live} ?${query}`;
  const control = { live };
  await page.clock.setFixedTime((states[live] ?? states.now).now * 1000);
  page.on("pageerror", e => errors.push(`${name}: ${e.message}`));
  page.on("console", m => {
    // A refused request is what the "down" state is for.
    if (m.type() === "error" && !/ERR_CONNECTION_REFUSED/.test(m.text())) errors.push(`${name}: ${m.text()}`);
  });
  await page.route(url => !url.href.startsWith(base), async route => {
    const request = route.request();
    if (!request.url().startsWith(rpcUrl)) {
      outside.push(request.url());
      return route.abort();
    }
    if (control.live === "silent") return;
    if (control.live === "down") return route.abort("connectionrefused");
    const { id, method, params } = request.postDataJSON();
    await route.fulfill({
      json: { jsonrpc: "2.0", id, result: answer(states[control.live], method, params) },
      headers: { "access-control-allow-origin": "*" },
    });
  });
  await page.goto(`${base}?${query}`);
  await page.waitForSelector("html[data-ready]", { timeout: 10_000 });
  if (live !== "silent") await page.waitForFunction(() => document.querySelector("#feed").textContent !== "Reading testnet", null, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  return Object.assign(page, { control });
}

// Every entry of the picker after the first, which the other views open.
const first = await open({});
const runs = (await first.locator(".runs option").evaluateAll(all => all.map(o => o.value))).slice(1);
await first.close();
const views = [
  ...["now", "live", "caution", "halt", "open", "silent", "down"].map(live => ({ live })),
  ...runs.map(run => ({ query: `run=${run}` })),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(step => ({ query: `step=${step}` })),
  { query: "asset=XLM" }, { query: "asset=CETES" },
];
const label = ({ live = "now", query = "" }) => `${live} ?${query}`;

async function layout() {
  const widths = [360, 390, 430, 600, 760, 761, 820, 861, 981, 1024, 1280, 1440, 1536, 1620, 1680, 1728, 1920], found = [];
  for (const view of views) {
    const page = await open({ ...view, width: 1440, height: 900 });
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(60);
      await drawn(page);
      const problems = await page.evaluate(() => {
        const room = document.documentElement.clientWidth, out = [];
        const name = e => `${e.tagName}.${e.className.baseVal ?? e.className}`;
        if (document.documentElement.scrollWidth > room) out.push(`document ${document.documentElement.scrollWidth}`);
        for (const e of document.body.querySelectorAll("*")) {
          if (e.closest(".vh, .skip, defs")) continue;
          const box = e.getBoundingClientRect();
          if (box.width && (box.right > room + 0.5 || box.left < -0.5)) out.push(`${name(e)} ends at ${Math.round(box.right)}`);
          if (!(e instanceof SVGElement) && e.clientWidth && getComputedStyle(e).display !== "inline" && e.scrollWidth > e.clientWidth + 1) {
            out.push(`${name(e)} clips ${e.scrollWidth} in ${e.clientWidth}`);
          }
        }
        const labels = [...document.querySelectorAll(".plot text")].map(e => [e.textContent, e.getBoundingClientRect(), e.classList.contains("lab")]);
        const plot = document.querySelector(".plot")?.getBoundingClientRect();
        labels.forEach(([a, x, bold], i) => {
          if (x.right > plot.right + 1) out.push(`"${a}" leaves the chart`);
          for (const [b, y, other] of labels.slice(i + 1)) {
            const apart = bold && other ? 3 : -1;
            if (x.left < y.right + apart && y.left < x.right + apart && x.top < y.bottom - 4 && y.top < x.bottom - 4) out.push(`"${a}" covers "${b}"`);
          }
        });
        return out.slice(0, 4);
      });
      if (problems.length) found.push(`${label(view)} at ${width}: ${problems.join("; ")}`);
    }
    await page.close();
  }
  check(!found.length, `no overflow, clipping or covered chart label in ${views.length * widths.length} renders`, found.slice(0, 25).map(f => "\n     " + f).join(""));
}

async function contrast() {
  const low = new Set();
  let lowest = 99, count = 0;
  for (const view of views) {
    for (const width of [1280, 390]) {
      const page = await open({ ...view, width });
      const nodes = await page.evaluate(() => {
        const numbers = color => color.match(/[\d.]+/g).map(Number);
        const light = color => {
          const [r, g, b] = color.slice(0, 3).map(v => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const out = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const e = walk.currentNode.parentElement, text = walk.currentNode.textContent.trim();
          if (!text || e.closest("script, style, .vh, .skip, select") || !e.getClientRects().length) continue;
          const style = getComputedStyle(e), svg = e instanceof SVGElement;
          let behind = [243, 240, 232];
          // The two words of the state strip lie on its own colour, not on the page's.
          if (svg && text === "HALT") behind = [255, 139, 112];
          else if (svg && text === "NORMAL") behind = [18, 56, 38];
          else for (let x = e; x; x = x.parentElement) {
            const color = numbers(getComputedStyle(x).backgroundColor);
            if (color.length === 3 || color[3] === 1) { behind = color; break; }
          }
          const [a, b] = [light(numbers(svg ? style.fill : style.color)), light(behind)].sort((x, y) => y - x);
          out.push([(a + 0.05) / (b + 0.05), text.slice(0, 40)]);
        }
        return out;
      });
      for (const [ratio, text] of nodes) {
        count++;
        lowest = Math.min(lowest, ratio);
        if (ratio < 4.5) low.add(`${ratio.toFixed(2)} ${text}`);
      }
      await page.close();
    }
  }
  check(count > 1000 && lowest >= 4.5, `text contrast, ${count} texts, lowest ${lowest.toFixed(2)}:1`, [...low].slice(0, 15).join(" | "));
}

const bottoms = page => page.evaluate(() => [...document.querySelectorAll(".outs > *")].map(e => Math.round(e.getBoundingClientRect().bottom)));

async function firstScreen() {
  const page = await open({});
  const text = await page.locator(".outs").innerText();
  check(/5 → 6/.test(text) && /5 → held/.test(text) && /10 → 15/.test(text), "the page opens on both outcomes and the reward");
  check(/reads the guard: no price/.test(text), "the guarded card shows no price during HALT");
  const marks = await page.locator(".plot .lab").allTextContents();
  check(["0.12 tUSDC trade", "commit", "reveal", "settles YES", "liquidated", "6 tUSDC paid out", "calls pay 1 tUSDC", "watcher credited"]
    .every(m => marks.includes(m)), "every mark of the chart has its label at 1280 wide", marks.join(", "));
  const cards = await bottoms(page);
  check(cards.length === 3 && Math.max(...cards) <= 720, "they end inside the first 720 px at 1280 wide", `${cards.join(" ")}, spare ${720 - Math.max(...cards)} px`);
  await page.close();
  const phone = await open({ width: 390, height: 844 });
  const bottom = await phone.locator(".outs .flow").nth(2).evaluate(e => Math.round(e.getBoundingClientRect().bottom));
  check(bottom <= 844, "the watcher's amount is on the first screen of a 390x844 phone", String(bottom));
  await phone.close();
}

async function fonts() {
  const page = await open({});
  const faces = await page.evaluate(async () => {
    const all = [...document.fonts];
    await Promise.allSettled(all.map(f => f.load()));
    return all.map(f => `${f.family} ${f.weight} ${f.status}`);
  });
  check(faces.length === 4 && faces.every(f => f.endsWith(" loaded")), "fonts loaded", faces.join(", "));
  const licences = await page.evaluate(async files => (await Promise.all(files.map(f => fetch(f)))).every(r => r.ok), ["fonts/Archivo-OFL.txt", "fonts/JetBrainsMono-OFL.txt"]);
  check(licences, "font licences ship with the page");
  const notices = await page.evaluate(async () => {
    const link = [...document.querySelectorAll("footer a")].find(a => /bundled packages/i.test(a.textContent));
    return link ? (await fetch(link.href)).text() : "";
  });
  check(["@stellar/stellar-sdk", "@noble/hashes", "bignumber.js", "Apache License", "Permission is hereby granted"].every(t => notices.includes(t)),
    "the footer links the notices of the bundled packages", `${notices.length} characters`);
  const links = await page.$$eval("a.tx, a.proof", all => all.map(a => a.href));
  check(links.length > 30 && links.every(l => /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}$/.test(l)), `${links.length} transaction links are well formed`);
  await page.close();
}

async function replay() {
  const address = await open({});
  const picker = await address.locator(".runs [data-run]").evaluateAll(all => all.map(b => [b.dataset.run, b.textContent]));
  await address.close();
  const opened = [];
  for (const [id, name] of picker) {
    const page = await open({ query: `run=${id}` });
    if (await page.locator('.runs [aria-pressed="true"]').innerText() === name) opened.push(await page.locator("#replay").innerText());
    await page.close();
  }
  check(opened.length === picker.length && new Set(opened).size === picker.length, "?run= opens each entry of the picker", picker.map(p => p[0]).join(", "));
  const odd = await open({ query: "step=1.5" });
  check(await odd.locator(".ctl span").innerText() === "Step 1 of 12", "?step=1.5 opens a whole step");
  await odd.close();
  const page = await open({ query: "step=1" });
  const early = await page.locator("#replay").innerText(), plot = await page.locator(".plot").innerHTML();
  check(!/held|collects|Accepted: |halts/.test(early) && !plot.includes("Guard halts"), "step 1 does not tell the ending");
  await page.locator(".next").focus();
  const heights = new Set();
  for (let i = 0; i < 12; i++) {
    heights.add(await page.locator("#replay").evaluate(e => [e, ...e.querySelectorAll(".chartbox, .outs, .steps")].map(x => x.offsetHeight).join("/")));
    if (i < 11) await page.keyboard.press("Enter");
  }
  check(await page.locator(".ctl span").innerText() === "Step 12 of 12" && await page.evaluate(() => document.activeElement.className) === "next", "Next by keyboard keeps the focus through 12 steps");
  check(heights.size === 1, "the replay keeps its height between steps", [...heights].join(" "));
  await page.close();
  const started = Date.now(), playing = await open({ query: "play=1", motion: "no-preference" });
  await playing.waitForFunction(() => document.querySelector(".ctl span").textContent === "Step 12 of 12", null, { timeout: 45_000 });
  const secs = (Date.now() - started) / 1000;
  check(secs > 20 && secs < 35, "?play=1 reaches the ending", `${secs.toFixed(1)} s`);
  await playing.close();
}

const active = page => page.evaluate(() => [document.activeElement.tagName, document.activeElement.dataset.asset, !!document.activeElement.closest(".switch")].join(" "));

async function liveBoard() {
  const page = await open({ live: "live" });
  await page.locator('.cards [data-asset="CETES"]').focus();
  await page.keyboard.press("Enter");
  check((await page.locator("#h-detail").innerText()).startsWith("CETES") && await active(page) === "BUTTON CETES false", "choosing an asset keeps the focus");
  await page.locator('.switch [data-asset="XLM"]').focus();
  await page.keyboard.press("Enter");
  check(await active(page) === "BUTTON XLM true", "the asset switch keeps the focus");

  // A minute later the page reads again by itself. Then testnet goes away and comes back.
  const at = async (secs, live, text) => {
    page.control.live = live;
    await page.clock.setFixedTime((states.live.now + secs) * 1000);
    await page.waitForFunction(t => document.querySelector("#assets").innerText.includes(t), text, { timeout: 15_000 }).catch(() => {});
    return (await page.locator("#assets").innerText()).includes(text);
  };
  check(await at(120, "live", "Read from testnet 20 Dec 02:06"), "the board is read again after 60 s");
  check(await active(page) === "BUTTON XLM true", "the new read keeps the focus");
  await page.evaluate(() => { window.kept = true; });
  check(await at(240, "down", "They are not current."), "a failed read says the old values are not current");
  const cards = await page.locator(".cards").innerText();
  check(!/^NORMAL$/m.test(cards) && /WAS NORMAL/.test(cards), "no old state is shown as the present one");
  check(/Not current/.test(await page.locator("#challenges").innerText()) && await page.locator("#feed").innerText() === "Testnet not answering", "the other parts say so too");
  page.control.live = "live";
  await page.locator("[data-retry]").focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-retry]", { state: "detached", timeout: 15_000 }).catch(() => {});
  check(!await page.locator("[data-retry]").count() && await page.evaluate(() => window.kept), "Try again reads testnet without a reload");
  check(await page.evaluate(() => document.activeElement.id) === "h-assets", "and hands the focus to the heading when the button is gone");
  await page.close();

  const folder = new URL("../../runs/", import.meta.url), names = (await readdir(folder)).filter(f => f.endsWith(".json"));
  const records = await Promise.all(names.map(async f => JSON.parse(await readFile(new URL(f, folder), "utf8"))));
  const recorded = records.flatMap(r => r.challenges).filter(c => c.transactions.commit);
  const down = await open({ live: "down" });
  check(await down.locator(".cards .card").count() === 0 && await down.locator(".ch").count() === recorded.length, "without a first answer there are no prices, and the records stay");
  await down.locator(".prev").click();
  check(await down.locator(".ctl span").innerText() === "Step 11 of 12", "the replay works without testnet");
  await down.close();
}

async function resizing() {
  const before = errors.length, page = await open({ query: "play=1", live: "live", motion: "no-preference" });
  for (let i = 0; i < 40; i++) {
    await page.setViewportSize({ width: [1440, 320, 980, 240, 761, 390][i % 6], height: 500 + (i % 5) * 90 });
    await page.waitForTimeout(40);
  }
  check(errors.length === before, "resizing during play draws no invalid shape");
  await page.close();
}

try {
  const parts = { firstScreen, fonts, replay, liveBoard, resizing, contrast, layout };
  // Named parts only, for example: node scripts/render.mjs layout
  for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(parts)) await parts[name]();
  check(!errors.length, "no console or page errors", errors.slice(0, 5).join(" | "));
  check(!outside.length, "no request leaves the page except to the testnet RPC", outside.slice(0, 5).join(" "));
} finally {
  await browser.close();
  files.close();
}
process.exitCode = failures ? 1 : 0;
