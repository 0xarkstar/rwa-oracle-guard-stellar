// Opens the built page in the system's Chrome or Chromium and measures it.
// Testnet is answered from test/fixtures, so the result does not depend on the network or the time of day.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { build } from "vite";
import { isAttack, testnet } from "../test/fixtures/attack.mjs";
import { answer, rpcUrl, states } from "../test/fixtures/states.mjs";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
if (!existsSync(join(root, "index.html"))) throw new Error("web/dist is missing. Run npm --prefix web run build");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/plain" };

// The built page opens on the three-pool run. Without a usable record of it the two-pool run opens the page,
// so that page is built here too.
const other = await mkdtemp(join(tmpdir(), "render-"));
await build({
  root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "warn", build: { outDir: other, emptyOutDir: true },
  plugins: [{
    name: "without-the-three-pool-run", enforce: "pre",
    transform: (code, id) => id.endsWith("/src/data/runs.ts") ? `${code}\nruns.splice(0, runs.length, ...runs.filter(r => r.run?.scenario !== "blend-nav"));` : undefined,
  }],
});
const sites = { three: root, two: other };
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
// Pages are measured side by side in one browser, a few at a time.
let free = Number(process.env.RENDER_PAGES) || Math.min(8, 2 * availableParallelism());
const waiting = [];
const take = () => free > 0 ? void free-- : new Promise(go => waiting.push(go));
const give = () => { const next = waiting.shift(); if (next) next(); else free++; };

async function open({ site = "two", query = "", live = "now", width = 1280, height = 720, motion = "reduce", rest = false, attack }) {
  await take();
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: motion });
  page.once("close", give);
  const name = `${site} pools, ${live} ?${query}`;
  // `attack` is how testnet treats a visitor's own transaction, see testnet() in test/fixtures/attack.mjs.
  const control = { live, testnet: attack && testnet((states[live] ?? states.now).now, attack.mode) };
  await page.clock.setFixedTime((states[live] ?? states.now).now * 1000);
  page.on("pageerror", e => errors.push(`${name}: ${e.message}`));
  page.on("console", m => {
    // A refused request is what the "down" state is for.
    if (m.type() === "error" && !/ERR_CONNECTION_REFUSED|status of 429/.test(m.text())) errors.push(`${name}: ${m.text()}`);
  });
  await page.route(url => !url.href.startsWith(base), async route => {
    const request = route.request();
    if (control.testnet && request.url().startsWith("https://friendbot.stellar.org/?addr=G")) {
      control.testnet.friendbot++;
      if (control.testnet.mode === "faucet-waits") return;
      return route.fulfill({ status: control.testnet.mode === "faucet-limit" ? 429 : 200, json: {}, headers: { "access-control-allow-origin": "*" } });
    }
    if (!request.url().startsWith(rpcUrl)) {
      outside.push(request.url());
      return route.abort();
    }
    if (control.live === "silent") return;
    if (control.live === "down") return route.abort("connectionrefused");
    const { id, method, params } = request.postDataJSON();
    const own = control.testnet && (method === "simulateTransaction" ? isAttack(params.transaction)
      : method === "getLedgerEntries" ? params.keys.length === 1 && params.keys[0].startsWith("AAAAAAAAAA") : !["getHealth", "getEvents"].includes(method));
    await route.fulfill({
      json: { jsonrpc: "2.0", id, result: own ? control.testnet.answer(method, params) : answer(states[control.live], method, params) },
      headers: { "access-control-allow-origin": "*" },
    });
  });
  await page.goto(`${base}${site}/?${query}`);
  await page.waitForSelector("html[data-ready]", { timeout: 10_000 });
  if (live !== "silent") await page.waitForFunction(() => document.querySelector("#feed").textContent !== "Reading testnet", null, { timeout: 10_000 });
  if (rest) await page.evaluate(() => document.querySelectorAll("details").forEach(e => { e.open = true; }));
  await page.evaluate(() => document.fonts.ready);
  await drawn(page);
  Object.assign(page, { control, label: name });
  if (attack) await type(page, attack.price, attack.until);
  return page;
}

// Types a price, sends it with Enter and waits for what `until` names in the section's form.
// The link appears before the transaction goes out, so "sent" also waits for the step after testnet's reply.
const until = (page, kind) => page.waitForFunction(k => k === "sent"
  ? document.querySelector(".after .tx") && /Sent, waiting for the ledger/.test(document.querySelector(".prog").textContent)
  : document.querySelector(".pick").dataset.kind === k,
  kind, { timeout: 20_000 });
async function type(page, price, kind = "answered") {
  await page.locator(".own input").fill(price);
  await page.locator(".own input").press("Enter");
  await until(page, kind);
}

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
  ...["10.00", "1.004", "1.01", "0.5", "0.00000000000001", "999.12345678901234"].map(price => ({ attack: { price } })),
  { attack: { price: "0", until: "pick" } },
  { attack: { price: "10", mode: "faucet-waits", until: "running" } }, { attack: { price: "10", mode: "ledger-waits", until: "sent" } },
  { attack: { price: "10", mode: "faucet-limit", until: "failed" } }, { attack: { price: "10", mode: "late", until: "failed" } },
];
const label = ({ site = "two", live = "now", query = "", rest, attack }) =>
  `${site} pools, ${live} ?${query}${rest ? " with all details open" : ""}${attack ? ` attacked with ${attack.price}, ${attack.mode ?? "answered"}` : ""}`;

async function layout() {
  const widths = [320, 360, 390, 430, 600, 760, 761, 820, 861, 981, 1024, 1064, 1280, 1440, 1536, 1620, 1680, 1728, 1920], found = [];
  await Promise.all(views.map(async view => {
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
          // On a phone the row names of the first screen are for screen readers only.
          if (e.closest(".vh, .skip, defs") || getComputedStyle(e).clipPath === "inset(50%)") continue;
          const box = e.getBoundingClientRect();
          if (box.width && (box.right > room + 0.5 || box.left < -0.5)) out.push(`${name(e)} ends at ${Math.round(box.right)}`);
          if (!(e instanceof SVGElement) && e.clientWidth && getComputedStyle(e).display !== "inline" && e.scrollWidth > e.clientWidth + 1) {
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
  }));
  check(!found.length, `no overflow, clipping or covered chart label in ${views.length * widths.length} renders`, found.slice(0, 25).map(f => "\n     " + f).join(""));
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

const bottoms = page => page.evaluate(() => [...document.querySelectorAll(".outs > *")].map(e => Math.round(e.getBoundingClientRect().bottom)));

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
    const terms = await page.locator(".thesis").innerText();
    check(["tUSTRY: ", "CETES: ", "NAV: "].every(t => terms.includes(t)), `${name} explains tUSTRY, CETES and NAV at the top`);
    const cards = await bottoms(page);
    check(cards.length === 3 && Math.max(...cards) <= 680, `${name} ends its cards 40 px above 720 at 1280 wide`, `${cards.join(" ")}, spare ${720 - Math.max(...cards)} px`);
    await page.close();
    const phone = await open({ query, width: 390, height: 844 });
    const bottom = await phone.locator(".outs .flow").nth(2).evaluate(e => Math.round(e.getBoundingClientRect().bottom));
    check(bottom <= 844, `${name} shows the third card's number on the first screen of a 390x844 phone`, String(bottom));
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
  const first = page.locator("#pools"), text = await clean(first);
  check(/^Two feeds agreed on a false price\. Only the issuer's value stopped the loan\./.test(text), "the three-pool run opens the page with its result");
  const rows = await Promise.all((await first.locator(".row").all()).map(async row => (await row.locator(":scope > div").allInnerTexts()).map(t => t.replace(/\s+/g, " "))));
  check(/Market feed 10\.00 Second feed not read Issuer's value not read/.test(rows[1][1]) && /Second feed 10\.00 Issuer's value not read/.test(rows[1][2])
    && /Second feed 10\.00 Issuer's value 1\.00/.test(rows[1][3]), "each pool names what its oracle reads", rows[1].join(" | "));
  check(/^10\.00 /.test(rows[2][1]) && /^10\.00 /.test(rows[2][2]) && /^none HALT$/.test(rows[2][3]), "the price at the loan is the one served then", rows[2].join(" | "));
  check(/^100 → 5 Paid out 95/.test(rows[4][1]) && /^100 → 5 Paid out 95/.test(rows[4][2]) && /^100 → 100 Refused, failed on chain/.test(rows[4][3]), "two pools paid out and the third refused", rows[4].join(" | "));
  check(["Staged by us", "All accounts are ours", "both feeds are mocks", "inside the token's market hours", "stops this price too", "thin-market check did not fire", "1 USD and 2 trades in 24 hours", "23.28 USD in 9 trades"].every(t => text.includes(t)), "the first screen says who staged it and when it holds");
  const folder = new URL("../../runs/", import.meta.url), name = (await readdir(folder)).filter(f => f.startsWith("blend-nav-")).sort().at(-1);
  const { summary } = JSON.parse(await readFile(new URL(name, folder), "utf8"));
  const links = await first.locator("a.tx").evaluateAll(all => all.map(a => a.href.split("/").at(-1)));
  check(links.join() === [...summary.pools.map(p => p.loan.transaction), summary.honestLoan.transaction].join(), "its four links are the loan requests and the honest loan of the record", links.map(l => l.slice(0, 8)).join(" "));
  const bottom = await first.evaluate(e => Math.round(e.getBoundingClientRect().bottom));
  check(bottom <= 720, "the first screen ends within 1280x720", String(bottom));
  const order = await page.evaluate(() => ["pools", "try", "replay", "assets"].map(id => document.getElementById(id).getBoundingClientRect().top));
  check(order.every((top, i) => !i || top > order[i - 1]), "Try the attack stands directly below it, then the replay");
  await first.locator('a[href="#try"]').click();
  await page.waitForFunction(() => Math.abs(document.querySelector("#try").getBoundingClientRect().top) < 120, null, { timeout: 5000 }).catch(() => {});
  check(await page.locator(".chips").evaluate(e => e.getBoundingClientRect().bottom < innerHeight), "its first button leads to the picker");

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

  const early = await open({ site: "three", query: "step=1" });
  check(await early.locator("#replay").evaluate(e => e.getBoundingClientRect().top < 120), "a link to a step opens at the replay");
  check(!/10\.00|halts|lend|refuse/.test(await early.locator("#replay .side").innerText()) && !(await early.locator(".plot .lab").allTextContents()).includes("Both feeds, 10.00"), "its first step does not tell the ending");
  await early.close();
  const phone = await open({ site: "three", width: 390, height: 844 });
  const ends = await phone.locator("#pools .end").evaluateAll(all => all.map(e => Math.round(e.getBoundingClientRect().bottom)));
  const buttons = await phone.locator("#pools .btn").evaluateAll(all => all.map(e => Math.round(e.getBoundingClientRect().bottom)));
  check(Math.max(...ends, ...buttons) <= 844, "a 390x844 phone shows all three pools and both buttons", [...ends, ...buttons].join(" "));
  await phone.close();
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
  check(await fallback.locator("#pools").isHidden() && /One pool paid out 95/.test(await fallback.locator(".rp-title").innerText()), "without a usable record the two-pool run opens the page");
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
  const recorded = records.flatMap(r => r.challenges).filter(c => c.transactions.commit);
  const down = await open({ live: "down" });
  check(await down.locator(".cards .card").count() === 0 && await down.locator(".ch").count() === recorded.length, "without a first answer there are no prices, and the records stay");
  await down.locator(".prev").click();
  check(await down.locator(".ctl span").innerText() === "Step 11 of 12", "the replay works without testnet");
  await down.close();
}

// Longer than the main button ignores presses after an answer.
const quiet = 1600;

// Somebody who keeps pressing, a little faster than once a second. The first press comes in the tick that draws the answer
// and the page's clock is moved on between presses, so a slow machine cannot put them outside the quiet time.
// Leaves what the cards said before the first press in window.answer.
const pressAtAnswer = page => page.evaluate(() => {
  const pick = document.querySelector(".pick");
  new MutationObserver((_, observer) => {
    if (pick.dataset.kind !== "answered") return;
    observer.disconnect();
    window.answer = [...document.querySelectorAll(".oracle")].map(e => e.innerText);
    const now = performance.now;
    let at = performance.now();
    performance.now = () => at;
    // Like Enter on the button, click() reaches the page as a click with detail 0.
    for (let i = 0; i < 4; i++, at += 900) document.activeElement.click();
    performance.now = now;
  }).observe(pick, { attributeFilter: ["data-kind"] });
});

async function tryAttack() {
  const page = await open({ attack: { price: "0", until: "pick" } }), fake = page.control.testnet;
  const main = page.locator(".try .main"), text = async selector => (await page.locator(selector).innerText()).replace(/\s+/g, " ");
  check(/above 0 and up to 1000 USD/.test(await text(".wrong")) && !fake.friendbot && await page.locator(".own input").evaluate(e => e === document.activeElement),
    "a price outside the limits is refused before anything is sent");

  const skips = /treat the market as always open and skip the thin-market check/, before = await text(".after");
  // Keyboard only, from the chips to the answer. The presses while it runs must not count.
  await page.locator('.chips [value="1.20"]').focus();
  await page.keyboard.press("ArrowRight");
  check(await main.innerText() === "Send 10.00 to both feeds", "the arrow keys choose a price");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  fake.mode = "ledger-waits";
  await page.keyboard.press("Enter");
  await until(page, "sent").catch(() => {});
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  const waits = await text(".prog");
  await pressAtAnswer(page);
  fake.mode = "answers";
  await page.waitForFunction(() => window.answer, null, { timeout: 20_000 });
  check(fake.sent.length === 1 && fake.friendbot === 1, "more presses while it runs send nothing", `${fake.sent.length} sent`);
  check(/Account funded .*One transaction Sent, waiting for the ledger/.test(waits), "the steps show what is under way", waits);
  const cards = await page.evaluate(() => window.answer);
  check((await page.locator(".oracle").allInnerTexts()).join() === cards.join() && fake.sent.length === 1, "presses right after the answer neither wipe it nor send again", `${fake.sent.length} sent`);
  check(/10\.00[^]*8\.10 USD/.test(cards[0]) && /10\.00\s+NORMAL[^]*8\.10 USD/.test(cards[1]) && /none\s+HALT[^]*900% above[^]*0\.00 USD/.test(cards[2]), "three oracles answer a price of 10");
  check(skips.test(before) && skips.test(await text(".after")) && /at most 81% of the value/.test(await text(".after")), "it names what its two guards leave out and the pools' limit", await text(".after"));
  check((await page.locator(".after .tx").getAttribute("href")).endsWith(fake.sent[0].hash), "the link is the visitor's own transaction");
  check(/Several feeds: Normal, price 10\.00.*Halt, no price/.test(await page.locator('.try [role="status"]').textContent()), "the answer is announced");
  check(await main.evaluate(e => e === document.activeElement), "the focus stays on the button");
  await page.locator('nav a[href="#agents"]').click();
  await page.clock.setFixedTime((states.now.now + 120) * 1000);
  await page.waitForTimeout(5500);
  await page.locator('nav a[href="#try"]').click();
  check((await page.locator(".oracle").allInnerTexts()).join() === cards.join(), "the answer stays after leaving the section and a new board");
  await main.focus();
  await page.waitForTimeout(quiet);
  await page.keyboard.press("Enter");
  check(await page.evaluate(() => document.activeElement.value) === "1.004" && fake.sent.length === 1, "another try starts at the price beside the issuer's and sends nothing yet");
  await page.locator(".own input").fill("1,004");
  await page.keyboard.press("Enter");
  check(/Use a point for decimals/.test(await text(".wrong")) && fake.sent.length === 1, "a price that can be read in two ways is refused with that reason");
  await page.locator(".own input").fill("0,5");
  check(await main.innerText() === "Send 0.50 to both feeds", "a comma that can only be the decimal sign is accepted");
  fake.mode = "faucet-waits";
  await page.keyboard.press("Enter");
  await until(page, "running");
  check(await main.evaluate(e => e === document.activeElement), "Enter in the price field moves the focus to the button");
  check(/^Funding, \d+ s$/.test(await main.innerText()) && !/sending/i.test(await text(".tg")), "while funding nothing says that it sends", await main.innerText());
  await page.close();

  const late = await open({ attack: { price: "10", mode: "late", until: "failed" } }), slow = late.control.testnet, again = late.locator(".try .main");
  check(await again.innerText() === "Check again" && await late.locator(".after .tx").count() === 1, "a timeout offers to check the same transaction");
  slow.mode = "ledger-waits";
  await late.waitForTimeout(quiet);
  await again.click();
  await late.waitForFunction(() => /still not confirmed/.test(document.querySelector(".after").textContent), null, { timeout: 10_000 });
  slow.mode = "answers";
  await late.waitForTimeout(quiet);
  await again.click();
  await until(late, "answered");
  check(slow.sent.length === 1, "checking again sends nothing and finds the answer", `${slow.sent.length} sent`);
  await late.close();

  const limit = await open({ attack: { price: "10", mode: "faucet-limit", until: "failed" } });
  check(/limits how many accounts/.test(await limit.locator(".after").innerText()) && await limit.locator(".try .main").innerText() === "Try again"
    && !limit.control.testnet.sent.length, "a faucet limit is told, with nothing sent");
  limit.control.testnet.mode = "answers";
  await limit.locator(".try .main").click();
  await until(limit, "answered").catch(() => {});
  check(limit.control.testnet.sent.length === 1, "Try again works at the first press after an error", `${limit.control.testnet.sent.length} sent`);
  await limit.close();

  const eager = await open({}), taken = eager.control.testnet = testnet(states.now.now), button = eager.locator(".try .main");
  // Five presses while testnet is still busy, four from the answer on.
  taken.mode = "ledger-waits";
  await button.focus();
  for (let i = 0; i < 5; i++) await eager.keyboard.press("Enter");
  await pressAtAnswer(eager);
  taken.mode = "answers";
  await eager.waitForFunction(() => window.answer, null, { timeout: 20_000 });
  check(await eager.locator(".pick").getAttribute("data-kind") === "answered" && taken.sent.length === 1, "nine rapid presses during a run send once and keep the answer", `${taken.sent.length} sent`);
  // The last of the four came 2.7 s after the answer by the page's clock.
  await eager.waitForTimeout(quiet + 2700);
  await button.click();
  await button.click();
  await until(eager, "answered").catch(() => {});
  check(taken.sent.length === 2 && taken.sent[1].price === 100_400_000_000_000n, "Send works at the first press after Try another price", `${taken.sent.length} sent`);
  await eager.close();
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
  const parts = { threePools, firstScreen, fonts, replay, liveBoard, tryAttack, resizing, contrast, layout };
  // Named parts only, for example: node scripts/render.mjs layout
  await Promise.all((process.argv.length > 2 ? process.argv.slice(2) : Object.keys(parts)).map(name => parts[name]()));
  check(!errors.length, "no console or page errors", errors.slice(0, 5).join(" | "));
  check(!outside.length, "no request leaves the page except to the testnet RPC and faucet", outside.slice(0, 5).join(" "));
} finally {
  await browser.close();
  files.close();
  await rm(other, { recursive: true });
}
process.exitCode = failures ? 1 : 0;
