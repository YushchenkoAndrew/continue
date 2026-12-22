// Runs the rendering benchmark in a real Chromium (Playwright) against the built page.
//
//   cd gui && npx vite build -c vite.bench.config.ts
//   node bench/run.mjs --label before --out bench-results/before.json
//
// Options: --sizes 2,10,40,100 (KB)  --types prose,markdownHeavy,...  --rates 10,20,40,80
//          --window 5 (seconds of streaming measured)  --batch 1|0 (50 ms ChunkBatcher, default 1)
//          --paint 1 (also trace paint/layerize; slower, adds tracing overhead to everything)
//          --chrome /path/to/chrome   (default: Playwright's Chromium or $CHROME_PATH)
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const name of ["playwright", "playwright-core"]) {
    try {
      return require(name);
    } catch {}
  }
  for (const dir of (process.env.NODE_PATH ?? "")
    .split(path.delimiter)
    .concat(["/opt/node22/lib/node_modules"])) {
    for (const name of ["playwright", "playwright-core"]) {
      try {
        return require(path.join(dir, name));
      } catch {}
    }
  }
  throw new Error("playwright is not installed (npm i -D playwright)");
}
const { chromium } = loadPlaywright();

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (acc, a, i, all) =>
        a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc,
      [],
    ),
);
const list = (v, d) =>
  (v ?? d)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
const sizes = list(args.sizes, "2,10,40,100").map(Number);
const types = list(
  args.types,
  "prose,markdownHeavy,bigCode,multiCode,tablesLists,mixed,thinking",
);
const rates = list(args.rates, "10,20,40,80").map(Number);
const windowSec = Number(args.window ?? 5);
const batch = (args.batch ?? "1") !== "0";
const intervalMs = Number(args.interval ?? 50); // ChunkBatcher interval (ms)
const paint = args.paint === "1";
const label = args.label ?? "run";
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", args.dist ?? "dist-bench");
const out = path.resolve(args.out ?? `bench-results/${label}.json`);

const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  const f = path.join(dist, p);
  if (
    !f.startsWith(dist) ||
    !fs.existsSync(f) ||
    fs.statSync(f).isDirectory()
  ) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(f)] ?? "application/octet-stream",
  });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({
  executablePath: args.chrome ?? process.env.CHROME_PATH ?? undefined,
  args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
});

function sumTrace(events, t0, t1) {
  // main-thread paint-related work inside [t0, t1] (microseconds on the trace clock)
  const mainTids = new Set();
  for (const e of events)
    if (
      e.ph === "M" &&
      e.name === "thread_name" &&
      e.args?.name === "CrRendererMain"
    )
      mainTids.add(`${e.pid}:${e.tid}`);
  const acc = {
    paintMs: 0,
    prePaintMs: 0,
    layerizeMs: 0,
    layoutMs: 0,
    styleMs: 0,
  };
  const key = {
    Paint: "paintMs",
    PrePaint: "prePaintMs",
    Layerize: "layerizeMs",
    Layout: "layoutMs",
    UpdateLayoutTree: "styleMs",
  };
  for (const e of events) {
    if (e.ph !== "X" || !key[e.name] || !mainTids.has(`${e.pid}:${e.tid}`))
      continue;
    if (e.ts < t0 || e.ts > t1) continue;
    acc[key[e.name]] += (e.dur ?? 0) / 1000;
  }
  return acc;
}

async function runCondition(cfg, fn = "run") {
  const context = await browser.newContext({
    viewport: { width: 450, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const snaps = {};
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((m) => [
        m.name,
        m.value,
      ]),
    );
  await page.exposeFunction("__snap", async (name) => {
    snaps[name] = await metrics();
  });
  page.on("pageerror", (e) => console.error("pageerror", e.message));
  await page.goto(url);
  await page.waitForFunction("globalThis.__benchReady === true", null, {
    timeout: 60000,
  });
  // warm up (JIT, lowlight languages, styled-components) with a short stream that is not recorded
  await page.evaluate(
    (c) =>
      globalThis.__bench.run({
        ...c,
        bytes: 3000,
        windowSec: 1,
        tokensPerSec: 40,
        type: "mixed",
      }),
    cfg,
  );
  if (paint)
    await browser.startTracing(page, {
      categories: ["devtools.timeline", "blink.user_timing"],
    });
  const result = await page.evaluate(
    ([c, f]) => globalThis.__bench[f](c),
    [cfg, fn],
  );
  let trace = null;
  if (paint) {
    const buf = await browser.stopTracing();
    const events =
      JSON.parse(buf.toString()).traceEvents ?? JSON.parse(buf.toString());
    const mark = (n) => events.find((e) => e.name === n && e.ph === "R")?.ts;
    const ws = mark("win-start"),
      we = mark("win-end"),
      fs0 = mark("fin-start"),
      fe = mark("fin-end");
    trace = {
      window: ws && we ? sumTrace(events, ws, we) : null,
      final: fs0 && fe ? sumTrace(events, fs0, fe) : null,
    };
  }
  await context.close();
  const d = (k) => ((snaps.end?.[k] ?? 0) - (snaps.start?.[k] ?? 0)) * 1000;
  return {
    ...result,
    browser: {
      scriptMs: d("ScriptDuration"),
      layoutMs: d("LayoutDuration"),
      styleMs: d("RecalcStyleDuration"),
      taskMs: d("TaskDuration"),
      layoutCount: d("LayoutCount") / 1000,
      styleCount: d("RecalcStyleCount") / 1000,
    },
    trace,
  };
}

if (args.stages === "1") {
  // cost of each Markdown pipeline stage for one whole document, per type and size
  const context = await browser.newContext({
    viewport: { width: 450, height: 900 },
  });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction("globalThis.__benchReady === true", null, {
    timeout: 60000,
  });
  const res = [];
  for (const bytes of sizes.map((k) => k * 1024)) {
    for (const type of types.filter((t) => t !== "thinking")) {
      const r = await page.evaluate(
        ([t, b]) => globalThis.__bench.stagesFor(t, b),
        [type, bytes],
      );
      res.push({ type, bytes, ...r });
      console.log(
        `stages ${type} ${bytes >> 10}KB: ` +
          Object.entries(r)
            .map(([k, v]) => `${k}=${typeof v === "number" ? v.toFixed(1) : v}`)
            .join(" "),
      );
    }
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(
    out,
    JSON.stringify({ label, chrome: browser.version(), stages: res }, null, 1),
  );
  await browser.close();
  server.close();
  process.exit(0);
}

const replayMode = args.replay === "1";
const rows = [];
const total = sizes.length * types.length * rates.length;
let n = 0;
for (const bytes of sizes.map((k) => k * 1024)) {
  for (const type of types) {
    for (const tokensPerSec of rates) {
      n++;
      const cfg = {
        type,
        bytes,
        tokensPerSec,
        windowSec,
        batch,
        intervalMs,
        seed: 1,
      };
      const t = Date.now();
      try {
        if (replayMode) {
          // the whole stream once per (type, size): total cost, and the DOM before/after finish
          if (tokensPerSec !== rates[0]) continue;
          const r = await runCondition({ ...cfg, tokensPerSec: 0 }, "replay");
          const dir = `${out}.html`;
          fs.mkdirSync(dir, { recursive: true });
          const stem = `${type}_${bytes >> 10}KB`;
          fs.writeFileSync(`${dir}/${stem}.during.html`, r.htmlDuring);
          fs.writeFileSync(`${dir}/${stem}.final.html`, r.htmlFinal);
          fs.writeFileSync(`${dir}/${stem}.during.txt`, r.textDuring);
          fs.writeFileSync(`${dir}/${stem}.final.txt`, r.textFinal);
          (delete r.htmlDuring,
            delete r.htmlFinal,
            delete r.textDuring,
            delete r.textFinal);
          console.log(
            `[${n}/${total}] ${label} replay ${type} ${bytes >> 10}KB: stream ${(r.streamMs / 1000).toFixed(2)}s, markdown ${r.during.md.parses} parses ${r.during.md.ms.toFixed(0)}ms, commits ${r.during.profiler.commits}, long ${r.during.longTasks.length}, final ${r.finalRenderMs.toFixed(0)}ms`,
          );
          rows.push(r);
          fs.writeFileSync(
            out,
            JSON.stringify(
              { label, replay: true, chrome: browser.version(), rows },
              null,
              1,
            ),
          );
          continue;
        }
        const r = await runCondition(cfg);
        const s = r.duringStream;
        console.log(
          `[${n}/${total}] ${label} ${type} ${bytes >> 10}KB @${tokensPerSec}/s: redux ${s.redux.updates}, markdown ${s.md.parses} parses ${s.md.ms.toFixed(0)}ms, commits ${s.profiler.commits}, react ${s.profiler.actualMs.toFixed(0)}ms, script ${r.browser.scriptMs.toFixed(0)}ms, long ${s.longTasks.length}, final ${r.finalRenderMs.toFixed(0)}ms (${((Date.now() - t) / 1000).toFixed(0)}s)`,
        );
        rows.push(r);
      } catch (e) {
        console.error(`[${n}/${total}] FAILED`, JSON.stringify(cfg), e.message);
        rows.push({ cfg, error: String(e.message) });
      }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(
        out,
        JSON.stringify(
          { label, windowSec, batch, paint, chrome: browser.version(), rows },
          null,
          1,
        ),
      );
    }
  }
}
await browser.close();
server.close();
