// Opens the built page in the system's Chrome or Chromium and measures it.
// Testnet is answered from test/fixtures, so the result does not depend on the network or the time of day.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import * as playwright from "playwright-core";
import { build } from "vite";
import { deskChain, fallRecord, prices, record } from "../test/fixtures/desk.mjs";
import { answer, rpcUrl, states } from "../test/fixtures/states.mjs";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!existsSync(join(root, "index.html"))) throw new Error("web/dist is missing. Run npm --prefix web run build");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/plain" };

// The built page tells the three-pool run above its replay. Without a usable record of it the two-pool run opens the replay,
// so that page is built here too, without a desk. The others have no desk but the three-pool run ("three"),
// and the records of test/fixtures/desk.mjs instead of the committed ones ("desk"). "real" is the built page as it is.
const folders = await Promise.all([1, 2, 3].map(() => mkdtemp(join(tmpdir(), "render-"))));
const variant = (outDir, changes) => build({
  root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "warn", build: { outDir, emptyOutDir: true },
  plugins: [{
    name: "variant", enforce: "pre",
    transform: (code, id) => {
      const [, change] = Object.entries(changes).find(([file]) => id.endsWith(file)) ?? [];
      return change && `${code}\n${change}`;
    },
  }],
});
await variant(folders[0], { "/src/data/runs.ts": 'runs.splice(0, runs.length, ...runs.filter(r => r.run?.scenario !== "blend-nav"));', "/src/data/deployment.ts": "deskRecords.length = 0;" });
await variant(folders[1], {
  "/src/data/runs.ts": `runs.splice(0, runs.length, ...runs.filter(r => r.run?.scenario !== "desk"), ...${JSON.stringify([record, fallRecord])}.map(run => ({ path: "runs/desk-fixture.json", run })));`,
});
await variant(folders[2], { "/src/data/runs.ts": 'runs.splice(0, runs.length, ...runs.filter(r => r.run?.scenario !== "desk"));', "/src/data/deployment.ts": "deskRecords.length = 0;" });
const sites = { real: root, three: folders[2], two: folders[0], desk: folders[1] }, withDesk = ["real", "desk"];
const files = createServer(async (request, response) => {
  const [, site, ...rest] = normalize(new URL(request.url, "http://x").pathname).split("/"), path = "/" + rest.join("/");
  try {
    const body = await readFile(join(sites[site], path === "/" ? "index.html" : path));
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
// RENDER_BROWSER=firefox or webkit measures in one that Playwright has installed.
const engine = process.env.RENDER_BROWSER ?? "chromium";
const browser = await playwright[engine].launch(engine !== "chromium" ? {} : executablePath ? { executablePath } : { channel: "chrome" });

let failures = 0;
const errors = [], outside = [];
const check = (ok, name, info = "") => {
  if (!ok) failures++;
  console.log(ok ? "ok  " : "FAIL", name, info);
};

// A busy machine opens a page slowly. That is no fault of the page.
const openMs = 60_000;

// The charts are drawn after the page is ready and again after each resize. Reading them earlier finds none or the old one.
const drawn = page => page.waitForFunction(() => [...document.querySelectorAll(".plot, .dplot")].every(e => {
  // A closed part is laid out but not observed. Its chart is drawn when somebody opens it.
  if (!e.checkVisibility()) return true;
  const svg = e.querySelector("svg");
  // The style sheet can stretch an old drawing to the new size. Its viewBox keeps the size it was drawn for.
  const { width, height } = svg?.viewBox.baseVal ?? {};
  return e.clientWidth < 200 || (width === e.clientWidth && height === e.clientHeight);
}), null, { timeout: openMs });

// `live` is one of the states, "down" or "silent". It can be changed while the page is open.
// Pages are measured side by side in one browser, a few at a time.
let free = Number(process.env.RENDER_PAGES) || Math.min(8, 2 * availableParallelism());
const waiting = [];
const take = () => free > 0 ? void free-- : new Promise(go => waiting.push(go));
const give = () => { const next = waiting.shift(); if (next) next(); else free++; };

// The two servers in shared/ustry.ts.
const mainnetRpcUrls = ["https://mainnet.sorobanrpc.com", "https://rpc.lightsail.network"];
const publishedValue = "CBWUSO5XZICR4FPKAQ4YDIYNZ2T26QMKUHWOSMPMWTXHFP3SJTAXGNCK";
const mainnet = JSON.parse(await readFile(new URL("../test/fixtures/ustry.json", import.meta.url), "utf8"));
// The page's clock is days ahead of these ledgers, so they go on as real ones do.
function mainnetAnswer(method, params, { openedAt, valueEmpty }) {
  const closeTime = String(Number(mainnet.closeTime) + Math.floor((Date.now() - openedAt) / 1000));
  if (method !== "simulateTransaction") return { status: "NOT_FOUND", latestLedger: mainnet.latestLedger, latestLedgerCloseTime: closeTime, oldestLedger: 1, oldestLedgerCloseTime: "1", txHash: params.hash };
  const { contractAddress, functionName } = TransactionBuilder.fromXDR(params.transaction, Networks.PUBLIC).operations[0].func.value;
  const contract = Address.fromScAddress(contractAddress).toString(), found = mainnet.calls[contract][String(functionName)];
  // What the real contract has answered since 23 December 2026: no price.
  return valueEmpty && contract === publishedValue && String(functionName) === "lastprice" ? { ...found, results: [{ auth: [], xdr: "AAAAAQ==" }] } : found;
}

async function open(view) {
  return opened(view).catch(e => { throw new Error(`${label(view)} at ${view.width ?? 1280}: ${e.message}`, { cause: e }); });
}
async function opened({ site = "two", query = "", live = "now", width = 1280, height = 720, motion = "reduce", rest = false, state, folded = false }) {
  await take();
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: motion });
  await page.addInitScript(fakeWorker, { pool: messages[deskStates[state]?.says ?? "silent"], february: [{ type: "february", february: saved.february }, { type: "done" }], ours: [{ type: "ours", ours: saved.ours }, { type: "done" }] });
  page.once("close", give);
  const name = `${site} pools, ${live} ?${query}`;
  const { now } = states[live] ?? states.now, { options, act, mainnetDown, valueEmpty } = deskStates[state] ?? {};
  const control = { openedAt: Date.now(), live, mainnetDown, valueEmpty, chain: withDesk.includes(site) && deskChain(now, options?.(now)) };
  await page.clock.setFixedTime((states[live] ?? states.now).now * 1000);
  page.on("pageerror", e => errors.push(`${name}: ${e.message}`));
  page.on("console", m => {
    // A refused request is what the "down" state is for.
    if (m.type() === "error" && !/ERR_CONNECTION_REFUSED|CORS request did not succeed|status of 429/.test(m.text())) errors.push(`${name}: ${m.text()}`);
  });
  await page.route(url => !url.href.startsWith(base), async route => {
    const request = route.request();
    const headers = { "access-control-allow-origin": "*" };
    if (control.chain && request.url().startsWith("https://friendbot.stellar.org/?addr=G")) {
      control.chain.friendbot++;
      if (control.chain.mode === "faucet-waits") return;
      return route.fulfill({ status: control.chain.mode === "faucet-limit" ? 429 : 200, json: {}, headers });
    }
    if (mainnetRpcUrls.some(url => request.url().startsWith(url))) {
      if (control.mainnetDown) return route.abort("connectionrefused");
      const { id, method, params } = request.postDataJSON();
      return route.fulfill({ json: { jsonrpc: "2.0", id, result: mainnetAnswer(method, params, control) }, headers });
    }
    if (!request.url().startsWith(rpcUrl)) {
      outside.push(request.url());
      return route.abort();
    }
    if (control.live === "silent") return;
    if (control.live === "down" || control.chain?.down) return route.abort("connectionrefused");
    const { id, method, params } = request.postDataJSON();
    await route.fulfill({
      json: { jsonrpc: "2.0", id, result: control.chain?.owns?.(method, params) ? control.chain.answer(method, params) : answer(states[control.live], method, params) }, headers,
    });
  });
  await page.goto(`${base}${site}/?${query}`, { timeout: openMs });
  await page.waitForSelector("html[data-ready]", { timeout: openMs });
  if (live !== "silent") await page.waitForFunction(() => document.querySelector("#feed").textContent !== "Reading testnet", null, { timeout: openMs });
  if (rest) await page.evaluate(() => document.querySelectorAll("details").forEach(e => { e.open = true; }));
  // The parts of "Also built" are measured open, and closed in the states of the desk.
  if (!state && !folded) await page.evaluate(() => {
    document.querySelectorAll("#also > details, .part").forEach(e => { e.open = true; });
    document.querySelector('.fold[aria-expanded="false"]')?.click();
  });
  // The closed parts of the desk, which its states are about.
  if (state && !folded) await page.evaluate(() => document.querySelectorAll(".part").forEach(e => { e.open = true; }));
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  Object.assign(page, { control, label: name });
  if (withDesk.includes(site) && !["down", "silent"].includes(live)) await page.waitForFunction(() => /dUSD against|not answering/.test(document.querySelector(".band").textContent), null, { timeout: openMs });
  if (live !== "silent") await page.waitForFunction(() => !/Reading\./.test(document.querySelector("#prices").textContent), null, { timeout: openMs });
  await act?.(page);
  return page;
}

// Every state of the concept, as [how testnet behaves, what the visitor does].
// Longer than the buttons ignore presses after an answer.
const quiet = 1600;
const has = (page, selector, text) => page.waitForFunction(([s, t]) => new RegExp(t, "s").test(document.querySelector(s)?.textContent ?? ""), [selector, text], { timeout: openMs });
const press = (page, selector) => page.locator(selector).evaluate(e => { e.focus({ preventScroll: true }); e.click(); });
async function lend(page, until) {
  await press(page, "#borrow .btn");
  await has(page, "#borrow .pick", until);
}
const attacked = (story, price, until = "Your try.*(Paid out|Refused)") => async page => {
  await page.locator(`[name=lie][value=${story}]`).evaluate(e => e.click());
  await page.locator(".band .own input").fill(price);
  await page.locator(".band .own input").press("Enter");
  await has(page, "#attack .desk", until);
};
const mode = value => () => ({ mode: value });
// The test of a pool runs in a worker. Here its messages are recorded ones, so that every state can be drawn without mainnet.
const tenTokens = JSON.parse(await readFile(new URL("../test/fixtures/ten-tokens-run.json", import.meta.url), "utf8"));
const saved = JSON.parse(await readFile(new URL("../src/pooltest/saved/results.json", import.meta.url), "utf8"));
const tenId = tenTokens[0].pool.id, server = { type: "failed", why: "server" };
const messages = {
  all: [...tenTokens, { type: "done" }], silent: [], half: tenTokens.slice(0, 5), lost: [...tenTokens.slice(0, 5), server], server: [server],
  "not-a-pool": [{ type: "failed", why: "address", text: "There is no contract at this address on the main network." }],
  open: [{ type: "pool", pool: { ...tenTokens[0].pool, status: 0, tokens: tenTokens[0].pool.tokens.slice(0, 1) } }, { type: "main", i: 0, main: { ok: false, why: "it needs something this page does not have" } }, { type: "more", i: 0, more: { ok: false, why: "it needs something this page does not have" } }, { type: "done" }],
};
const fakeWorker = ({ pool, february, ours }) => {
  window.workers = { started: 0, stopped: 0 };
  window.Worker = class {
    postMessage(order) {
      window.workers.started++;
      const told = order.test === "pool" ? window.poolSays ?? pool : order.test === "february" ? february : ours;
      setTimeout(() => told.forEach(data => this.gone || this.onmessage({ data })), 20);
    }
    terminate() { this.gone = true; window.workers.stopped++; }
  };
};
const testPool = async (page, id = tenId) => { await page.locator("#pool").fill(id); await page.locator("#pool").press("Enter"); };
const tested = (says, until) => ({ says, act: async page => { await testPool(page); await has(page, "#test", until); } });
const deskStates = {
  "pool-ten": { says: "all", act: async page => { await testPool(page); await has(page, "#pool-says", "Done in"); await page.locator("#pool-result summary").evaluate(e => e.click()); } },
  "pool-running": tested("half", "Token 5 of 10"), "pool-reading": tested("silent", "Reading the pool"), "pool-lost": tested("lost", "server did not answer"), "pool-server": tested("server", "server did not answer"),
  "pool-none": tested("not-a-pool", "no contract at this address"), "pool-untested": tested("open", "Not tested"),
  "pool-wrong": { act: async page => { await testPool(page, "GABC"); await page.waitForSelector("#pool-says.wrong"); } },
  "pool-stopped": { says: "half", act: async page => { await testPool(page); await has(page, "#pool-says", "Token 5 of 10"); await page.locator(".field .btn").click(); await has(page, "#pool-says", "Stopped"); } },
  before: {},
  "loan-waiting": { options: mode("ledger-waits"), act: page => lend(page, "Step 2 of 3") },
  loan: { act: async page => { await lend(page, "You borrowed"); await has(page, "#borrow .pos", "Your loan now.*Health"); } },
  repaid: { act: async page => { await lend(page, "You borrowed"); await page.waitForTimeout(quiet); await lend(page, "Loan repaid"); } },
  "loan-refused": { options: now => ({ market: { price: 104_020_000_000_000n, timestamp: now - 180 } }), act: page => lend(page, "refused the loan") },
  old: { options: now => ({ market: { price: prices.market, timestamp: now - 26 * 3600 } }), act: page => lend(page, "refused the loan") },
  "loan-timeout": { options: () => ({}), act: async page => { page.control.chain.lateAt = "submit"; await lend(page, "no answer yet"); } },
  "claim-timeout": { options: () => ({}), act: async page => { page.control.chain.lateAt = "claim"; await lend(page, "no answer yet"); } },
  "repay-unsure": { options: () => ({}), act: async page => { await lend(page, "You borrowed"); await has(page, "#borrow .pos", "Your loan now.*Health"); await page.waitForTimeout(quiet); page.control.chain.down = true; await lend(page, "has not been confirmed"); } },
  "loan-failed": { options: () => ({ fails: "submit" }), act: page => lend(page, "did not go through") },
  "repay-failed": { act: async page => { await lend(page, "You borrowed"); await page.waitForTimeout(quiet); page.control.chain.fails = "submit"; await lend(page, "repayment did not go through"); } },
  waiting: { options: mode("ledger-waits"), act: attacked("high", "10", "Step 3 of 3") }, "fall-waiting": { options: mode("ledger-waits"), act: attacked("fall", "0.5", "Step 3 of 3") },
  result: { act: attacked("high", "10") }, fall: { act: attacked("fall", "0.5") }, covered: { act: attacked("fall", "1") }, small: { act: attacked("fall", "1.06") },
  near: { act: attacked("high", "1.086") }, nearly: { act: attacked("high", "1.09") }, careful: { act: attacked("high", "1.1") },
  long: { act: attacked("high", "999.12345678901234") }, tiny: { act: attacked("fall", "0.00000000000001") },
  "wrong-price": { act: attacked("high", "0", "Pick a price above 0") }, "wrong-way": { act: attacked("fall", "2", "below the published value") },
  "faucet-limit": { options: mode("faucet-limit"), act: attacked("high", "10", "limits how many accounts") },
  timeout: { options: mode("late"), act: attacked("high", "10", "no answer yet") },
  "value-old": { options: now => ({ value: { price: prices.value, timestamp: now - 5 * 86_400 } }) },
  settling: { options: () => ({ remembers: true }) },
  unrestored: { options: () => ({ unrestored: true }), act: attacked("high", "1.09", "too close to the published value") },
  "old-attack": { options: now => ({ unrestored: true, market: { price: prices.market, timestamp: now - 3 * 3600 } }), act: attacked("high", "1.09", "too old for this attack") },
  "mainnet-down": { mainnetDown: true }, "mainnet-down-fall": { mainnetDown: true, options: now => ({ market: { price: 104_020_000_000_000n, timestamp: now - 180 } }) }, "value-empty": { valueEmpty: true, options: now => ({ value: { price: prices.value, timestamp: now - 2 * 3600 } }) },
};

// Every entry of the picker after the first, which the other views open.
const first = await open({});
const runs = (await first.locator(".runs option").evaluateAll(all => all.map(o => o.value))).slice(1);
await first.close();
const views = [
  ...["now", "live", "caution", "halt", "open", "silent", "down"].map(live => ({ live })),
  ...runs.map(run => ({ query: `run=${run}` })),
  ...["", "run=thin-pump&"].flatMap(run => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(step => ({ query: `${run}step=${step}` }))),
  { rest: true },
  ...["now", "down"].map(live => ({ site: "three", live })), { site: "three", rest: true },
  ...[1, 2, 3, 4, 5, 6, 8, 11].map(step => ({ site: "three", query: `step=${step}` })),
  ...["blend-pool", "stale-nav", "live-mismatch"].map(run => ({ site: "three", query: `run=${run}` })),
  { query: "asset=XLM" }, { query: "asset=CETES" },
  ...Object.keys(deskStates).map(state => ({ site: "desk", state })), { site: "real" }, { site: "desk", live: "down" }, { site: "desk", live: "silent" }, { site: "desk", rest: true },
];
const label = ({ site = "two", live = "now", query = "", rest, state }) =>
  `${site} pools, ${live} ?${query}${rest ? " with all details open" : ""}${state ? ` ${state}` : ""}`;

async function layout() {
  const widths = [320, 360, 390, 430, 600, 760, 761, 768, 820, 861, 981, 1024, 1064, 1280, 1440, 1536, 1620, 1680, 1728, 1920], found = [];
  // The desk's states change no more than the sections above the replay, which break at fewer widths.
  const deskWidths = [320, 390, 600, 760, 768, 981, 1100, 1240, 1440, 1920], widthsOf = view => view.state ? deskWidths : widths;
  await Promise.all(views.map(async view => {
    const page = await open({ ...view, width: 1440, height: 900 });
    for (const width of widthsOf(view)) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(60);
      await drawn(page);
      const problems = await page.evaluate(() => {
        const room = document.documentElement.clientWidth, out = [];
        const name = e => `${e.tagName}.${e.className.baseVal ?? e.className}`;
        if (document.documentElement.scrollWidth > room) out.push(`document ${document.documentElement.scrollWidth}`);
        const bar = document.querySelector(".topbar").offsetHeight, planned = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--bar"));
        if (bar > planned + 2) out.push(`the top bar is ${bar} high instead of ${planned}`);
        for (const e of document.body.querySelectorAll("*")) {
          // On a phone the row names of the first screen are for screen readers only.
          if (e.closest(".vh, .skip, defs") || getComputedStyle(e).clipPath === "inset(50%)" || !e.checkVisibility()) continue;
          const box = e.getBoundingClientRect();
          if (box.width && room <= 390 && parseFloat(getComputedStyle(e).fontSize) < 12 && [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim())) out.push(`${name(e)} has text of ${getComputedStyle(e).fontSize}`);
          if (box.width && (box.right > room + 0.5 || box.left < -0.5)) out.push(`${name(e)} ends at ${Math.round(box.right)}`);
          // A field scrolls to the end of what somebody types.
          if (!(e instanceof SVGElement || e instanceof HTMLInputElement) && e.clientWidth && getComputedStyle(e).display !== "inline" && e.scrollWidth > e.clientWidth + 1) {
            out.push(`${name(e)} clips ${e.scrollWidth} in ${e.clientWidth}`);
          }
        }
        // The date stands beside the title and must not lie on its text.
        const words = document.createRange(), date = document.querySelector(".rp-date").getBoundingClientRect();
        for (const title of document.querySelectorAll(".rp-title, .sect")) {
          words.selectNodeContents(title);
          if ([...words.getClientRects()].some(r => r.right > date.left && r.left < date.right && r.bottom > date.top && r.top < date.bottom)) out.push("the date covers the title");
        }
        for (const badge of document.querySelectorAll(".out > .state")) {
          const b = badge.getBoundingClientRect();
          words.selectNodeContents(badge.parentElement.querySelector("h3").firstChild);
          if (b.width && [...words.getClientRects()].some(r => r.right > b.left && r.bottom > b.top && r.top < b.bottom)) out.push("the state covers the card's title");
        }
        // The halo has the colour of the background. Firefox counts it as part of the box, Chromium does not.
        const labels = [...document.querySelectorAll(".plot text")].map(e => {
          const halo = e.style.stroke;
          e.style.stroke = "none";
          const box = e.getBoundingClientRect();
          e.style.stroke = halo;
          return [e.textContent, box, e.classList.contains("lab")];
        });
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
  }));
  check(!found.length, `no overflow, clipping or covered chart label in ${views.reduce((n, view) => n + widthsOf(view).length, 0)} renders`, found.slice(0, 25).map(f => "\n     " + f).join(""));
}

async function contrast() {
  const low = new Set();
  let lowest = 99, count = 0;
  await Promise.all(views.flatMap(view => [1280, 390].map(async width => {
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
  })));
  check(count > 1000 && lowest >= 4.5, `text contrast, ${count} texts, lowest ${lowest.toFixed(2)}:1`, [...low].slice(0, 15).join(" | "));
}

// Where the cards end once a link has opened the replay below the bar.
const bottoms = (page, cards) => page.evaluate(selector => {
  const top = document.querySelector("#replay").getBoundingClientRect().top - document.querySelector(".topbar").offsetHeight - 10;
  return [...document.querySelectorAll(selector)].map(e => Math.round(e.getBoundingClientRect().bottom - top));
}, cards);

// The two full replays: what their cards say at the end, and what the chart marks.
const heroes = [
  { query: "", says: [/100 → 5 CETES/, /100 → 100 CETES/, /5 CETES lent/, /failed on chain/, /worth 10\.00.USD, not 1\.00/],
    marks: ["buys all offers", "attacker's trade", "challenge filed", "95 CETES lent", "loan refused", "challenge upheld", "normal again", "5 CETES lent"] },
  { query: "run=thin-pump", says: [/5 → 6 tUSDC/, /5 → held/, /10 → 15 tUSDC/, /reads the guard: no price/],
    marks: ["0.12 tUSDC trade", "challenge filed", "claim revealed", "settles YES", "liquidated", "6 tUSDC paid out", "calls pay 1 tUSDC", "challenge upheld"] },
];

async function firstScreen() {
  await Promise.all(heroes.map(async ({ query, says, marks }) => {
    const page = await open({ query }), name = `?${query}`;
    const text = (await page.locator(".outs").innerText()).replace(/\s+/g, " ");
    check(says.every(s => s.test(text)), `${name} opens on both outcomes and the third card`);
    const labels = await page.locator(".plot .lab").allTextContents();
    check(marks.every(m => labels.includes(m)), `${name} labels every mark of the chart at 1280 wide`, labels.join(", "));
    const terms = await page.locator("#replay .terms").innerText();
    check(["tUSTRY: ", "CETES: ", "NAV: "].every(t => terms.includes(t)), `${name} explains tUSTRY, CETES and NAV above the runs`);
    const cards = await bottoms(page, ".outs > *");
    check(cards.length === 3 && Math.max(...cards) <= 720, `${name} ends its cards within 720 at 1280 wide`, `${cards.join(" ")}, spare ${720 - Math.max(...cards)} px`);
    await page.close();
    const phone = await open({ query, width: 390, height: 844 });
    const bottom = (await bottoms(phone, ".outs .flow"))[2];
    check(bottom <= 844, `${name} shows the third card's number beside the headline on a 390x844 phone`, String(bottom));
    const lines = await phone.locator(".rp-title").evaluate(e => Math.round(e.offsetHeight / parseFloat(getComputedStyle(e).lineHeight)));
    check(lines <= 2, `${name} has a headline of at most two lines on the phone`, String(lines));
    const picker = await phone.locator(".runs select").evaluate(e => {
      const pen = document.createElement("canvas").getContext("2d"), style = getComputedStyle(e);
      pen.font = `${style.fontWeight} ${style.fontSize} Archivo`;
      return [Math.max(...[...e.options].map(o => pen.measureText(o.text).width)), e.clientWidth - 8 - 24].map(Math.round);
    });
    check(picker[0] <= picker[1], `${name} shows every run name in full in the phone's picker`, picker.join(" of "));
    await phone.close();
  }));
}

async function threePools() {
  const page = await open({ site: "three" }), clean = async place => (await place.innerText()).replace(/\s+/g, " ");
  const band = page.locator("#evidence"), text = await clean(band);
  check(/^Recorded on testnet .*links\. Earlier, 22 Dec 2026 /.test(text), "the recorded runs have their own band");
  check(/earlier rule, two feeds said 10\.00 for a token worth 1\.00\. 2 of 3 pools lent 95 CETES on it, the one that also read the published value refused\. Step by step/.test(text), "without the desk's runs the earlier one stands alone in one line", text);
  const order = await page.evaluate(() => ["test", "compare", "attack", "cost", "adopt", "borrow", "prices", "evidence", "replay", "also"].map(id => document.getElementById(id).getBoundingClientRect().top));
  check(order.every((top, i) => !i || top > order[i - 1]), "the test, our contract, the attack, costs, adoption, the loan, prices, the recorded run, then the replay");

  const real = await open({ site: "real", state: "before" }), runsTold = await clean(real.locator("#evidence"));
  check(/^Recorded on testnet, 23 Dec 2026 .*False high price, 10\.00 Market price only: lent 971,990 dUSD against dUSTRY worth 129,967\. The other two refused\. An honest loan of 105,272 was still paid\. ?f8ad…9d00 Real fall to 0\.50 Published value only: lent 105,411 dUSD against dUSTRY now worth 60,000\. The other two refused\. An honest loan of 48,600 had to wait\. ?2e32…2166 An honest loan 50 dUSD 7db4…31a6 from the comparing pool, then paid back\. 3d8b…e780 Earlier, 22 Dec 2026/.test(runsTold),
    "the built page tells the recorded runs of the deployed desk first", runsTold);
  await real.locator("#evidence .staged2 summary").click();
  check(/Nobody outside this project took part/.test(await clean(real.locator("#evidence"))), "it says what the runs do not show");
  check(/recorded 2\d Dec 2026: a false market price, 10\.00 .*Paid out 971,990 .*recorded 2\d Dec 2026: a real fall to 0\.50, not published yet .*Paid out 105,411/.test(await clean(real.locator("#attack"))) && await real.locator("#replay .runs").isHidden(), "the attack opens with both recorded tries, and the earlier steps are folded");
  await real.locator('#evidence [href="#replay"]').click();
  check(await real.locator("#replay .runs").isVisible(), "the link to the earlier steps opens them");
  await real.close();

  const replay = page.locator("#replay");
  check(/^Step 7 of \d+$/.test(await page.locator(".ctl span").innerText()) && /Third pool refuses/.test(await page.locator(".cap").innerText()), "the replay opens at the refused loan");
  const labels = () => page.locator(".plot .lab").allTextContents(), atLoan = await labels();
  check(["Both feeds, 10.00", "Issuer's value, 1.00", "Loan requests"].every(l => atLoan.includes(l)) && atLoan.length <= 4, "the chart shows the price at the loan with few labels", atLoan.join(", "));
  while (await page.locator(".next").getAttribute("aria-disabled") === "false") await page.locator(".next").click();
  const atEnd = await labels(), says = await page.locator(".plot svg").getAttribute("aria-label");
  check(/Honest loan/.test(await page.locator(".cap").innerText()) && atEnd.includes("Both feeds, 1.00") && !atEnd.includes("Both feeds, 10.00") && /Both feeds are at 1\.00/.test(says),
    "at the last step both feeds are back at 1.00", atEnd.join(", "));
  await page.locator('[data-run="blend-pool"]').click();
  check(/One pool paid out 95 of 100 CETES/.test(await replay.innerText()) && await page.locator(".outs > *").count() === 3, "the two-pool run stays available");
  await page.close();

  // As a visitor gets it. Opening the closed parts above would move the replay.
  const early = await open({ site: "three", query: "step=1", folded: true });
  check(await early.locator("#replay").evaluate(e => e.getBoundingClientRect().top < 120), "a link to a step opens at the replay");
  check(!/10\.00|halts|lend|refuse/.test(await early.locator("#replay .side").innerText()) && !(await early.locator(".plot .lab").allTextContents()).includes("Both feeds, 10.00"), "its first step does not tell the ending");
  await early.close();
  for (const width of [390, 1280]) {
    const steady = await open({ site: "three", query: "step=1", width }), sizes = new Set();
    for (let more = true; more;) {
      sizes.add(await steady.locator("#replay").evaluate(e => `${e.querySelector(".chartbox").offsetHeight}/${e.querySelector(".steps").offsetTop}`));
      more = await steady.locator(".next").getAttribute("aria-disabled") === "false";
      if (more) await steady.locator(".next").click();
    }
    check(sizes.size === 1, `its chart and list stay in place between steps at ${width} wide`, [...sizes].join(" "));
    await steady.close();
  }
  const fallback = await open({});
  check(await fallback.locator("#evidence").isHidden() && /One pool paid out 95/.test(await fallback.locator(".rp-title").innerText())
    && await fallback.locator("nav a", { hasText: "Recorded run" }).getAttribute("href") === "#replay", "without a usable record the two-pool run stands alone");
  await fallback.close();
}

async function fonts() {
  const page = await open({});
  const faces = await page.evaluate(async () => {
    const all = [...document.fonts];
    await Promise.allSettled(all.map(f => f.load()));
    return all.map(f => `${f.family} ${f.weight} ${f.status}`);
  });
  check(faces.length === 4 && faces.every(f => f.endsWith(" loaded")), "fonts loaded", faces.join(", "));
  const ways = await page.locator('footer a[href*="0xarkstar"]').evaluateAll(all => all.map(a => a.href));
  check(ways.join() === "https://github.com/0xarkstar/rwa-oracle-guard-stellar,https://0xarkstar.github.io/rwa-oracle-guard-stellar/demo.mp4", "the footer links the source code and the film");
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
  check(!/→ 5|lent |refuse|collects|upheld|halts/.test(early) && !plot.includes("Guard halts"), "step 1 does not tell the ending");
  const all = await page.locator("#replay").evaluate(e => [...e.querySelectorAll(".rest li")].length);
  check(all > 20 && !await page.locator(".rest ol").isVisible(), "the other steps of the run are behind one disclosure", String(all));
  await page.locator(".next").focus();
  const heights = new Set();
  for (let i = 0; i < 12; i++) {
    heights.add(await page.locator("#replay").evaluate(e => [e, ...e.querySelectorAll(".chartbox, .outs, .steps")].map(x => x.offsetHeight).join("/")));
    if (i < 11) await page.keyboard.press("Enter");
  }
  check(await page.locator(".ctl span").innerText() === "Step 12 of 12" && await page.evaluate(() => document.activeElement.className) === "next", "Next by keyboard keeps the focus through 12 steps");
  check(heights.size === 1, "the replay keeps its height between steps", [...heights].join(" "));
  const phone = await open({ query: "step=1", width: 390, height: 844 }), tops = new Set();
  for (let i = 0; i < 12; i++) {
    tops.add(await phone.locator(".outs").evaluate(e => e.offsetTop));
    if (i < 11) await phone.locator(".next").click();
  }
  check(tops.size === 1, "the cards stay in place between steps on the phone", [...tops].join(" "));
  await phone.close();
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
  const recorded = records.flatMap(r => r.challenges ?? []).filter(c => c.transactions.commit);
  const down = await open({ live: "down" });
  check(await down.locator(".cards .card").count() === 0 && await down.locator(".ch").count() === recorded.length, "without a first answer there are no prices, and the records stay");
  await down.locator(".prev").click();
  check(await down.locator(".ctl span").innerText() === "Step 11 of 12", "the replay works without testnet");
  await down.close();
}

const plain = async (page, selector) => (await page.locator(selector).innerText()).replace(/\s+/g, " ");
const focused = (page, selector) => page.locator(selector).evaluate(e => e === document.activeElement);

async function deskLoan() {
  const without = await open({ site: "two" });
  check(/Not available yet/.test(await plain(without, "#borrow")) && /Not available yet/.test(await plain(without, "#attack")) && !await without.locator("#borrow button, #attack button").count(),
    "without deployed contracts the page says so and offers no button");
  await without.close();

  const page = await open({ site: "desk" }), { chain } = page.control;
  check(!/sample/i.test(await page.locator("body").innerText()), "nothing on the page is a sample");
  check(await page.locator("nav a").allInnerTexts().then(t => t.join()) === "Test a pool,Attack,Costs,Adopt,Recorded run,Also built", "the navigation has six links");
  const adoption = await plain(page, "#adopt");
  check(await page.locator(".adopt li").count() === 3 && /Register the token you lend as well.*publish the value, update the price copy and call observe.*For USTRY, the prices a new pool needs are on the main network today: one market feed and a published value\. Still needed: an audit, a price copy and a keeper\. The weakness of a single feed:.*liquidate borrowers.*held for 50 minutes after a fall gets a bad loan.*The price copy depends on a key of yours:/.test(adoption) && /Six lenders .*XOXNO compares two sources/.test(adoption), "the adoption part has three steps and says what is there, what is needed and what is weak");
  check(/Market price alone \$106\.74 65 Published value alone \$1\.06 0 Both, compared \$1\.06 65 .*fall has lasted 2 hours.* For USTRY in that time the value alone did as well.* With Reflector read directly it is 31 times and 295 minutes\. No fall in that time tested the wait\. Conditions/.test(await plain(page, "#cost")), "the page says when the value alone is enough", await plain(page, "#cost"));
  const before = await plain(page, "#borrow");
  check(/We give you 100 dUSTRY .* worth 108\.30 You borrow 50\.00 dUSD Interest 0\.5% a year/.test(before) && /limit 87\.72 Health 1\.75/.test(before), "the loan's terms come from the contracts", before);
  check(/Our copies: market price 3 min old, published value 41 min old\. They count for 30 minutes and 4 days\./.test(before), "both ages and their limits stand there before a press");
  chain.mode = "ledger-waits";
  await page.locator("#borrow .btn").focus();
  await page.keyboard.press("Enter");
  await has(page, "#borrow .pick", "Step 2 of 3");
  await page.keyboard.press("Enter");
  check(await focused(page, "#borrow .btn"), "the focus stays on the button while it runs");
  await page.locator('nav a[href="#adopt"]').focus();
  chain.mode = "answers";
  await has(page, "#borrow .pick", "You borrowed 50\\.00 dUSD");
  await has(page, "#borrow .pos", "Your loan now.*Health");
  check(await focused(page, 'nav a[href="#adopt"]'), "somebody who moved on keeps the focus");
  check(chain.friendbot === 1 && chain.sent.map(t => t.name).join() === "changeTrust,claim,submit", "one press makes one loan", chain.sent.map(t => t.name).join());
  check(await page.locator("#borrow .deal .tx").first().getAttribute("href").then(h => h.endsWith(chain.sent[2].hash)), "the link is the visitor's own loan");
  check(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie])) === '[{},{},""]', "the account is stored nowhere");
  await page.waitForTimeout(quiet);
  await press(page, "#borrow .btn");
  await has(page, "#borrow .pick", "Loan repaid");
  await page.locator("#borrow .btn").evaluate(e => { e.click(); e.click(); });
  await page.waitForTimeout(300);
  const after = await plain(page, "#borrow");
  check(/Back in your account 100 dUSTRY .*You owe nothing/.test(after) && chain.sent.length === 4, "repaying returns the collateral, and presses right after it start nothing", after.slice(-400));
  await page.close();

  const expect = async (state, ...texts) => {
    const page = await open({ site: "desk", state }), text = await plain(page, "#borrow");
    check(texts.every(t => t.test(text)), `loan state ${state}`, texts.every(t => t.test(text)) ? "" : text);
    return page;
  };
  const phone = await open({ site: "desk", width: 390, height: 844 });
  check(await phone.locator("#borrow .bar").evaluate(e => e.offsetHeight) === 34 && await phone.locator(".field .btn").evaluate(e => e.getBoundingClientRect().bottom <= innerHeight), "a phone shows the loan's bar, and the button of the test on the first screen");
  await phone.close();
  await (await expect("loan-refused", /market price fell suddenly, so loans are paused\. Nothing was borrowed/, /1\.0402 .*1\.0844 .*4\.1% below/, /once the fall has lasted 2 hours/)).close();
  await (await expect("old", /copy of the market price is too old/, /Repaying and the attacks above still work/, /26 h old Limit 30 min older than this/)).close();
  await (await expect("value-old", /copy of the published value is too old, so this pool refuses loans/, /120 h old Limit|5 d( 0 h)? old Limit/, /Repaying and the attacks above still work/)).close();
  await (await expect("settling", /The pool still remembers a fall/, /prices of the last 50 minutes are within 10% of each other/)).close();
  await (await expect("loan-failed", /has 100 dUSTRY, but the loan failed\. Trying again uses the same account/, /Try the loan again/)).close();
  await (await expect("repay-failed", /repayment did not go through .*Your loan is still open/, /Your loan now/)).close();
  const late = await expect("loan-timeout", /Your loan may still go through\. Checking again sends nothing new/), sent = late.control.chain.sent.length;
  late.control.chain.lateAt = undefined;
  await late.waitForTimeout(quiet);
  await lend(late, "You borrowed");
  check(late.control.chain.sent.length === sent, "checking again finds the loan and sends nothing");
  await late.close();
  await lostAnswers();
  const down = await open({ site: "desk", live: "down" });
  await has(down, "#attack .band", "not answering");
  check(/not answering Nothing was sent\. The recorded tries on this page need no network/.test(await plain(down, "#borrow")) && /With the prices of the recorded try .*limit 87\.72/.test(await plain(down, "#borrow"))
    && /recorded 2\d Dec 2026: a false market price, 10\.00/.test(await plain(down, "#attack")), "without testnet the recorded try and its terms stay");
  down.control.live = "now";
  await press(down, "#borrow .btn");
  await has(down, "#borrow .pick", "A loan of 50");
  check(/Try to drain the pools/.test(await plain(down, "#attack")), "Try again reads testnet without a reload");
  await down.close();
}

// What the page says about a loan when an answer is lost on the way. Nothing may be sent twice.
async function lostAnswers() {
  const opened = async () => {
    const page = await open({ site: "desk" });
    await lend(page, "You borrowed");
    await has(page, "#borrow .pos", "Your loan now.*Health");
    await page.waitForTimeout(quiet);
    return page;
  };
  const names = page => page.control.chain.sent.map(t => t.name).join(), link = page => page.locator("#borrow .pick .tx").first();
  await Promise.all([
    ...[["changeTrust", /lets your account hold dUSTRY and dUSD has no answer yet/, /^Permission to hold the tokens/, "changeTrust"], ["claim", /gives you 100 dUSTRY has no answer yet/, /^Your 100 dUSTRY/, "changeTrust,claim"]].map(async ([step, text, name, sent]) => {
      const page = await open({ site: "desk" }), { chain } = page.control;
      chain.lateAt = step;
      await lend(page, "no answer yet");
      const told = await plain(page, "#borrow .pick");
      check(text.test(told) && /No loan was sent/.test(told) && !/Your loan may/.test(told) && name.test(await link(page).getAttribute("aria-label")) && names(page) === sent, `a timeout names the step that was sent: ${step}`, told);
      chain.lateAt = undefined;
      await page.waitForTimeout(quiet);
      await lend(page, "The step before the loan went through\\. The loan is still to come");
      check(names(page) === sent, "checking that step sends nothing, and the panel says what is still to come");
      await page.waitForTimeout(quiet);
      await lend(page, "You borrowed");
      check(chain.sent.filter(t => t.name === "claim").length === 1 && chain.sent.filter(t => t.name === "submit").length === 1, "then one press makes one loan with one claim", names(page));
      await page.close();
    }),
    (async () => {
      const page = await opened(), { chain } = page.control;
      chain.cutAfter = ["getTransaction", 4];
      await lend(page, "Loan repaid");
      const told = await plain(page, "#borrow .pick");
      check(!/still open|You owe|Back in your account/.test(told) && /could not be read/.test(told) && await link(page).getAttribute("href").then(h => h.endsWith(chain.sent[3].hash)), "a repayment that went through is told although the connection ended right after it", told.slice(0, 500));
      await page.close();
    })(),
    (async () => {
      const page = await opened(), { chain } = page.control;
      chain.lostAt = "submit";
      await lend(page, "Loan repaid");
      check(chain.sent.length === 4 && await link(page).getAttribute("href").then(h => h.endsWith(chain.sent[3].hash)), "the pool tells that a repayment without an answer went through");
      await page.close();
    })(),
    (async () => {
      const page = await opened(), { chain } = page.control;
      chain.cutAfter = ["sendTransaction", 4];
      await press(page, "#borrow .btn");
      while (!chain.down) await page.waitForTimeout(100);
      // The page waits 90 s by its clock, which stands still here.
      await page.clock.setFixedTime((states.now.now + 100) * 1000);
      await has(page, "#borrow .pick", "no answer yet");
      const told = await plain(page, "#borrow");
      check(/Your repayment may still go through/.test(told) && !/still open|Your loan now/.test(told) && /when last read/.test(told), "without testnet a sent repayment stays unknown", told.slice(0, 500));
      chain.cutAfter = undefined;
      chain.down = false;
      await page.waitForTimeout(quiet);
      await lend(page, "Loan repaid");
      check(chain.sent.length === 4 && /Back in your account 100 dUSTRY/.test(await plain(page, "#borrow")), "checking again finds it and sends nothing");
      await page.close();
    })(),
    (async () => {
      const page = await opened(), { chain } = page.control;
      chain.down = true;
      await lend(page, "has not been confirmed");
      const told = await plain(page, "#borrow");
      check(/does not know whether your loan is still open/.test(told) && !/Your loan is still open|Your loan now/.test(told), "without testnet the page does not know about the loan", told.slice(0, 500));
      chain.down = false;
      await page.waitForTimeout(quiet);
      await lend(page, "Your loan is still open");
      check(chain.sent.length === 3, "checking again reads the pool and sends nothing");
      await page.waitForTimeout(quiet);
      await lend(page, "Loan repaid");
      check(chain.sent.length === 4, "Repay again repays once");
      await page.close();
    })(),
  ]);
}

// Right after an answer a press can still be meant for the last action, so the button rests for a moment.
// It may ignore presses only while it looks like that.
async function restingButtons() {
  const looksActive = (page, selector) => page.waitForFunction(s => { const e = document.querySelector(s); return e && e.getAttribute("aria-disabled") !== "true"; }, selector, { timeout: openMs, polling: 20 });
  const pressNow = (page, selector) => page.evaluate(s => document.querySelector(s).click(), selector);
  await Promise.all([
    (async () => {
      const page = await open({ site: "desk" }), { chain } = page.control;
      await lend(page, "You borrowed");
      await looksActive(page, "#borrow .btn");
      await pressNow(page, "#borrow .btn");
      const told = await plain(page, "#borrow .pick h3");
      check(/Repaying/.test(told), "Repay takes the first press after it looks active", told);
      if (/Repaying/.test(told)) await has(page, "#borrow .pick", "Loan repaid");
      check(chain.sent.filter(t => t.name === "submit").length === 2, "and repays once");
      await page.close();
    })(),
    ...[[".band .btn", "the attack"], ["#next", "the other attack"]].map(async ([selector, name]) => {
      const page = await open({ site: "desk", state: "result" });
      // Choosing the other story draws the form again. It must not wake the button.
      if (selector !== "#next") await page.locator("[name=lie][value=fall]").evaluate(e => e.click());
      await looksActive(page, selector);
      await pressNow(page, selector);
      const told = await plain(page, ".band");
      check(/Step \d of 3/.test(told), `the button of ${name} takes the first press after it looks active`, told.slice(0, 200));
      await page.close();
    }),
  ]);
}

// The heights of the page before the test of a pool was added. It must not grow beyond them.
const before = { 1440: 3300, 1024: 3978, 390: 6213 };
async function poolTest() {
  const wide = await open({ site: "real", state: "before", width: 1440, height: 900 });
  const text = await plain(wide, "#test"), ends = await wide.locator("#february .feb").evaluate(e => e.getBoundingClientRect().bottom);
  check(/^Your pool has a price limit\. So did the one that lost \$10 million\. .*Test this pool .*False price stored once Refused .*Stored again, five minutes later Lent 1,000,197 USDC and 61\.2 million XLM/.test(text) && ends <= 900, "the field and February's result stand on the first screen at 1440x900", `${ends} ${text.slice(0, 200)}`);
  check(await wide.locator("#february .bad a").evaluateAll(all => all.map(a => a.href.slice(-64))).then(h => h.join() === saved.loans.join()), "both loans are linked");
  check(/Which source we made false The market price, the one price it read\. The market price, in both feeds\. The published value stays right.* February's false price .*stored twice Lent \$10 million\. .*Both prices false at once.* What still gets through Both prices stand still while the token falls by 30% Not part of this test Lends \$946,890\. .*Pays after 103 days.*lifted for 50 minutes Not part of this test Lends \$946,890\. .* What it costs .*Closed for 2 hours.*Closed after 30 minutes/.test(await plain(wide, "#beside")), "our contract: February, then what gets through, then what it costs", await plain(wide, "#beside"));
  check(!/vulnerable|\bsafe\b|drained/i.test(await plain(wide, "#test") + await plain(wide, "#compare")), "no verdict on a pool");
  await wide.locator("#february .btn").click();
  await has(wide, "#february", "Run in your browser just now");
  await wide.locator("#compare .btn").click();
  await has(wide, "#compare", "Run in your browser just now");
  await wide.close();
  await Promise.all(Object.entries(before).map(async ([width, most]) => {
    const page = await open({ site: "real", state: "before", folded: true, width: Number(width), height: width === "390" ? 844 : 900 });
    const high = await page.evaluate(() => document.documentElement.scrollHeight), button = await page.locator(".field .btn").evaluate(e => e.getBoundingClientRect().bottom);
    check(high <= most, `the page is not longer than before at ${width} wide`, `${high} of ${most}`);
    check(button <= (width === "390" ? 844 : 900), `the field and its button stand on the first screen at ${width} wide`, String(button));
    await page.close();
  }));

  const ten = await open({ site: "desk", state: "pool-ten" }), rows = ten.locator("#pool-result .first tbody tr");
  const all = await plain(ten, "#pool-result"), today = all.indexOf("This pool refuses every new loan today: it is frozen."), limit = all.indexOf("Limit 10% a step, read from the price contract");
  check(await rows.count() === 10 && today > 0 && limit > today && /No limit found/.test(all), "ten tokens each have a row, below the pool's state today", all.slice(0, 300));
  check(await ten.locator("#compare select option").count() === 10, "each of them can stand beside our contract");
  const unchecked = await plain(ten, "#beside");
  check(/We have not checked that this token has both prices\. Without both, our contract does not help\./.test(unchecked) && !/covered\. Lends \$948,133|Pays after|946,890/.test(unchecked) && await ten.locator("#beside tbody:not(:first-of-type) td:last-child").evaluateAll(all => all.every(e => !e.textContent)), "XLM has none of our results beside it", unchecked);
  await ten.locator("#compare select").selectOption("6");
  check(/covered\. Lends \$948,133/.test(await plain(ten, "#beside")) && /converts pesos: there our rule for a fall must not be used/.test(await plain(ten, "#beside")), "CETES has them with its warning");
  await ten.locator("#compare select").selectOption("5");
  check(/100× stored twice Lends \$20,284\./.test(await plain(ten, "#beside")), "the chosen token's results stand there", await plain(ten, "#beside"));
  await ten.locator(".field .btn").click();
  await has(ten, "#pool-says", "Done in");
  check(await rows.count() === 10 && await ten.evaluate(() => window.workers.started) === 2, "the test runs again");
  await ten.close();

  const wrong = await open({ site: "desk", state: "pool-wrong" });
  check(await focused(wrong, "#pool") && await wrong.evaluate(() => window.workers.started) === 0, "a wrong address is answered without a read", await plain(wrong, "#pool-says"));
  await wrong.locator("#pool").fill("C");
  check(!await wrong.locator("#pool-says.wrong").count(), "and the answer goes when somebody types");
  await wrong.close();
  const halted = await open({ site: "desk", state: "pool-stopped" });
  check(await halted.evaluate(() => window.workers.stopped) === 1 && /Not tested/.test(await plain(halted, "#pool-result")) && /Stopped/.test(await plain(halted, "#beside")) && /Run it again/.test(await plain(halted, ".field")), "Stop ends the test and keeps what was tested", await plain(halted, "#test"));
  await halted.close();
  const lost = await open({ site: "desk", state: "pool-server" });
  check(/did not answer\. Run the test again/.test(await plain(lost, "#pool-says")), "a server that does not answer is told");
  await lost.evaluate(all => { window.poolSays = all; }, messages.all);
  await lost.locator(".field .btn").click();
  await has(lost, "#pool-says", "Done in");
  check(await lost.locator("#pool-result .first tbody tr").count() === 10, "and the next try works");
  await lost.close();
}

async function deskAttack() {
  const page = await open({ site: "desk" }), { chain } = page.control, button = page.locator(".band .btn");
  const first = await plain(page, "#attack");
  const before = page.locator("[data-before] .tx"), hrefs = await before.evaluateAll(all => all.map(a => a.href.slice(-64)));
  check(/recorded 2\d Dec 2026: a false market price, 10\.00 .*Paid out 971,990 Price used: 10\.00\. .*recorded 2\d Dec 2026: a real fall to 0\.50, not published yet .*Paid out 105,400 Price used: 1\.0844\. The collateral is worth 60,000/.test(first) && !/recorded 2\d Dec 2026: [^:]*107/.test(first)
    && hrefs.join() === [record, fallRecord].map(r => r.attacks[0].hash).join() && await page.locator("#happened").isHidden(), "both recorded tries stand there before a press, with their own prices", first);
  check(/^Attack three pools yourself .*one trade of 0\.05 USTRY.*at 00:15 and 00:20 UTC.*oracle configuration, not Blend.s core contracts/.test(first) && await page.locator(".much :checked").inputValue() === "107.00", "the attack opens with the incident and its price");
  check(/Either price alone fails once: .* The pool that compares both refused both times\. After the fall it had no price, so an honest loan had to wait too/.test(first), "the claim and its cost stand there because both records show them");
  check(/1,900,000 dUSD against 120,000 dUSTRY, really worth 129,957\. That is 95% of the pool, the most it may lend/.test(first), "the request at 107 is what the pool may lend at most", await plain(page, "#ask"));
  await page.locator('.much [value="10.00"]').evaluate(e => e.click());
  check(/both prices false together, a false market price after a real fall that nobody recorded, or a false low price held for 2 hours\. All known limits/.test(first), "and so does what can still fool it");
  check(/971,990 dUSD against 120,000 dUSTRY, really worth 129,957\. That is the most this price allows/.test(await plain(page, "#ask")) && /1\.4% high/.test(first) && /9× real/.test(first), "the request follows the pool's settings", await plain(page, "#ask"));
  await page.locator(".band .own input").fill("0");
  await page.keyboard.press("Enter");
  check(/above 0, up to 1,000/.test(await plain(page, "#fp-error")) && !chain.friendbot && await focused(page, ".band .own input"), "a price outside the limits is refused before anything is sent");
  await page.locator(".band .own input").fill("2.5");
  await page.locator('.much [value="10.00"]').focus();
  await page.keyboard.press("ArrowLeft");
  check(await page.locator('.much [value="1.10"]').isChecked() && await page.locator(".band .own input").inputValue() === "", "the arrow keys choose a price and clear the typed one");
  await page.keyboard.press("ArrowRight");
  await page.locator("[name=lie][value=high]").focus();
  await page.keyboard.press("ArrowRight");
  check(await focused(page, "[name=lie][value=fall]") && await page.locator("[name=fp]").evaluateAll(all => all.map(e => e.value + e.checked)).then(t => t.join() === "0.80false,0.50true")
    && /105,400 dUSD against 120,000 dUSTRY, then worth 60,000\./.test(await plain(page, "#ask")), "the arrow keys choose the other story with its own prices, and the focus stays", await plain(page, "#ask"));
  await page.keyboard.press("ArrowLeft");
  check(await focused(page, "[name=lie][value=high]") && await page.locator('.much [value="107.00"]').isChecked(), "and back again");
  await page.locator('.much [value="10.00"]').evaluate(e => e.click());
  chain.mode = "ledger-waits";
  await button.focus();
  await page.keyboard.press("Enter");
  await has(page, ".band", "Step 3 of 3");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  check(await focused(page, ".band .btn"), "the focus stays on the button while it runs");
  check(await page.locator("#happened .tx").count() === 1 && /Waiting for the answer/.test(await plain(page, "#attack")), "the transaction is linked before its answer");
  // Somebody who keeps pressing in the moment the answer arrives.
  await page.evaluate(() => new MutationObserver((_, o) => {
    if (!/Try to drain/.test(document.querySelector(".band").textContent)) return;
    o.disconnect();
    for (let i = 0; i < 4; i++) document.querySelector(".band .btn").click();
    window.pressed = true;
  }).observe(document.querySelector(".band"), { childList: true, subtree: true }));
  chain.mode = "answers";
  await page.waitForFunction(() => window.pressed, null, { timeout: 20_000 });
  await has(page, "#attack .desk", "Your try.*Paid out");
  check(await page.locator("[data-before]").first().isHidden(), "an own try takes the place of the recorded ones");
  check(chain.sent.length === 1 && chain.friendbot === 1, "more presses while it runs and right after send nothing", `${chain.sent.length} sent`);
  check(await focused(page, ".band .btn"), "the focus is on the button when the answer comes");
  const cells = await page.locator('[data-cell="rest"]').allInnerTexts();
  check(/→ 1,028,010\s+Paid out 971,990/.test(cells[0]) && /Refused/.test(cells[1]) && /Refused[^]*Honest loan of 105,264: paid/.test(cells[2]), "one pool pays and two refuse", cells.join(" | ").replace(/\s+/g, " "));
  check(/Market price only: paid 971,990 dUSD.*Compares both: refused/.test(await page.locator('#attack > [role="status"]').textContent()), "the answer is announced");
  const seen = await page.evaluate(() => { const t = document.querySelector(".desk").getBoundingClientRect(); return [Math.round(t.bottom), innerHeight]; });
  check(seen[0] <= seen[1] || await page.evaluate(() => document.querySelector(".band").getBoundingClientRect().top < 80), "the answer is on the screen", seen.join(" of "));
  await page.waitForTimeout(quiet);
  await press(page, "#next");
  await has(page, "#attack .desk", "Your try: a real fall.*Paid out");
  check(chain.sent.length === 2 && await focused(page, ".band .btn") && /Now fake a high price/.test(await plain(page, "#next")), "the next attack starts with one press");
  const fell = (await page.locator('[data-cell="rest"]').allInnerTexts()).map(t => t.replace(/\s+/g, " "));
  check(/Refused/.test(fell[0]) && /Paid out 105,400/.test(fell[1]) && /Refused.*Honest loan of 48,600: paused/.test(fell[2]) && /would lose 45,400 dUSD.*The cost: new loans/.test(await plain(page, "#after")), "in a real fall only the pool with the old value loses", fell.join(" | "));

  // A minute later the page reads the desk again. What somebody types meanwhile stays.
  await page.locator(".band .own input").fill("3.");
  await page.clock.setFixedTime((states.now.now + 90) * 1000);
  await page.waitForTimeout(6000);
  check(await page.locator(".band .own input").inputValue() === "3." && await focused(page, ".band .own input"), "a new read leaves the typed price and the focus alone");
  await page.close();

  const late = await open({ site: "desk", state: "timeout" }), slow = late.control.chain;
  check(/may still go through\. Checking again sends nothing new/.test(await plain(late, ".band")) && await late.locator("#happened .tx").count() === 1, "a timeout offers to check the same transaction");
  slow.mode = "answers";
  await late.waitForTimeout(quiet);
  await press(late, ".band .btn");
  await has(late, "#attack .desk", "Your try.*Paid out");
  check(slow.sent.length === 1, "checking again finds the answer and sends nothing");
  await late.close();

  for (const [state, text] of [["unrestored", /too close to the published value just now.*Pick one further away/], ["old-attack", /too old for this attack\. Try again after the next copy/]]) {
    const refused = await open({ site: "desk", state });
    check(text.test(await plain(refused, "#fp-error")) && !refused.control.chain.sent.length, `a try that the contract cannot take back is told: ${state}`, await plain(refused, "#fp-error"));
    await refused.close();
  }
  const limited = await open({ site: "desk", state: "faucet-limit" });
  check(/limits how many accounts/.test(await plain(limited, "#fp-error")) && !limited.control.chain.sent.length && await limited.locator("[name=lie]").count() === 2, "a faucet limit is told, and the choice stays");
  await limited.close();
}

// The row under the button is about the visitor's own tries, also when one gets no answer.
async function ownResult() {
  const row = page => plain(page, ".yours"), rest = "Press the button and the answer at your price takes the place of the earlier tries below.";
  const none = `None yet. ${rest}`, lost = `No answer to your last try. ${rest}`;
  const page = await open({ site: "desk", state: "before" }), { chain } = page.control, before = await row(page);
  check(before === none, "before a press the visitor has no result", before);
  chain.mode = "faucet-limit";
  await press(page, ".band .btn");
  await has(page, "#fp-error", "limits how many accounts");
  const first = await row(page);
  check(first === lost, "a first try that fails is told as one without an answer", first);
  await page.close();
  const later = await open({ site: "desk", state: "result" }), own = later.locator(".yours");
  check(await own.isHidden(), "an answer takes the place of the row");
  later.control.chain.mode = "faucet-limit";
  await later.waitForTimeout(quiet);
  await press(later, ".band .btn");
  await has(later, "#fp-error", "limits how many accounts");
  const second = await row(later);
  check(second === lost && await own.isVisible(), "and so is a failure after a try that succeeded", second);
  await later.close();
}

async function alsoBuilt() {
  const page = await open({ site: "desk", state: "before" }), parts = page.locator("#also > details");
  check(await parts.count() === 4 && await page.locator("#also > details[open]").count() === 0, "the earlier parts are four closed lines");
  await page.locator("#also summary").first().click();
  await drawn(page);
  await page.setViewportSize({ width: 1000, height: 720 });
  await drawn(page);
  check(await page.locator("#assets .cards .card").count() === 3, "an opened part draws its chart");
  const own = await plain(page, ".deskguard");
  check(/^dUSTRY, the token of the loan above NORMAL Price for loans 1\.0830, market price copied 3 min ago\. All checks pass\. Only the desk's contract can write its feeds/i.test(own), "the desk's guard comes first", own);
  check(/anybody can write this price/.test(await plain(page, '.card:has([data-asset="tUSTRY"])')) && !/anybody can write/.test(await plain(page, '.card:has([data-asset="CETES"])')), "the open mock feeds are named, RedStone is not one of them");
  await page.evaluate(() => { location.hash = "#protocols"; });
  await page.waitForFunction(() => document.querySelector("#protocols").closest("details").open, null, { timeout: openMs });
  check(true, "a link into a part opens it");
  await page.close();
  const phone = await open({ site: "desk", width: 390, height: 844, folded: true }), steps = phone.locator("#replay .runs");
  const whole = await phone.evaluate(() => document.documentElement.scrollHeight);
  check(await steps.isHidden(), "a phone folds the recorded steps", `page of ${whole} px`);
  await phone.locator('nav [href="#evidence"]').click();
  await phone.locator('#evidence [href="#replay"]').click();
  await drawn(phone);
  check(await steps.isVisible() && await phone.locator(".fold").getAttribute("aria-expanded") === "true", "the link to the steps opens them");
  await phone.close();
}

async function deskPrices() {
  const page = await open({ site: "desk" }), text = await plain(page, "#prices");
  check(/1\.0830 .*1\.0844 .*0\.13%/.test(text) && /up to 3% below the published value, the comparing pool.s price stops at 0\.5% below it\. If it falls further, there is no price until it recovers or the fall has lasted 2 hours/.test(text) && /Our copy on testnet 3 min is the age of its market price, which counts for 30 minutes\. Its published value is 41 min old and counts for 4 days/.test(text), "the real prices, the rule and the age of the copy", text);
  await page.close();
  const off = await open({ site: "desk", state: "mainnet-down" }), told = await plain(off, "#prices");
  check(/main network is not answering.*last values we copied to testnet.*for 27 min more, then it stops/.test(told) && /1\.0830/.test(told), "without mainnet the copy stands in, with its limit", told);
  const fallen = await open({ site: "desk", state: "mainnet-down-fall" }), without = await plain(fallen, "#prices");
  check(/The comparing pool has no price now\./.test(without) && !/can lend/.test(without), "without mainnet and without a price the page promises no loans", without.slice(0, 400));
  await fallen.close();
  off.control.mainnetDown = false;
  await press(off, '#prices [data-act="again"]');
  await off.waitForFunction(() => !/not answering/.test(document.querySelector("#prices").textContent), null, { timeout: 10_000 }).catch(() => {});
  check(!/not answering/.test(await plain(off, "#prices")), "Read again reads mainnet without a reload");
  await off.close();
  const empty = await open({ site: "desk", state: "value-empty" }), says = await plain(empty, "#prices");
  check(/published value is empty on the main network right now.*holds no price for USTRY.*goes on with the last value we copied to testnet, 2 h/.test(says) && /1\.0830 4 min old/.test(says) && /It matched Etherfuse/.test(says) && /1\.0844 Empty on the main network\. Last copy, 2 h old/.test(says) && !/not answering/i.test(says),
    "an empty published value is told, beside the live market price", says);
  await lend(empty, "You borrowed");
  check(true, "and the loan still works on the copy");
  await empty.close();
}

// The picture for link previews, taken from the built page with the real networks: node scripts/render.mjs preview
async function preview() {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" });
  await page.goto(`${base}real/`);
  await page.waitForFunction(() => !/Reading/.test(document.querySelector("#prices").textContent) && !/Reading/.test(document.querySelector("#feed").textContent), null, { timeout: openMs });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: fileURLToPath(new URL("../public/preview.png", import.meta.url)) });
  await page.close();
}

// Pictures of every state for a look beside the concept: RENDER_SHOTS=<folder> node scripts/render.mjs shots
async function shots() {
  const folder = process.env.RENDER_SHOTS;
  await mkdir(folder, { recursive: true });
  await Promise.all([...Object.keys(deskStates).map(state => [state, { site: "desk", state }]), ["testnet-down", { site: "desk", live: "down" }], ["unavailable", { site: "three" }]].flatMap(([name, view]) =>
    [[1440, 900], [768, 1024], [390, 844], [320, 640]].map(async ([width, height]) => {
      const page = await open({ ...view, width, height });
      await page.evaluate(() => scrollTo(0, 0));
      await page.screenshot({ path: join(folder, `${name}-${width}.png`), clip: await page.evaluate(() => ({ x: 0, y: 0, width: innerWidth, height: document.querySelector("#replay").getBoundingClientRect().top + scrollY })), fullPage: true });
      await page.close();
    })));
}

async function resizing() {
  const page = await open({ query: "play=1", live: "live", motion: "no-preference" });
  for (let i = 0; i < 40; i++) {
    await page.setViewportSize({ width: [1440, 320, 980, 240, 761, 390][i % 6], height: 500 + (i % 5) * 90 });
    await page.waitForTimeout(40);
  }
  check(!errors.some(e => e.startsWith(page.label)), "resizing during play draws no invalid shape");
  await page.close();
}

try {
  const parts = { poolTest, threePools, firstScreen, fonts, replay, liveBoard, deskLoan, restingButtons, deskAttack, deskPrices, ownResult, alsoBuilt, resizing, contrast, layout };
  // Named parts only, for example: node scripts/render.mjs layout
  await Promise.all((process.argv.length > 2 ? process.argv.slice(2) : Object.keys(parts)).map(name => ({ ...parts, shots, preview })[name]()));
  check(!errors.length, "no console or page errors", errors.slice(0, 5).join(" | "));
  check(!outside.length, "no request leaves the page except to the RPC servers and the testnet faucet", outside.slice(0, 5).join(" "));
} finally {
  await browser.close();
  files.close();
  await Promise.all(folders.map(folder => rm(folder, { recursive: true })));
}
process.exitCode = failures ? 1 : 0;
