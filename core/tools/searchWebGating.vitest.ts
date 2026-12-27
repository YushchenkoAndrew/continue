import { expect, test } from "vitest";
import { BuiltInToolNames } from "./builtIn";
import {
  getBaseToolDefinitions,
  getConfigDependentToolDefinitions,
} from "./index";

test("the only web search is web_search, which asks first and names its destination", async () => {
  for (const enableExperimentalTools of [false, true]) {
    const tools = [
      ...getBaseToolDefinitions(),
      ...(await getConfigDependentToolDefinitions({
        rules: [],
        enableExperimentalTools,
        isRemote: false,
        modelName: "",
        ide: {} as any,
      })),
    ];
    const names = tools.map((t) => t.function.name);
    // the hosted-proxy tool that ran without asking is gone
    expect(names).not.toContain(BuiltInToolNames.SearchWeb);
    const search = tools.find(
      (t) => t.function.name === BuiltInToolNames.WebSearch,
    )!;
    expect(search.defaultToolPolicy).toBe("allowedWithPermission");
    expect(search.wouldLikeTo).toContain("DuckDuckGo");
  }
});
