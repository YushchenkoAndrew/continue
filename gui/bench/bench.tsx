// @ts-nocheck  (benchmark page; not part of the extension bundle)
import { Profiler, useRef } from "react";
import { createRoot } from "react-dom/client";
import { Provider } from "react-redux";
import { ChunkBatcher } from "core/util/chunkBatcher";
import StepContainer from "../src/components/StepContainer";
import { IdeMessengerContext } from "../src/context/IdeMessenger";
import { MockIdeMessenger } from "../src/context/MockIdeMessenger";
import { VscThemeProvider } from "../src/context/VscTheme";
import { useAutoScroll } from "../src/pages/gui/useAutoScroll";
import { useAppSelector } from "../src/redux/hooks";
import {
  newSession,
  setActive,
  setInactive,
  streamUpdate,
} from "../src/redux/slices/sessionSlice";
import { setupStore } from "../src/redux/store";
import "../src/index.css";
import { makeMarkdown, tokenize } from "./corpus";

// ---- instrumentation -------------------------------------------------------------------------
// StyledMarkdownPreview reports every Markdown processing call through markdownProbe.
const md = { parses: 0, ms: 0, maxMs: 0, chars: 0 };
globalThis.__mdProbe = md;
async function patchUnified() {}

globalThis.__renderCounts = {};
const profiler = { commits: 0, actualMs: 0, maxMs: 0 };
const redux = { updates: 0, dispatchMs: 0, notifications: 0 };
const longTasks = [];
new PerformanceObserver((l) => {
  for (const e of l.getEntries())
    longTasks.push({ start: e.startTime, dur: e.duration });
}).observe({ entryTypes: ["longtask"] });

let lastMutation = 0;

// ---- page ------------------------------------------------------------------------------------
const ideMessenger = new MockIdeMessenger();
const store = setupStore({ ideMessenger });
store.subscribe(() => redux.notifications++);

function Harness() {
  const history = useAppSelector((s) => s.session.history);
  const ref = useRef(null);
  useAutoScroll(ref, history);
  return (
    <div ref={ref} id="chat" style={{ height: "100vh", overflowY: "scroll" }}>
      {history.map((item, i) =>
        item.message.role === "assistant" ? (
          <Profiler
            key={item.message.id}
            id="assistant"
            onRender={(_id, _phase, actual) => {
              profiler.commits++;
              profiler.actualMs += actual;
              profiler.maxMs = Math.max(profiler.maxMs, actual);
            }}
          >
            <StepContainer
              item={item}
              index={i}
              isLast={i === history.length - 1}
            />
          </Profiler>
        ) : (
          <div key={item.message.id} style={{ padding: 8 }}>
            question
          </div>
        ),
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <Provider store={store}>
    <IdeMessengerContext.Provider value={ideMessenger}>
      <VscThemeProvider>
        <Harness />
      </VscThemeProvider>
    </IdeMessengerContext.Provider>
  </Provider>,
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raf2 = () =>
  new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

async function settle(quietMs = 250, maxMs = 20000) {
  // wait until the DOM has not changed for quietMs
  const start = performance.now();
  while (performance.now() - start < maxMs) {
    await raf2();
    if (performance.now() - lastMutation > quietMs) return;
    await sleep(25);
  }
}

new MutationObserver(() => (lastMutation = performance.now())).observe(
  document.body,
  {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  },
);

function reset() {
  md.parses = 0;
  md.ms = 0;
  md.maxMs = 0;
  md.chars = 0;
  profiler.commits = 0;
  profiler.actualMs = 0;
  profiler.maxMs = 0;
  redux.updates = 0;
  redux.dispatchMs = 0;
  redux.notifications = 0;
  longTasks.length = 0;
  for (const k of Object.keys(globalThis.__renderCounts))
    delete globalThis.__renderCounts[k];
}

function startConversation() {
  store.dispatch(
    newSession({
      sessionId: "bench",
      title: "bench",
      workspaceDirectory: "",
      history: [
        {
          message: { role: "user", content: "question", id: "u1" },
          contextItems: [],
        },
        {
          message: { role: "assistant", content: "", id: "a1" },
          contextItems: [],
        },
      ],
    }),
  );
  store.dispatch(setActive());
}

function dispatchChunks(chunks) {
  const t = performance.now();
  store.dispatch(streamUpdate(chunks));
  redux.dispatchMs += performance.now() - t;
  redux.updates++;
}

/**
 * cfg: { type, bytes, tokensPerSec, windowSec, thinking: bool, batch: bool, seed }
 * The first part of the response is delivered at once (not measured), then `windowSec` of
 * streaming at `tokensPerSec` is measured, then the response is finished (setInactive) and the
 * time until the DOM settles is the "final rendering" time.
 */
async function run(cfg) {
  await patchUnified();
  const full = makeMarkdown(
    cfg.type === "thinking" ? "mixed" : cfg.type,
    cfg.bytes,
    cfg.seed ?? 1,
  );
  const think =
    cfg.type === "thinking"
      ? makeMarkdown("prose", Math.round(cfg.bytes * 0.4), 3)
      : "";
  const thinkTokens = tokenize(think);
  const tokens = tokenize(full);
  const windowTokens = Math.min(
    tokens.length,
    Math.round(cfg.tokensPerSec * cfg.windowSec),
  );
  // preload everything before the window, in one chunk (first thinking, then the answer)
  const preAnswer = tokens.slice(0, tokens.length - windowTokens).join("");
  const windowList = tokens.slice(tokens.length - windowTokens);

  startConversation();
  if (think) dispatchChunks([{ role: "thinking", content: think }]);
  if (preAnswer) dispatchChunks([{ role: "assistant", content: preAnswer }]);
  await settle();
  reset();

  await globalThis.__snap?.("start");
  performance.mark("win-start");
  const traceStartMark = performance.now();
  const batcher = cfg.batch
    ? new ChunkBatcher((batch) => dispatchChunks(batch), cfg.intervalMs ?? 50)
    : null;
  const t0 = performance.now();
  let i = 0;
  await new Promise((resolve) => {
    const tick = () => {
      const elapsed = (performance.now() - t0) / 1000;
      const due = Math.min(
        windowList.length,
        Math.floor(elapsed * cfg.tokensPerSec) + 1,
      );
      while (i < due) {
        const chunk = [{ role: "assistant", content: windowList[i++] }];
        if (batcher) batcher.push(chunk);
        else dispatchChunks(chunk);
      }
      if (i >= windowList.length) return resolve();
      setTimeout(tick, Math.max(1, (i / cfg.tokensPerSec - elapsed) * 1000));
    };
    tick();
  });
  batcher?.flush();
  const streamEnd = performance.now();
  performance.mark("win-end");
  await globalThis.__snap?.("end");
  const duringStream = {
    md: { ...md },
    profiler: { ...profiler },
    redux: { ...redux },
    renders: { ...globalThis.__renderCounts },
    longTasks: longTasks.map((x) => ({ ...x })),
  };

  const chatEl = document.getElementById("chat");
  const gapDuring =
    chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
  // finish: the response is complete
  const finishAt = performance.now();
  lastMutation = 0;
  store.dispatch(setInactive());
  await settle(400);
  const finalMs = Math.max(0, lastMutation - finishAt);
  performance.mark("fin-start", { startTime: finishAt });
  performance.mark("fin-end", { startTime: Math.max(finishAt, lastMutation) });
  const total = {
    md: { ...md },
    profiler: { ...profiler },
    redux: { ...redux },
    renders: { ...globalThis.__renderCounts },
    longTasks: longTasks.map((x) => ({ ...x })),
  };
  const el = document.getElementById("chat");
  const gapFinal = el.scrollHeight - el.scrollTop - el.clientHeight;
  return {
    cfg,
    // distance from the bottom of the chat in px; the view should stay pinned (0) while streaming
    scrollGap: { during: gapDuring, final: gapFinal },
    responseChars: full.length + think.length,
    windowTokens: windowTokens,
    streamMs: streamEnd - t0,
    duringStream,
    finalRenderMs: finalMs,
    total,
    domNodes: document.getElementsByTagName("*").length,
    finalTextLength: el.innerText.length,
    finalHtml: cfg.captureHtml ? el.innerHTML : undefined,
    traceStartMark,
  };
}

/**
 * The whole response, from the first token to the end, as fast as the main thread allows: tokens
 * are dispatched in random chunks of 1..maxChunk characters (seeded) and a frame is awaited every
 * `framesEvery` dispatches. Returns the wall time of the whole stream, the cost counters and the
 * DOM before and after the message is marked finished.
 */
async function replay(cfg) {
  const full = makeMarkdown(
    cfg.type === "thinking" ? "mixed" : cfg.type,
    cfg.bytes,
    cfg.seed ?? 1,
  );
  startConversation();
  await settle();
  reset();
  await globalThis.__snap?.("start");
  let seed = (cfg.seed ?? 1) * 2654435761;
  const rnd = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const maxChunk = cfg.maxChunk ?? 40;
  const t0 = performance.now();
  let pos = 0;
  let n = 0;
  while (pos < full.length) {
    const len = 1 + Math.floor(rnd() * maxChunk);
    dispatchChunks([
      { role: "assistant", content: full.slice(pos, pos + len) },
    ]);
    pos += len;
    if (++n % (cfg.framesEvery ?? 8) === 0) await raf2();
  }
  await settle(300);
  const streamMs = performance.now() - t0;
  await globalThis.__snap?.("end");
  const el = document.getElementById("chat");
  const during = {
    md: { ...md },
    profiler: { ...profiler },
    redux: { ...redux },
    longTasks: longTasks.map((x) => ({ ...x })),
  };
  const htmlDuring = el.innerHTML;
  const textDuring = el.innerText;
  const finishAt = performance.now();
  lastMutation = 0;
  store.dispatch(setInactive());
  await settle(400);
  return {
    cfg,
    responseChars: full.length,
    dispatches: n,
    streamMs,
    finalRenderMs: Math.max(0, lastMutation - finishAt),
    during,
    htmlDuring,
    htmlFinal: el.innerHTML,
    textDuring,
    textFinal: el.innerText,
    domNodes: document.getElementsByTagName("*").length,
  };
}

/** Cost of each stage of the Markdown pipeline for one document (ms, median of `reps`). */
async function stages(text, reps = 5) {
  const unified9 = (await import("react-remark/node_modules/unified/index.js"))
    .default;
  const remarkParse = (
    await import("react-remark/node_modules/remark-parse/index.js")
  ).default;
  const remarkRehype = (
    await import("react-remark/node_modules/remark-rehype/index.js")
  ).default;
  const rehypeReact = (await import("rehype-react")).default;
  const remarkMath = (await import("remark-math")).default;
  const rehypeKatex = (await import("rehype-katex")).default;
  const { remarkTables } =
    await import("../src/components/StyledMarkdownPreview/utils/remarkTables");
  const { rehypeHighlightPlugin } =
    await import("../src/components/StyledMarkdownPreview/rehypeHighlightPlugin");
  const React = await import("react");
  const hl = rehypeHighlightPlugin();
  const med = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
  const time = (f) => {
    const xs = [];
    for (let r = 0; r < reps + 1; r++) {
      const t = performance.now();
      f();
      xs.push(performance.now() - t);
    }
    return med(xs.slice(1));
  };
  const base = () =>
    unified9()
      .use(remarkParse)
      .use([remarkTables, [remarkMath, { singleDollarTextMath: false }]]);
  const out = {};
  out.parse = time(() => base().parse(text));
  const p2 = base().use(remarkRehype);
  out.parse_plus_remarkRehype = time(() => p2.runSync(p2.parse(text)));
  const p3 = base().use(remarkRehype).use([rehypeKatex]);
  out.plus_katex = time(() => p3.runSync(p3.parse(text)));
  const p4 = base().use(remarkRehype).use([rehypeKatex, hl]);
  out.plus_highlight = time(() => p4.runSync(p4.parse(text)));
  const p5 = base().use(remarkRehype).use([rehypeKatex, hl]).use(rehypeReact, {
    createElement: React.createElement,
    Fragment: React.Fragment,
  });
  out.plus_toReactElements = time(() => p5.processSync(text));
  out.chars = text.length;
  return out;
}

globalThis.__bench = {
  run,
  replay,
  stages,
  stagesFor: (type, bytes) => stages(makeMarkdown(type, bytes, 1)),
  store,
};
globalThis.__benchReady = true;
