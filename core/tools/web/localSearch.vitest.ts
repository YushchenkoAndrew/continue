import { describe, expect, it, vi } from "vitest";

import WebContextProvider from "../../context/providers/WebContextProvider";

const HTML = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc">Title</a>
<a class="result__snippet">  some   text </a></div>`;

function extras(fullInput: string) {
  const fetch = vi.fn(async (_url: any, _init?: any) => new Response(HTML));
  return { extras: { fullInput, fetch } as any, fetch };
}

describe("@web", () => {
  it("asks DuckDuckGo directly, with the query and nothing else", async () => {
    const { extras: x, fetch } = extras("llama.cpp router mode");
    const items = await new WebContextProvider({}).getContextItems("", x);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://html.duckduckgo.com/html/");
    expect(init.body).toBe("q=llama.cpp+router+mode");
    expect(items[0]).toMatchObject({
      name: "Title",
      description: "https://example.org/doc",
    });
  });

  it.each([
    ["a credential", "why does token=abcdef123456 fail"],
    ["source code", "import { a } from './b'\nfix this"],
    ["a whole message", "x ".repeat(300)],
  ])("does not send %s", async (_, input) => {
    const { extras: x, fetch } = extras(input);
    await expect(
      new WebContextProvider({}).getContextItems("", x),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
