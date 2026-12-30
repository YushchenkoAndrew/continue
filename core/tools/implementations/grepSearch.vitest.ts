import { expect, it } from "vitest";
import { grepSearchTool } from "../definitions/grepSearch";
import { callTool } from "../callTool";

const LINES = ["const a = items[0];", "// (5998)", "call(one, two);"];
const NONE =
  "No matches found. Build, secrets, etc. dirs and files are not included.";

/** Searches like ripgrep would, in one file, and says what it was asked. */
async function search(query: string, fail?: string) {
  const asked: string[] = [];
  const r = await callTool(
    grepSearchTool,
    {
      id: "c",
      type: "function",
      function: { name: "grep_search", arguments: JSON.stringify({ query }) },
    },
    {
      tool: grepSearchTool,
      ide: {
        getSearchResults: async (q: string) => {
          asked.push(q);
          if (fail) throw new Error(fail);
          let re: RegExp;
          try {
            re = new RegExp(q, "i");
          } catch {
            throw new Error(
              "rg: regex parse error:\n  x\nerror: unclosed group",
            );
          }
          const hits = LINES.flatMap((l, i) =>
            re.test(l) ? [`${i + 1}:${l}`] : [],
          );
          return hits.length ? `./src/a.ts\n${hits.join("\n")}` : NONE;
        },
      },
      config: { selectedModelByRole: { chat: { contextLength: 32768 } } },
    } as any,
  );
  return {
    asked,
    error: r.errorMessage,
    text: r.contextItems.map((i) => i.content).join("\n"),
  };
}

it.each(["// (5998)", "items[0]", "call(one, two)"])(
  "a right pattern that matches nothing is looked for as text: %s",
  async (query) => {
    const { text } = await search(query);
    expect(text).toContain("1 match in 1 file");
    expect(text).toContain("matches nothing; these are the places");
  },
);

it("a pattern that means what it says is searched once", async () => {
  expect((await search("item.\\[0")).asked).toHaveLength(1);
  const none = await search("no(thing|where)");
  expect(none.asked).toHaveLength(2);
  expect(none.text).toBe("The search returned no results.");
  expect((await search("nothing")).asked).toHaveLength(1);
});

it("a wrong pattern is searched as text, a search that failed is an error", async () => {
  const { text } = await search("call(one");
  expect(text).toContain("1 match in 1 file");
  expect(text).toContain("not a valid regular expression");
  expect(await search("a", "spawn rg ENOENT")).toMatchObject({
    text: "",
    error: expect.stringContaining("not known whether there are matches"),
  });
});
