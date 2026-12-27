import { BaseContextProvider } from "..";
import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  FetchFunction,
} from "../..";
import { searchDuckDuckGo } from "../../tools/implementations/webResearch";
import { assertSafeSearchQuery } from "../../tools/web/webSafety";

/**
 * Search results for `query`, fetched by this machine from DuckDuckGo. The query is checked
 * first: a long text, source code or anything that looks like a credential is not sent.
 */
export const fetchSearchResults = async (
  query: string,
  n: number,
  fetchFn: FetchFunction,
): Promise<ContextItem[]> => {
  const q = query.trim();
  assertSafeSearchQuery(q);
  const results = await searchDuckDuckGo(q, n, fetchFn);
  return results.map((r) => ({
    name: r.title,
    description: r.url,
    content: `${r.title}\n${r.url}\n${r.snippet}`,
    uri: { type: "url" as const, value: r.url },
  }));
};

export default class WebContextProvider extends BaseContextProvider {
  private static DEFAULT_N = 6;

  static description: ContextProviderDescription = {
    title: "web",
    displayTitle: "Web",
    description: "Search DuckDuckGo (sends your message as the query)",
    type: "normal",
    renderInlineAs: "",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    return await fetchSearchResults(
      query.trim() || extras.fullInput,
      this.options.n ?? WebContextProvider.DEFAULT_N,
      extras.fetch,
    );
  }
}
