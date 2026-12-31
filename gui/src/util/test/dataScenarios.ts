import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The tasks on data of Phase 8.4: what the user asks for, what there is to work with, and how one
 * sees from the outside whether the result is right. The scripted replay and the run with the real
 * model use the same ones.
 */
export { rowsOf, writeShop } from "core/database/testShop";

/** Visits of a year, with a gap, a day that stands out, and values that are no numbers. */
export function writeVisits(repo: string) {
  const lines = ["day,channel,visits,signups"];
  for (let d = 0; d < 180; d++) {
    const day = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10);
    if (day.startsWith("2026-04")) continue;
    for (const channel of ["web", "mail"]) {
      const visits =
        day === "2026-03-10" && channel === "web"
          ? 9000
          : (channel === "web" ? 200 : 80) + ((d * 7) % 30);
      lines.push(
        `${day},${channel},${d === 40 ? "n/a" : d === 50 ? "error" : visits},${Math.round((channel === "web" ? 200 : 80) / 20)}`,
      );
    }
  }
  fs.mkdirSync(path.join(repo, "data"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "data", "visits.csv"),
    `${lines.join("\n")}\n`,
  );
}

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title><meta property="article:modified_time" content="2026-06-01T00:00:00Z"></head><body><main><h1>${title}</h1><p>${"This page is about connection pools and how an application uses them. ".repeat(8)}</p>${body}</main></body></html>`;
const RESULTS: [string, string, string][] = [
  [
    "node-postgres: pg.Pool",
    "https://node-postgres.com/apis/pool",
    "max: the maximum number of clients the pool should contain",
  ],
  [
    "Pool sizing by somebody",
    "https://medium.com/@x/pool-size",
    "I always set the pool to 100",
  ],
  [
    "PostgreSQL: Connections",
    "https://www.postgresql.org/docs/16/runtime-config-connection.html",
    "max_connections, typically 100",
  ],
];
const PAGES: Record<string, string> = {
  [RESULTS[0][1]]: page(
    "pg.Pool",
    "<h2>new Pool</h2><p>max is the maximum number of clients the pool should contain; by default this is set to 10.</p>",
  ),
  [RESULTS[1][1]]: page(
    "Pool sizing",
    "<h2>Rule</h2><p>The default pool size is 100, so leave it.</p>",
  ),
  [RESULTS[2][1]]: page(
    "Connections and Authentication",
    "<h2>max_connections</h2><p>The default is typically 100 connections, but might be less.</p>",
  ),
};
/** A web of four pages. */
export const smallWeb = async (url: any) => {
  const u = String(url);
  const body = u.includes("duckduckgo")
    ? RESULTS.map(
        ([t, a, s]) =>
          `<div class="result"><a class="result__a" href="${a}">${t}</a><a class="result__snippet">${s}</a></div>`,
      ).join("")
    : PAGES[u];
  return new Response(body ?? "", {
    status: body ? 200 : 404,
    headers: { "content-type": "text/html" },
  });
};

export const DATA_REQUESTS = {
  research:
    "Research with sources: what is the default pool size of node-postgres, and the default max_connections of PostgreSQL 16? Say where sources disagree.",
  database:
    "data/shop.db is a SQLite database I do not know. Explain its structure: the tables, how they are related, and which are the central ones.",
  quality:
    "Check the data quality of the customers and order_items tables in the database data/shop.db.",
  business:
    "In the database data/shop.db: which product brought the most revenue in the first quarter of 2026? Show me a chart of the revenue per product.",
  csv: "Analyze data/visits.csv: how do the visits develop per month, and is anything unusual? Write a short report.",
  write:
    "In the database connection shop-write set the status of order 4 to paid.",
};

/** The requests of Phase 8.6: something that is to be seen. */
export const SHOW_REQUESTS = {
  monthly: "Plot monthly sales from the connected database.",
  table: "Show the query results in a sortable table.",
  benchmark: `Compare these benchmark results with a chart and table.

  parser A: 412 ms, 38.5 MB
  parser B: 295 ms, 61.2 MB
  parser C: 1,180 ms, 22 MB`,
  csv: "Analyze data/visits.csv and show the value distribution of the visits.",
  sources:
    "Research the default pool size of node-postgres and show a comparison of two research sources in a table.",
};
