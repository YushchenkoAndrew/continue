import http from "node:http";
import { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import CheerioCrawler from "./CheerioCrawler";
import { DefaultCrawler } from "./DefaultCrawler";
import DocsCrawler from "./DocsCrawler";
import { parseRobots } from "./robots";

describe("robots.txt", () => {
  const policy = parseRobots(
    [
      "User-agent: other",
      "Disallow: /",
      "",
      "User-agent: *",
      "Disallow: /private/",
      "Allow: /private/open",
      "Disallow: /*.pdf$",
    ].join("\n"),
  );

  it.each([
    ["/docs/a", true],
    ["/private/x", false],
    ["/private/open/y", true],
    ["/files/a.pdf", false],
    ["/files/a.pdf?page=2", true],
  ])("%s allowed: %s", (path, allowed) => {
    expect(policy.isAllowed(path)).toBe(allowed);
  });

  it("uses the group for this crawler when there is one", () => {
    const own = parseRobots(
      "User-agent: *\nDisallow: /\n\nUser-agent: ContinueAgent\nDisallow: /no",
    );
    expect(own.isAllowed("/yes")).toBe(true);
    expect(own.isAllowed("/no")).toBe(false);
  });
});

describe("local documentation crawling", () => {
  let server: http.Server;
  let base: string;
  const seen: string[] = [];
  let robots = "";

  const page = (...links: string[]) =>
    `<html><body>${links.map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(req.url!);
      if (req.url === "/robots.txt") return res.end(robots);
      if (req.url === "/docs/") {
        return res.end(
          page("/docs/a", "/docs/secret", "https://elsewhere.example/x"),
        );
      }
      if (req.url === "/away/") {
        res.writeHead(302, {
          location: `http://localhost:${(server.address() as AddressInfo).port}/docs/a`,
        });
        return res.end();
      }
      if (req.url === "/many/") {
        return res.end(
          page(...Array.from({ length: 50 }, (_, i) => `/missing/${i}`)),
        );
      }
      if (req.url === "/docs/a") return res.end(page());
      res.statusCode = 404;
      res.end("no");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());
  afterEach(() => {
    seen.length = 0;
    robots = "";
    vi.restoreAllMocks();
  });

  async function crawl(path: string, max = 100) {
    const crawler = new CheerioCrawler(new URL(base + path), max, 3);
    const pages: string[] = [];
    for await (const p of crawler.crawl()) pages.push(p.path);
    return { pages, failure: crawler.failure };
  }

  it("reads the site's own pages and skips what robots.txt forbids", async () => {
    robots = "User-agent: *\nDisallow: /docs/secret";
    const { pages } = await crawl("/docs/");
    expect(pages).toEqual(["/docs/", "/docs/a"]);
    expect(seen).not.toContain("/docs/secret");
  });

  it("says why nothing was read", async () => {
    robots = "User-agent: *\nDisallow: /docs/";
    expect((await crawl("/docs/")).failure).toMatch(/robots\.txt/);
    robots = "";
    expect((await crawl("/nothing")).failure).toMatch(/HTTP 404/);
  });

  it("does not take pages from another host after a redirect", async () => {
    const { pages, failure } = await crawl("/away/");
    expect(pages).toEqual([]);
    expect(failure).toMatch(/redirects to another site/);
  });

  it("counts failed requests against the limit", async () => {
    await crawl("/many/", 10);
    expect(seen.filter((u) => u !== "/robots.txt")).toHaveLength(10);
  });

  const run = async (useLocalCrawling: boolean | undefined) => {
    const hosted = vi
      .spyOn(DefaultCrawler.prototype, "crawl")
      .mockResolvedValue([{ url: "u", path: "/hosted", content: "c" }]);
    const crawler = new DocsCrawler(
      { showToast: vi.fn() } as any,
      { experimental: {} } as any,
      1,
      5,
      useLocalCrawling,
    );
    vi.spyOn(crawler as any, "shouldUseChromium").mockReturnValue(false);
    const paths: string[] = [];
    for await (const p of crawler.crawl(new URL(base + "/docs/a"))) {
      paths.push(p.path);
    }
    return { hosted, paths };
  };

  it("crawls locally unless a docs site asks for the hosted crawler", async () => {
    const byDefault = await run(undefined);
    expect(byDefault.hosted).not.toHaveBeenCalled();
    expect(byDefault.paths).toEqual(["/docs/a"]);
    vi.restoreAllMocks();
    const optedIn = await run(false);
    expect(optedIn.hosted).toHaveBeenCalledOnce();
    expect(optedIn.paths).toEqual(["/hosted"]);
  });
});
