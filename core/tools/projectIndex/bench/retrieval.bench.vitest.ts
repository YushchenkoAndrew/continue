/**
 * How well the files a request is about are found, on labelled questions (corpora.ts).
 *
 *   BENCH=1 [ONLY=continue,go] [CHUNKS=/tmp/chunks] [PART=tune] npx vitest run tools/projectIndex/bench/retrieval
 *
 * With CHUNKS the semantic hits are those of the extension's own embedding model (embed.py).
 */
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

const given = vi.hoisted(() => ({
  hits: new Map<string, [string, number, number, number][]>(),
  root: "",
}));
vi.mock("../../../context/retrieval/retrieval", () => ({
  retrieveContextItemsFromEmbeddings: async (extras: any) =>
    [...given.hits.entries()]
      .filter(([q]) => extras.fullInput.startsWith(q.slice(0, 190)))
      .slice(0, 1)
      .flatMap(([, hits]) =>
        hits.slice(0, 25).map(([f, a, b]) => ({
          name: `${f.split("/").pop()} (${a + 1}-${b + 1})`,
          description: f,
          content: "",
          uri: { type: "file", value: `${pathToFileURL(given.root)}/${f}` },
        })),
      ),
}));

import { parsePreparedContext } from "../../../util/contextMap";
import { prepareContextImpl } from "../../implementations/prepareContext";
import { getProjectIndex } from "../projectIndex";
import { fuseHits } from "../fuse";
import { rankFiles } from "../rank";
import { taskMap } from "../taskMap";
import { corpora, ideFor, Question, row, score } from "./corpora";

const PART = (process.env.PART ?? "check").split(",");
const semantic = (corpus: string, kind: string) => {
  const name = corpus === "commits" ? "continue-commits" : corpus;
  try {
    return new Map<string, any>(
      Object.entries(
        JSON.parse(
          fs.readFileSync(`${process.env.CHUNKS}/${name}.${kind}.json`, "utf8"),
        ),
      ),
    );
  } catch {
    return undefined;
  }
};

it.skipIf(!process.env.BENCH)(
  "finds the files a request is about",
  async () => {
    const lines: string[] = [];
    for (const c of corpora(process.env.ONLY?.split(","))) {
      const ide = ideFor(c.root);
      given.root = c.root;
      const questions = c.questions.filter((q) => PART.includes(q.part));
      const measure = async (
        name: string,
        find: (
          q: Question,
        ) => Promise<{ files: string[]; tests: string[]; tokens?: number }>,
      ) => {
        const t = performance.now();
        const results = [];
        let tokens = 0;
        for (const q of questions) {
          const r = await find(q);
          tokens += r.tokens ?? 0;
          results.push({ q, ...r });
        }
        lines.push(
          `${row(`${c.name} · ${name}`, score(results))}  ${((performance.now() - t) / questions.length).toFixed(0)} ms${tokens ? `  ${(tokens / questions.length / 3.2).toFixed(0)} tokens` : ""}`,
        );
      };
      const prepared = async (q: Question) => {
        const [item] = await prepareContextImpl({ task: q.query }, {
          ide,
          config: { selectedModelByRole: { chat: { contextLength: 65536 } } },
        } as any);
        const tests =
          /Tests, fixtures and factories \(not run\):\n((?: {2}.*\n?)*)/.exec(
            item.content,
          );
        return {
          files: parsePreparedContext(item.content).map((f) => f.path),
          tests:
            tests?.[1].split("\n").map((l) => l.trim().split(" ")[0]) ?? [],
          tokens: item.content.length,
        };
      };
      await prepared(questions[0]);
      given.hits = new Map();
      await measure("prepare_context, no embeddings", prepared);
      const t = performance.now();
      const index = await getProjectIndex(ide, { force: true });
      lines.push(
        `${c.name}: ${index.sourceFiles.length} files, ${index.stats.declarations} declarations, ${[...index.importsOf.values()].flat().length} edges, ${[...index.behind.values()].flat().length} behind index files, ${index.unresolved.length} unresolved; ${(performance.now() - t).toFixed(0)} ms`,
      );
      const ranked = (semantic?: Map<string, any>) => async (q: Question) => {
        const r = rankFiles([index], q.query, {
          semantic: semantic?.get(q.query)?.map((h: any) => ({ path: h[0] })),
        });
        return {
          files: r.files.map((f) => f.path),
          tests: r.tests.map((f) => f.path),
        };
      };
      await measure("ranked, no embeddings", ranked());
      for (const tokens of (process.env.SIZES ?? "").split(",").filter(Boolean))
        await measure(`map of ${tokens} tokens`, async (q) => {
          const hits = semantic(c.name, "named");
          const r = rankFiles([index], q.query, {
            semantic: hits?.get(q.query)?.map((h: any) => ({ path: h[0] })),
          });
          const m = await taskMap(ide, r, q.query, { tokens: Number(tokens) });
          return {
            files: m.shown.filter((f) => !f.test).map((f) => f.path),
            tests: m.shown.filter((f) => f.test).map((f) => f.path),
            tokens: m.tokens * 3.2,
          };
        });
      for (const kind of ["plain", "named"]) {
        const hits = semantic(c.name, kind);
        if (!hits) continue;
        await measure(`embeddings alone (${kind})`, async (q) => ({
          files: [
            ...new Set<string>((hits.get(q.query) ?? []).map((h: any) => h[0])),
          ],
          tests: [],
        }));
        await measure(
          `codebase: hits in the common order (${kind})`,
          async (q) => {
            const own = (hits.get(q.query) ?? []).slice(0, 25);
            const r = rankFiles([index], q.query, {
              semantic: own.map((h: any) => ({ path: h[0] })),
            });
            return {
              files: [
                ...new Set<string>(
                  fuseHits(own, (h: any) => h[0], r).hits.map((h: any) => h[0]),
                ),
              ],
              tests: [],
            };
          },
        );
        await measure(`ranked (${kind})`, ranked(hits));
        given.hits = hits;
        await measure(`prepare_context (${kind})`, prepared);
      }
    }
    console.log(`\n${lines.join("\n")}\n`);
    expect(lines.length).toBeGreaterThan(0);
  },
  3_000_000,
);
