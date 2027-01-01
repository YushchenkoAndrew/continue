import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IDE } from "../..";
import { walkDirCache } from "../../indexing/walkDir";
import FileSystemIde from "../../util/filesystem";
import { chooseSpec, startingPoints } from "./startingPoints";

let dir: string;
let ide: IDE;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "start-")));
  ide = new FileSystemIde(pathToFileURL(dir).toString());
  walkDirCache.invalidate();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};
const PROJECT = {
  "src/v1/shops/__tests__/shops.e2e-spec.ts": [
    "import request from 'supertest';",
    "import { ShopSeed } from './shop-details.seed';",
    "import { hours } from '../../hours/__tests__/hours.fixture';",
    "import { ShopsModule } from '../shops.module';",
    "describe('shops', () => {});",
  ].join("\n"),
  "src/v1/shops/__tests__/shop-details.seed.ts":
    "import { makeHours } from '../../hours/__tests__/hours.factory';\nexport class ShopSeed {}\n",
  "src/v1/hours/__tests__/hours.fixture.ts": "export const hours = {};\n",
  "src/v1/hours/__tests__/hours.factory.ts":
    "export const makeHours = () => 1;\n",
  "src/v1/shops/shops.module.ts": "export class ShopsModule {}\n",
  "src/v1/staff/__tests__/staff.e2e-spec.ts": "describe('staff', () => {});\n",
};
const ASK =
  "Look at the last commit, then create an e2e test: GET /v1/shops/:id returns the opening hours.";
const start = (request: string, budget = 8000, perFile = 4000) =>
  startingPoints(ide, request, budget, perFile);

describe("what a task begins with", () => {
  it("a test task: the commit, the test file of the route, and what that is made of", async () => {
    write(PROJECT);
    const s = await start(ASK);
    expect(s.commit).toBe("HEAD");
    expect(s.files[0].path).toBe("src/v1/shops/__tests__/shops.e2e-spec.ts");
    expect(s.files.map((f) => f.path).sort()).toEqual([
      "src/v1/hours/__tests__/hours.factory.ts",
      "src/v1/hours/__tests__/hours.fixture.ts",
      "src/v1/shops/__tests__/shop-details.seed.ts",
      "src/v1/shops/__tests__/shops.e2e-spec.ts",
    ]);
  });

  it("stays within its budget, the test file first; a long file counts as an outline", async () => {
    write(PROJECT);
    write({ "src/v1/hours/__tests__/hours.fixture.ts": "x".repeat(9000) });
    const s = await start(ASK, 1000);
    expect(s.files.map((f) => f.path)).not.toContain(
      "src/v1/hours/__tests__/hours.fixture.ts",
    );
    expect(s.files.reduce((n, f) => n + f.tokens, 0)).toBeLessThanOrEqual(1000);
    write({
      "src/v1/shops/__tests__/shops.e2e-spec.ts": `${PROJECT["src/v1/shops/__tests__/shops.e2e-spec.ts"]}\n${"// x\n".repeat(20000)}`,
    });
    expect((await start(ASK, 4000)).files[0].path).toContain("shops.e2e-spec");
  });

  it("a file that is named, by its path or the end of it", async () => {
    write(PROJECT);
    const s = await start("Rename the class in shops/shops.module.ts to Shops");
    expect(s.files.map((f) => f.path)).toEqual([
      "src/v1/shops/shops.module.ts",
    ]);
    expect(s.commit).toBeUndefined();
  });

  it("a commit by its hash, and no word that only looks like one", async () => {
    write(PROJECT);
    expect((await start("Undo what 4f2a91c did")).commit).toBe("4f2a91c");
    expect((await start("Fix the defaced facade")).commit).toBeUndefined();
    expect((await start("Take 12345678 as the id")).commit).toBeUndefined();
  });

  it("for a task of a list also the tests of what it names, the nearest one, and which files are long", async () => {
    write({
      "src/a/total.ts": "export const total = 1;\n",
      "src/a/__tests__/total.test.ts": "it('a', () => {});\n",
      "src/b/__tests__/total.test.ts": "it('b', () => {});\n",
      "src/a/totals.ts": `${"// long\n".repeat(4000)}`,
    });
    const s = await startingPoints(
      ide,
      "R2. The total and the head of the list are wrong — src/a/total.ts:1, src/a/totals.ts:9",
      20_000,
      4_000,
      true,
    );
    expect(s.files.map((f) => [f.path, !!f.long])).toEqual([
      ["src/a/total.ts", false],
      ["src/a/totals.ts", true],
      ["src/a/__tests__/total.test.ts", false],
    ]);
    // a head is not HEAD
    expect(s.commit).toBeUndefined();
  });

  it("nothing where it is not clear", async () => {
    write(PROJECT);
    for (const ask of [
      "Fix the bug in the opening hours",
      "Create a test for the login",
      "How do the tests of the shops work?",
    ])
      expect((await start(ask)).files, ask).toEqual([]);
  });
});

describe("through aliases and index files", () => {
  const SEED = "src/v1/shops/__tests__/shop-details.seed.ts";
  const SPEC = "src/v1/shops/__tests__/shops.e2e-spec.ts";
  const withImports = (imports: string, more: Record<string, string> = {}) => {
    write(PROJECT);
    write({
      [SPEC]: `${imports}\ndescribe('shops', () => {});\n`,
      [SEED]: "export class ShopSeed {}\n",
      ...more,
    });
    return start(ASK).then((s) => s.files.map((f) => f.path));
  };

  it("an alias of the project's tsconfig leads to the seed", async () => {
    expect(
      await withImports(
        "import { ShopSeed } from '@shops/shop-details.seed';",
        {
          "tsconfig.json": `{
  // comments and a comma at the end are allowed
  "compilerOptions": { "baseUrl": "./src", "paths": { "@shops/*": ["v1/shops/__tests__/*"], } },
}`,
        },
      ),
    ).toEqual([SPEC, SEED]);
  });

  it("an index file: only what is imported through it, not all it lists", async () => {
    const fixtures = Object.fromEntries(
      ["A", "B", "C", "D"].map((n) => [
        `test/fixtures/${n.toLowerCase()}.fixture.ts`,
        `export const fixture${n} = {};\n`,
      ]),
    );
    expect(
      await withImports(
        "import {\n  fixtureB,\n  type fixtureC as Other,\n} from '@test/fixtures';",
        {
          "tsconfig.json":
            '{"compilerOptions":{"paths":{"@test/*":["./test/*"]}}}',
          "test/fixtures/index.ts":
            "export * from './a.fixture';\nexport * from './b.fixture';\nexport { fixtureC, fixtureX } from './c.fixture';\nexport { fixtureD } from './d.fixture';\nexport * from './index';\n",
          ...fixtures,
        },
      ),
    ).toEqual([
      SPEC,
      "test/fixtures/b.fixture.ts",
      "test/fixtures/c.fixture.ts",
    ]);
  });

  it("files that import each other end", async () => {
    expect(
      await withImports("import { ShopSeed } from './shop-details.seed';", {
        [SEED]:
          "import { more } from './more.seed';\nexport class ShopSeed {}\n",
        "src/v1/shops/__tests__/more.seed.ts":
          "import { ShopSeed } from './shop-details.seed';\nexport const more = 1;\n",
      }),
    ).toEqual([SPEC, SEED, "src/v1/shops/__tests__/more.seed.ts"]);
  });
});

describe("the right test file", () => {
  const specs = [
    "src/v1/shops/__tests__/shops.e2e-spec.ts",
    "src/v1/shops/__tests__/shops.service.spec.ts",
    "src/v1/shops/__tests__/shop-export.e2e-spec.ts",
  ];
  it("is the one whose name says no more than the request", () => {
    expect(chooseSpec(ASK, specs)).toBe(specs[0]);
    expect(
      chooseSpec("Add an e2e test: GET /v1/shops/:id/export is a csv", specs),
    ).toBe(specs[2]);
  });
  it("with the version of the route", () => {
    expect(chooseSpec(ASK, ["src/shops/shops.e2e-spec.ts", specs[0]])).toBe(
      specs[0],
    );
  });
  it("is an e2e test when one is asked for", () => {
    const unit = "web/people/shops.spec.ts";
    expect(chooseSpec("Create an e2e test for GET /shops", [unit])).toBe(unit);
    expect(
      chooseSpec("Create an e2e test for GET /shops", [
        unit,
        "e2e/api/orders.e2e-spec.ts",
      ]),
    ).toBeUndefined();
  });
  it("is none if two fit as well", () => {
    expect(
      chooseSpec("Create a test for GET /shops", [
        "a/shops.e2e-spec.ts",
        "b/shops.e2e-spec.ts",
      ]),
    ).toBeUndefined();
  });
});
