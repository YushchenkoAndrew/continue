import { URL } from "node:url";

import * as cheerio from "cheerio";

import { PageData } from "./DocsCrawler";
import { fetchRobots } from "./robots";

const PARALLEL_REQUESTS = 8;
const REQUEST_TIMEOUT_MS = 20_000;

export default class CheerioCrawler {
  private readonly IGNORE_PATHS_ENDING_IN = [
    "favicon.ico",
    "robots.txt",
    ".rst.txt",
    "genindex",
    "py-modindex",
    "search.html",
    "search",
    "genindex.html",
    "changelog",
    "changelog.html",
  ];

  /** why the first unreadable page could not be read, for the message when nothing could */
  failure: string | undefined;

  constructor(
    private readonly startUrl: URL,
    private readonly maxRequestsPerCrawl: number,
    private readonly maxDepth: number,
  ) {}

  async *crawl(): AsyncGenerator<PageData> {
    let currentPageCount = 0;
    let requests = 0;
    this.failure = undefined;
    console.log(
      `[${
        (this.constructor as any).name
      }] Starting crawl from: ${this.startUrl} - Max Depth: ${this.maxDepth}`,
    );

    const { baseUrl, basePath } = this.splitUrl(this.startUrl);

    const robots = await fetchRobots(baseUrl);
    if (!robots.isAllowed(basePath)) {
      this.failure = `robots.txt of ${this.startUrl.host} does not allow crawling ${basePath}`;
      return;
    }

    let paths: { path: string; depth: number }[] = [
      { path: basePath, depth: 0 },
    ];

    let index = 0;

    // the limit counts requests made, not only pages kept, so a site of errors ends too
    while (index < paths.length && requests < this.maxRequestsPerCrawl) {
      const batch = paths.slice(
        index,
        index +
          Math.min(PARALLEL_REQUESTS, this.maxRequestsPerCrawl - requests),
      );
      requests += batch.length;

      try {
        const promises = batch.map(({ path, depth }) =>
          this.getLinksFromUrl(baseUrl, path).then((links) => ({
            links,
            path,
            depth,
          })),
        );

        const results = await Promise.all(promises);
        for (const {
          links: { html, links: linksArray },
          path,
          depth,
        } of results) {
          if (html !== "" && depth <= this.maxDepth) {
            yield { url: this.startUrl.toString(), path, content: html };
            currentPageCount++;
            if (currentPageCount >= this.maxRequestsPerCrawl) {
              console.log("Crawl completed - max requests reached");
              return;
            }
          }

          if (depth < this.maxDepth) {
            for (let link of linksArray) {
              if (
                robots.isAllowed(link) &&
                !paths.some((p) => p.path === link)
              ) {
                paths.push({ path: link, depth: depth + 1 });
              }
            }
          }
        }
      } catch (e) {
        console.debug("Error while crawling page: ", e);
      }

      index += batch.length;
    }

    console.log("Crawl completed");
  }

  private async getLinksFromUrl(url: string, path: string) {
    const baseUrl = new URL(url);
    const location = new URL(path, url);
    let response;

    try {
      response = await fetch(location.toString(), {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error: any) {
      this.failure ??= `${location}: ${error?.cause?.message ?? error?.message ?? error}`;
      if (
        error instanceof Error &&
        error.message.includes("maximum redirect")
      ) {
        console.error(
          `[${
            (this.constructor as any).name
          }] Maximum redirect reached for: ${location.toString()}`,
        );
        return { html: "", links: [] };
      }
      console.error(error);
      return { html: "", links: [] };
    }
    if (!response.ok) {
      this.failure ??= `${location}: HTTP ${response.status}`;
      return { html: "", links: [] };
    }
    // a redirect may lead anywhere; pages of another site are not taken
    if (response.url && new URL(response.url).hostname !== baseUrl.hostname) {
      this.failure ??= `${location} redirects to another site (${new URL(response.url).host})`;
      return { html: "", links: [] };
    }
    const html = await response.text();
    let links: string[] = [];

    if (url.includes("github.com")) {
      return { html, links };
    }

    const $ = cheerio.load(html);

    $("a").each((_: any, element: any) => {
      const href = $(element).attr("href");
      if (!href) {
        return;
      }

      const parsedUrl = new URL(href, location);
      if (parsedUrl.hostname === baseUrl.hostname) {
        links.push(parsedUrl.pathname);
      }
    });

    links = [...new Set(links)].filter((link) => {
      return (
        !link.includes("#") &&
        !this.IGNORE_PATHS_ENDING_IN.some((ending) => link.endsWith(ending))
      );
    });
    return { html, links };
  }

  private splitUrl(url: URL) {
    const baseUrl = new URL("/", url).href;
    const basePath = url.pathname;
    return { baseUrl, basePath };
  }
}
