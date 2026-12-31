/**
 * Pages that were read, for as long as the window is open: the same page is not loaded twice within
 * half an hour. What is kept is text; scripts of a page are never run.
 */
import { createHash } from "node:crypto";

import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { NodeHtmlMarkdown } from "node-html-markdown";

import type { ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { coreStats } from "../../util/coreStats";
import { sameAddress } from "./address";
import { assertPublicHttpUrl, UnsafeUrlError } from "./webSafety";

export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 4;
const FRESH_MS = 30 * 60_000;
const KEPT = 60;
const AGENT = "Mozilla/5.0 (compatible; ContinueAgent/1.0)";

export interface Heading {
  level: number;
  title: string;
  /** Place in the text. */
  at: number;
}
export interface Page {
  id: string;
  url: string;
  title: string;
  text: string;
  headings: Heading[];
  links: { text: string; url: string }[];
  /** As the page or the server says it, never guessed. */
  date?: { day: string; by: string };
  at: number;
  /** The page is longer than what was loaded. */
  cut?: boolean;
  /** Where the URL led to, if somewhere else. */
  from?: string;
}

export const sameUrl = sameAddress;
/** Short, and the same for a page whenever it is found. */
export const sourceId = (url: string) =>
  `S${BigInt(
    `0x${createHash("sha256").update(sameUrl(url)).digest("hex").slice(0, 10)}`,
  )
    .toString(36)
    .padStart(4, "0")
    .slice(-4)}`;

const pages = new Map<string, Page>();
interface Load {
  job: Promise<Page>;
  /** Of the load itself. A caller that is stopped only leaves; the last one to leave ends it. */
  stop: AbortController;
  waiting: number;
}
const loading = new Map<string, Load>();
const stops = new Map<string, AbortController>();

export const forgetPages = () => pages.clear();
export const cancelWeb = (toolCallId: string) => stops.get(toolCallId)?.abort();

/** With a way to stop it by the id of the call. */
export async function stoppable<T>(
  toolCallId: string | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  if (toolCallId) stops.set(toolCallId, stop);
  try {
    return await run(stop.signal);
  } catch (e) {
    if (stop.signal.aborted)
      throw new ContinueError(ContinueErrorReason.Cancelled, "Cancelled.");
    throw e;
  } finally {
    if (toolCallId) stops.delete(toolCallId);
  }
}

export async function withTimeout<T>(
  ms: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    ctrl.abort();
  }, ms);
  const stop = () => ctrl.abort();
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  try {
    return await Promise.race([
      run(ctrl.signal),
      new Promise<never>((_, reject) => {
        const no = () => reject(new Error("aborted"));
        if (ctrl.signal.aborted) no();
        else ctrl.signal.addEventListener("abort", no);
      }),
    ]);
  } catch (e) {
    if (late)
      throw new ContinueError(
        ContinueErrorReason.TimedOut,
        `Timed out after ${ms / 1000}s.`,
      );
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** As much of an answer as is used; the rest is not waited for. */
export async function bodyOf(
  resp: any,
): Promise<{ text: string; cut: boolean }> {
  const charset = /charset="?([\w-]+)/i.exec(
    resp.headers?.get?.("content-type") ?? "",
  )?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset ?? "utf-8");
  } catch {
    decoder = new TextDecoder();
  }
  if (!resp.body?.[Symbol.asyncIterator]) {
    const text: string = await resp.text();
    return { text: text.slice(0, MAX_BYTES), cut: text.length > MAX_BYTES };
  }
  let text = "";
  for await (const chunk of resp.body) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_BYTES)
      return { text: text.slice(0, MAX_BYTES), cut: true };
  }
  return { text: text + decoder.decode(), cut: false };
}

const refused = (message: string) =>
  new ContinueError(ContinueErrorReason.Unspecified, message);

const HTTP: [when: (s: number) => boolean, what: string][] = [
  [
    (s) => s === 404 || s === 410,
    "There is no such page. Do not guess another address: search for it, or open the start page of the documentation with show=links.",
  ],
  [
    (s) => s === 401 || s === 403 || s === 451,
    "The site does not let programs read this page, or it needs an account. Use another source.",
  ],
  [(s) => s === 429, "Too many requests to this site. Use another source."],
  [
    (s) => s >= 500,
    "The site has a problem at the moment. Use another source.",
  ],
];

async function request(
  rawUrl: string,
  extras: Pick<ToolExtras, "fetch">,
  signal: AbortSignal | undefined,
): Promise<{ resp: Response; url: URL }> {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let url: URL;
    try {
      // again for every place that one is sent to
      url = await assertPublicHttpUrl(current);
    } catch (e) {
      if (e instanceof UnsafeUrlError)
        throw refused(`${e.message} Only public http(s) pages can be read.`);
      throw e;
    }
    const resp = await withTimeout<Response>(FETCH_TIMEOUT_MS, signal, (s) =>
      (extras.fetch as any)(url, {
        redirect: "manual",
        headers: {
          "User-Agent": AGENT,
          Accept:
            "text/html,text/plain,application/json,text/markdown;q=0.9,*/*;q=0.1",
        },
        signal: s,
      }).catch((e: unknown) => {
        if (s.aborted) throw e;
        throw refused(
          `${url.host} could not be reached (${e instanceof Error ? e.message.slice(0, 120) : "network error"}). Use another source.`,
        );
      }),
    );
    const to = resp.headers.get("location");
    if (resp.status >= 300 && resp.status < 400 && to) {
      current = new URL(to, url).toString();
      continue;
    }
    return { resp, url };
  }
  throw refused("The address leads from one place to the next without an end.");
}

export async function readPage(
  rawUrl: string,
  extras: Pick<ToolExtras, "fetch">,
  signal?: AbortSignal,
): Promise<Page> {
  const key = sameUrl(rawUrl);
  const known = pages.get(key);
  const fresh = known && Date.now() - known.at < FRESH_MS;
  coreStats.cache("web pages", !!fresh || loading.has(key));
  if (fresh) return known;
  let now = loading.get(key);
  if (!now) {
    const stop = new AbortController();
    const mine: Load = {
      stop,
      waiting: 0,
      job: load(rawUrl, extras, stop.signal)
        .then((page) => keep(key, page))
        .finally(() => {
          if (loading.get(key) === mine) loading.delete(key);
        }),
    };
    // the last one may have left by the time it fails
    mine.job.catch(() => {});
    loading.set(key, (now = mine));
  }
  const { job, stop } = now;
  now.waiting++;
  let left: (() => void) | undefined;
  try {
    return await Promise.race([
      job,
      new Promise<never>((_, reject) => {
        left = () => reject(new Error("aborted"));
        if (signal?.aborted) left();
        else signal?.addEventListener("abort", left, { once: true });
      }),
    ]);
  } finally {
    if (left) signal?.removeEventListener("abort", left);
    if (--now.waiting === 0) {
      // nobody is to join a load that is being given up
      if (loading.get(key) === now) loading.delete(key);
      stop.abort();
    }
  }
}

function keep(key: string, page: Page): Page {
  pages.delete(key);
  pages.set(key, page);
  pages.set(sameUrl(page.url), page);
  for (const k of pages.keys()) {
    if (pages.size <= KEPT) break;
    pages.delete(k);
  }
  return page;
}

async function load(
  rawUrl: string,
  extras: Pick<ToolExtras, "fetch">,
  signal: AbortSignal | undefined,
): Promise<Page> {
  const { resp, url } = await request(rawUrl, extras, signal);
  if (!resp.ok)
    throw refused(
      `HTTP ${resp.status} for ${url}. ${HTTP.find(([when]) => when(resp.status))?.[1] ?? "Do not repeat it."}`,
    );
  const type = (resp.headers.get("content-type") ?? "").toLowerCase();
  const length = Number(resp.headers.get("content-length") ?? 0);
  if (length > MAX_BYTES * 2)
    throw refused(
      `${url} is too large to read (${(length / 1e6).toFixed(0)} MB).`,
    );
  if (type && !/(text\/|json|xml|javascript)/.test(type))
    throw refused(
      `${url} is ${type.split(";")[0]}, which cannot be read as text. Look for an HTML version.`,
    );
  const { text: raw, cut } = await withTimeout(FETCH_TIMEOUT_MS, signal, () =>
    bodyOf(resp),
  );
  const page: Page = {
    id: sourceId(url.toString()),
    url: url.toString(),
    title: url.pathname,
    text: raw,
    headings: [],
    links: [],
    at: Date.now(),
    ...(cut && { cut }),
    ...(sameUrl(rawUrl) !== sameUrl(url.toString()) && { from: rawUrl }),
  };
  if (type.includes("html") || /^\s*<(!doctype|html)/i.test(raw))
    Object.assign(page, fromHtml(raw, url));
  page.text = page.text.replace(/\n{3,}/g, "\n\n").trim();
  if (!page.text)
    throw refused(
      `${url} has no text without running its scripts. Use another source.`,
    );
  page.headings = headingsOf(page.text);
  const modified = resp.headers.get("last-modified");
  if (!page.date && modified && !Number.isNaN(Date.parse(modified)))
    page.date = {
      day: new Date(modified).toISOString().slice(0, 10),
      by: "the server",
    };
  return page;
}

function fromHtml(raw: string, url: URL): Partial<Page> {
  // without runScripts nothing of the page is executed or loaded
  const dom = new JSDOM(raw, { url: url.toString() });
  const { document } = dom.window;
  try {
    const date = dateOf(document);
    const own =
      document.title?.replace(/\s+/g, " ").trim() ||
      document.querySelector("h1")?.textContent?.trim();
    const main = document.querySelector("main, article, [role=main]");
    const whole = (main ?? document.body)?.textContent?.length ?? 0;
    const html = main?.innerHTML ?? document.body?.innerHTML ?? "";
    const links = linksOf((main ?? document.body) as Element | null, url);
    // it takes the document apart, so it is the last to have it
    const article = new Readability(document, { keepClasses: true }).parse();
    // it is made for articles, and leaves out half of some references
    const good = (article?.textContent?.length ?? 0) > whole * 0.5;
    const text = NodeHtmlMarkdown.translate(
      (good
        ? article?.content
        : html.replace(/<(script|style|nav)[\s\S]*?<\/\1>/gi, "")) || "",
    );
    return {
      title: own || article?.title || url.pathname,
      text,
      links,
      ...(date && { date }),
    };
  } finally {
    dom.window.close();
  }
}

function dateOf(document: Document): Page["date"] {
  const meta = (name: string) =>
    document
      .querySelector(
        `meta[property="${name}"], meta[name="${name}"], meta[itemprop="${name}"]`,
      )
      ?.getAttribute("content");
  const json = [
    ...document.querySelectorAll('script[type="application/ld+json"]'),
  ]
    .map((s) => s.textContent ?? "")
    .join("\n");
  const found: [string | null | undefined, string][] = [
    [
      meta("article:modified_time") ??
        meta("og:updated_time") ??
        meta("dateModified"),
      "changed, says the page",
    ],
    [
      /"dateModified"\s*:\s*"([^"]+)"/.exec(json)?.[1],
      "changed, says the page",
    ],
    [
      meta("article:published_time") ?? meta("datePublished") ?? meta("date"),
      "published, says the page",
    ],
    [
      /"datePublished"\s*:\s*"([^"]+)"/.exec(json)?.[1],
      "published, says the page",
    ],
    [
      document
        .querySelector("article time[datetime], main time[datetime]")
        ?.getAttribute("datetime"),
      "a date on the page",
    ],
  ];
  for (const [v, by] of found) {
    const t = v ? Date.parse(v) : NaN;
    if (!Number.isNaN(t))
      return { day: new Date(t).toISOString().slice(0, 10), by };
  }
  return undefined;
}

function linksOf(root: Element | null, base: URL): Page["links"] {
  const out = new Map<string, string>();
  for (const a of root?.querySelectorAll("a[href]") ?? []) {
    const text = a.textContent?.replace(/\s+/g, " ").trim() ?? "";
    try {
      const u = new URL(a.getAttribute("href")!, base);
      const same = sameUrl(u.toString()) === sameUrl(base.toString());
      if (
        /^https?:$/.test(u.protocol) &&
        !same &&
        text &&
        !out.has(u.toString())
      )
        out.set(u.toString(), text.slice(0, 100));
    } catch {
      // no address
    }
  }
  return [...out].map(([url, text]) => ({ url, text }));
}

/** Headings of Markdown, apart from lines with # inside of code. */
export function headingsOf(text: string): Heading[] {
  const out: Heading[] = [];
  let at = 0;
  let code = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    const m = code ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    const title = m?.[2]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`\\]|\[?#\]?$/g, "")
      .trim();
    if (m && title) out.push({ level: m[1].length, title, at });
    at += line.length + 1;
  }
  return out;
}

/** A part of the page: from its heading to the next one of the same rank. */
export function sectionOf(
  page: Page,
  wanted: string,
): { title: string; text: string; at: number } | undefined {
  const w = wanted
    .replace(/^#+\s*/, "")
    .trim()
    .toLowerCase();
  const i = [
    (t: string) => t === w,
    (t: string) => t.startsWith(w),
    (t: string) => t.includes(w),
  ]
    .map((is) => page.headings.findIndex((h) => is(h.title.toLowerCase())))
    .find((n) => n >= 0);
  if (i === undefined) return undefined;
  const h = page.headings[i];
  const end = page.headings.slice(i + 1).find((n) => n.level <= h.level);
  return {
    title: h.title,
    at: h.at,
    text: page.text.slice(h.at, end?.at).trim(),
  };
}

export const headingAt = (page: Page, at: number) =>
  page.headings.filter((h) => h.at <= at).at(-1)?.title;

export interface Passage {
  at: number;
  text: string;
  heading?: string;
}

/** Paragraphs, lists and pieces of code, each as a whole. */
export function passagesOf(page: Page): Passage[] {
  const out: Passage[] = [];
  let from = 0;
  let code = false;
  let at = 0;
  const push = (end: number) => {
    const text = page.text.slice(from, end).trim();
    if (text && !/^#{1,6}\s/.test(text)) {
      const heading = headingAt(page, from);
      out.push({ at: from, text, ...(heading && { heading }) });
    }
    from = end;
  };
  for (const line of page.text.split("\n")) {
    const fence = /^\s*(```|~~~)/.test(line);
    if (!code && (line.trim() === "" || /^#{1,6}\s/.test(line))) push(at);
    if (fence) code = !code;
    at += line.length + 1;
    if (!code && /^#{1,6}\s/.test(line)) push(at);
  }
  push(page.text.length);
  return out;
}

/** Pieces of code with the heading and the sentence in front of them. */
export function codeOf(
  page: Page,
): { heading?: string; before?: string; code: string }[] {
  const all = passagesOf(page);
  return all.flatMap((p, i) =>
    /(^|\n)\s*(```|~~~)/.test(p.text)
      ? [
          {
            ...(p.heading && { heading: p.heading }),
            ...(i > 0 &&
              !all[i - 1].text.includes("```") && {
                before: all[i - 1].text.slice(-200),
              }),
            code: p.text,
          },
        ]
      : [],
  );
}

const COMMON = new Set(
  "a an and are as at be been but by can could do does for from had has have how if in into is it its may more most must no not of on only or should so such than that the their then there these they this to use used using was were what when where which while who why will with would you your vs versus between about".split(
    " ",
  ),
);
/** The words that say what it is about. */
export const wordsOf = (text: string): string[] => [
  ...new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}_$@][\p{L}\p{N}_.$@/-]*/gu) ?? [])
      .map((w) => w.replace(/[.\-/]+$/, ""))
      .filter((w) => w.length > 1 && !COMMON.has(w)),
  ),
];
/** A word in any of its simple forms. */
const stem = (w: string) =>
  /^[a-z]{5,}$/.test(w) ? w.replace(/(ations?|ing|ed|es|s|ly)$/, "") : w;
export const hasWord = (text: string, word: string) =>
  text.includes(stem(word));

/** The passages that say most about it, best first. */
export function bestPassages(
  page: Page,
  about: string[],
  most: number,
): (Passage & { score: number })[] {
  const all = passagesOf(page);
  const lower = all.map((p) => `${p.heading ?? ""}\n${p.text}`.toLowerCase());
  const weight = new Map(
    about.map((w) => {
      const n = lower.filter((t) => hasWord(t, w)).length;
      return [w, n === 0 ? 0 : Math.log(1 + all.length / n)] as const;
    }),
  );
  return all
    .map((p, i) => ({
      ...p,
      score:
        about.reduce(
          (n, w) => n + (hasWord(lower[i], w) ? weight.get(w)! : 0),
          0,
        ) * (p.text.length < 40 ? 0.4 : 1),
    }))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, most);
}
