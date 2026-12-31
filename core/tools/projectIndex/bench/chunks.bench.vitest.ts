/** Writes the chunks of the corpora as the code index makes them, to be embedded by embed.py. */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { chunkDocumentWithoutId } from "../../../indexing/chunk/chunk";
import { getProjectIndex } from "../projectIndex";
import { corpora, ideFor } from "./corpora";

// the tokenizer runs in the bundle of the extension only
vi.mock("../../../llm/countTokens", async (original) => {
  const real = await original<typeof import("../../../llm/countTokens")>();
  return {
    ...real,
    countTokensAsync: async (c: any) => real.countTokens(c),
  };
});

const OUT = process.env.CHUNKS;
it.skipIf(!OUT)(
  "chunks",
  async () => {
    fs.mkdirSync(OUT!, { recursive: true });
    for (const c of corpora(process.env.ONLY?.split(","))) {
      const name = c.name === "commits" ? "continue-commits" : c.name;
      const out = fs.openSync(path.join(OUT!, `${name}.jsonl`), "w");
      if (c.name !== "commits") {
        const index = await getProjectIndex(ideFor(c.root), { force: true });
        for (const f of index.sourceFiles) {
          const text = fs.readFileSync(path.join(c.root, f), "utf8");
          if (text.length > 400_000) continue;
          for await (const chunk of chunkDocumentWithoutId(
            pathToFileURL(path.join(c.root, f)).toString(),
            text,
            256,
          ))
            fs.writeSync(
              out,
              `${JSON.stringify({ f, a: chunk.startLine, b: chunk.endLine, t: chunk.content })}\n`,
            );
        }
      }
      fs.writeFileSync(
        path.join(OUT!, `${name}.queries.json`),
        JSON.stringify(c.questions.map((q) => q.query)),
      );
      fs.closeSync(out);
    }
    expect(true).toBe(true);
  },
  3_000_000,
);
