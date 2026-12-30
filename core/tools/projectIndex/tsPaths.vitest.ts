import { describe, expect, it } from "vitest";
import { resolveImport } from "./imports";
import { readTsConfigs } from "./tsPaths";

const project = (files: Record<string, unknown>) => {
  const names = Object.keys(files);
  const reads: string[] = [];
  const configs = readTsConfigs(names, async (p) => {
    reads.push(p);
    const f = files[p];
    if (f instanceof Error) throw f;
    return typeof f === "string" ? f : JSON.stringify(f);
  });
  return {
    reads,
    to: async (spec: string, from = "src/a.ts") =>
      resolveImport(spec, from, new Set(names), { tsConfigs: await configs }),
  };
};
const paths = (p: Record<string, unknown>, more = {}) => ({
  compilerOptions: { paths: p, ...more },
});

describe("aliases as TypeScript reads them", () => {
  it("a star, an exact name, and paths without baseUrl", async () => {
    const { to } = project({
      "tsconfig.json": paths({ "@app/*": ["src/app/*"], "@db": ["src/db"] }),
      "src/app/user.service.ts": "",
      "src/db/index.ts": "",
    });
    expect(await to("@app/user.service")).toBe("src/app/user.service.ts");
    expect(await to("@app/user.service.js")).toBe("src/app/user.service.ts");
    expect(await to("@db")).toBe("src/db/index.ts");
    expect(await to("@db/other")).toBeUndefined();
    expect(await to("@nestjs/common")).toBeUndefined();
  });

  it("baseUrl alone, and paths relative to it", async () => {
    const { to } = project({
      "tsconfig.json": paths({ "~/*": ["features/*"] }, { baseUrl: "./code" }),
      "code/shared/x.ts": "",
      "code/features/y.ts": "",
    });
    expect(await to("shared/x")).toBe("code/shared/x.ts");
    expect(await to("~/y")).toBe("code/features/y.ts");
  });

  it("the longest prefix, and the next target when the first has no such file", async () => {
    const { to } = project({
      "tsconfig.json": paths({
        "@/*": ["src/*"],
        "@/gen/*": ["missing/*", "generated/*"],
      }),
      "src/gen/a.ts": "",
      "generated/a.ts": "",
    });
    expect(await to("@/gen/a")).toBe("generated/a.ts");
    expect(await to("@/nothing")).toBeUndefined();
  });

  it("the nearest config of a monorepo counts, with what it extends", async () => {
    const { to } = project({
      "tsconfig.base.json": paths(
        { "@lib/*": ["packages/lib/src/*"] },
        { baseUrl: "." },
      ),
      "tsconfig.json": paths({ "@x/*": ["wrong/*"] }),
      "apps/api/tsconfig.json": { extends: "../../tsconfig.base" },
      "apps/web/tsconfig.json": {
        extends: ["../../tsconfig.base.json"],
        ...paths({ "@x/*": ["./src/*"] }),
      },
      "packages/lib/src/money.ts": "",
      "apps/web/src/page.ts": "",
      "wrong/page.ts": "",
    });
    expect(await to("@lib/money", "apps/api/src/a.ts")).toBe(
      "packages/lib/src/money.ts",
    );
    // `paths` replace the inherited ones; without its own, baseUrl stays the inherited one
    expect(await to("@lib/money", "apps/web/src/a.ts")).toBeUndefined();
    expect(await to("@x/page", "tools/a.ts")).toBe("wrong/page.ts");
  });

  it("a config that only refers to those of the app and the tests", async () => {
    const { to } = project({
      "tsconfig.json": {
        files: [],
        references: [{ path: "./tsconfig.app.json" }, { path: "./other" }],
      },
      "tsconfig.app.json": paths({ "@/*": ["src/*"] }),
      "other/tsconfig.json": paths({ "@/*": ["other/*"] }),
      "src/b.ts": "",
      "other/b.ts": "",
    });
    expect(await to("@/b")).toBe("src/b.ts");
  });

  it("what is broken, circular or outside is left out, and nothing is guessed", async () => {
    const { to } = project({
      "tsconfig.json": {
        extends: "./b.json",
        ...paths({
          "@a/*/*": ["src/*"],
          "@b/*": "src/*",
          "@c/*": ["../../outside/*"],
          "@d/*": [1, "src/*"],
        }),
      },
      "b.json": { extends: "./tsconfig.json" },
      "broken/tsconfig.json": "{ not json",
      "gone/tsconfig.json": new Error("ENOENT"),
      "pkg/tsconfig.json": { extends: "@tsconfig/node20/tsconfig.json" },
      "src/x.ts": "",
    });
    for (const spec of ["@a/x/x", "@b/x", "@c/x"])
      expect(await to(spec), spec).toBeUndefined();
    expect(await to("@d/x")).toBe("src/x.ts");
    for (const dir of ["broken", "gone", "pkg"])
      expect(await to("@d/x", `${dir}/a.ts`), dir).toBeUndefined();
  });

  it("relative imports do not ask it, and each config is read once", async () => {
    const { to, reads } = project({
      "tsconfig.json": { extends: "./tsconfig.base.json" },
      "tsconfig.base.json": paths({ "./*": ["wrong/*"] }),
      "src/b.ts": "",
      "wrong/b.ts": "",
    });
    expect(await to("./b")).toBe("src/b.ts");
    expect(reads.sort()).toEqual(["tsconfig.base.json", "tsconfig.json"]);
  });
});
