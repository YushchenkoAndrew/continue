/**
 * A made-up monorepo of any size with the difficulties of a real one: packages with path aliases,
 * barrel files, the same names in several places, an old version next to the new one, generated
 * clients, tests with fixtures and factories. What belongs to a request is known by construction.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const THINGS =
  "order shipment invoice customer product supplier payment refund warehouse carrier contract employee account booking ticket campaign coupon delivery document event feature holiday incident journey license machine note offer permit quote report schedule tariff user vehicle voucher worker zone asset batch claim device exchange forecast grant hub inspection job kiosk lease meter network outlet parcel".split(
    " ",
  );
const ASPECTS =
  "pricing search export import history audit limits status notes labels access archive".split(
    " ",
  );
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

export interface Labelled {
  query: string;
  files: string[];
  tests: string[];
}

export function writeMonorepo(root: string, size: number): Labelled[] {
  let count = 0;
  const put = (file: string, text: string) => {
    const at = path.join(root, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
    if (/\.tsx?$/.test(file)) count++;
  };
  put(
    "tsconfig.base.json",
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: {
          "@acme/shared": ["packages/shared/src/index.ts"],
          "@acme/shared/*": ["packages/shared/src/*"],
          "@acme/data": ["packages/data/src/index.ts"],
          "@acme/testing": ["packages/testing/src/index.ts"],
        },
      },
    }),
  );
  put(
    "package.json",
    JSON.stringify({ name: "acme", workspaces: ["apps/*", "packages/*"] }),
  );
  for (const p of ["apps/api", "apps/web", "apps/legacy"])
    put(
      `${p}/tsconfig.json`,
      JSON.stringify({ extends: "../../tsconfig.base.json" }),
    );
  for (const p of ["shared", "data", "testing", "sdk"])
    put(
      `packages/${p}/tsconfig.json`,
      JSON.stringify({ extends: "../../tsconfig.base.json" }),
    );
  put(
    "packages/shared/src/logger.ts",
    "export class Logger { info(message: string) { return message; } }\n",
  );
  put(
    "packages/shared/src/page.ts",
    "export interface Page<T> { items: T[]; total: number }\nexport function toPage<T>(items: T[]): Page<T> { return { items, total: items.length }; }\n",
  );
  put(
    "packages/shared/src/errors.ts",
    "export class NotFoundError extends Error {}\nexport class ForbiddenError extends Error {}\n",
  );
  put(
    "packages/shared/src/index.ts",
    'export * from "./logger";\nexport * from "./page";\nexport * from "./errors";\n',
  );

  const labels: Labelled[] = [];
  const data: string[] = [];
  const testing: string[] = [];
  const thing = (t: string, n: number) => {
    const T = cap(t);
    const s = `${t}s`;
    const api = `apps/api/src/v1/${s}`;
    put(
      `packages/data/src/${s}/${t}.entity.ts`,
      `export class ${T}Entity {\n  id!: string;\n  createdAt!: Date;\n  ${t}Code!: string;\n  ownerId!: string;\n}\n`,
    );
    put(
      `packages/data/src/${s}/${t}.repository.ts`,
      `import { ${T}Entity } from "./${t}.entity";\nexport class ${T}Repository {\n  async findById(id: string): Promise<${T}Entity | undefined> { return undefined; }\n  async findPage(limit: number): Promise<${T}Entity[]> { return []; }\n  async save(row: ${T}Entity) { return row; }\n}\n`,
    );
    put(
      `packages/data/src/${s}/index.ts`,
      `export * from "./${t}.entity";\nexport * from "./${t}.repository";\n`,
    );
    data.push(s);
    put(
      `${api}/dto/${t}-details.response.ts`,
      `import { ${T}Entity } from "@acme/data";\nexport class ${T}DetailsResponse {\n  id!: string;\n  code!: string;\n  static from(row: ${T}Entity): ${T}DetailsResponse {\n    return Object.assign(new ${T}DetailsResponse(), { id: row.id, code: row.${t}Code });\n  }\n}\n`,
    );
    put(
      `${api}/dto/create-${t}.dto.ts`,
      `export class Create${T}Dto {\n  code!: string;\n}\n`,
    );
    put(
      `${api}/${s}.service.ts`,
      `import { ${T}Repository } from "@acme/data";\nimport { Logger, NotFoundError } from "@acme/shared";\nimport { ${T}DetailsResponse } from "./dto/${t}-details.response";\nimport { Create${T}Dto } from "./dto/create-${t}.dto";\nexport class ${cap(s)}Service {\n  constructor(private readonly rows: ${T}Repository, private readonly log: Logger) {}\n  async details(id: string): Promise<${T}DetailsResponse> {\n    const row = await this.rows.findById(id);\n    if (!row) throw new NotFoundError(id);\n    return ${T}DetailsResponse.from(row);\n  }\n  async create(dto: Create${T}Dto) { this.log.info(dto.code); }\n}\n`,
    );
    put(
      `${api}/${s}.controller.ts`,
      `import { ${cap(s)}Service } from "./${s}.service";\n@Controller("v1/${s}")\nexport class ${cap(s)}Controller {\n  constructor(private readonly service: ${cap(s)}Service) {}\n  @Get(":id")\n  getOne(@Param("id") id: string) { return this.service.details(id); }\n}\n`,
    );
    put(
      `${api}/${s}.module.ts`,
      `import { ${cap(s)}Controller } from "./${s}.controller";\nimport { ${cap(s)}Service } from "./${s}.service";\nexport class ${cap(s)}Module { controllers = [${cap(s)}Controller]; providers = [${cap(s)}Service]; }\n`,
    );
    put(
      `packages/testing/src/${t}.factory.ts`,
      `import { ${T}Entity } from "@acme/data";\nexport const make${T} = (over: Partial<${T}Entity> = {}) => Object.assign(new ${T}Entity(), { id: "1", ${t}Code: "A" }, over);\n`,
    );
    testing.push(t);
    put(
      `apps/api/test/${s}.e2e-spec.ts`,
      `import { make${T} } from "@acme/testing";\nimport { ${cap(s)}Module } from "../src/v1/${s}/${s}.module";\ndescribe("GET /v1/${s}/:id", () => {\n  it("returns the ${t}", () => { expect(make${T}().id).toBe("1"); void ${cap(s)}Module; });\n});\n`,
    );
    put(
      `${api}/${s}.service.spec.ts`,
      `import { ${cap(s)}Service } from "./${s}.service";\ndescribe("${cap(s)}Service", () => { it("throws for an unknown id", () => { void ${cap(s)}Service; }); });\n`,
    );
    // the old application has the same words and nothing to do with it
    put(
      `apps/legacy/src/${s}/${t}-service.ts`,
      `/** @deprecated replaced by apps/api */\nexport class Legacy${T}Service {\n  details(id: string) { return { id, ${t}: true }; }\n}\n`,
    );
    put(
      `apps/web/src/pages/${s}/${T}Details.tsx`,
      `import { ${T}Client } from "../../../../../packages/sdk/src/generated/${t}.client";\nexport function ${T}Details({ id }: { id: string }) { void ${T}Client; return <div>{id}</div>; }\n`,
    );
    put(
      `packages/sdk/src/generated/${t}.client.ts`,
      `// generated, do not edit\nexport class ${T}Client { get${T}Details(id: string) { return fetch("/v1/${s}/" + id); } }\n`,
    );
    const chain = [
      `${api}/${s}.controller.ts`,
      `${api}/${s}.service.ts`,
      `${api}/dto/${t}-details.response.ts`,
      `packages/data/src/${s}/${t}.entity.ts`,
      `packages/data/src/${s}/${t}.repository.ts`,
    ];
    const tests = [
      `apps/api/test/${s}.e2e-spec.ts`,
      `packages/testing/src/${t}.factory.ts`,
    ];
    if (n % 3 === 0)
      labels.push({
        query: `Return the owner in the response of GET /v1/${s}/:id and cover it with an e2e test`,
        files: chain,
        tests,
      });
    if (n % 3 === 1)
      labels.push({
        query: `The details of a ${t} do not show when it was created. Add the date everywhere from the database to the answer of the API.`,
        files: chain,
        tests,
      });
    if (n % 3 === 2)
      labels.push({
        query: `${T}DetailsResponse needs the field ownerId`,
        files: chain.slice(1),
        tests,
      });
  };
  THINGS.forEach(thing);
  // what else there is in a big repository
  for (let i = 0; count < size - 2 * THINGS.length; i++) {
    const t = THINGS[i % THINGS.length];
    const a = ASPECTS[Math.floor(i / THINGS.length) % ASPECTS.length];
    const k = Math.floor(i / (THINGS.length * ASPECTS.length));
    const dir = `apps/api/src/v1/${t}s/${a}${k || ""}`;
    const N = `${cap(t)}${cap(a)}${k || ""}`;
    put(
      `${dir}/${t}-${a}.service.ts`,
      `import { Logger } from "@acme/shared";\nimport { ${N}Options } from "./${t}-${a}.types";\nexport class ${N}Service {\n  constructor(private readonly log: Logger) {}\n  run${N}(options: ${N}Options) { this.log.info(options.mode); return options; }\n}\n`,
    );
    put(
      `${dir}/${t}-${a}.types.ts`,
      `export interface ${N}Options { mode: string; limit: number }\n`,
    );
    put(
      `${dir}/${t}-${a}.service.spec.ts`,
      `import { ${N}Service } from "./${t}-${a}.service";\ndescribe("${N}Service", () => { it("runs", () => { void ${N}Service; }); });\n`,
    );
    if (i % 25 === 0 && k === 0)
      labels.push({
        query: `Limit how many ${a} entries are returned for a ${t}`,
        files: [`${dir}/${t}-${a}.service.ts`, `${dir}/${t}-${a}.types.ts`],
        tests: [`${dir}/${t}-${a}.service.spec.ts`],
      });
  }
  put(
    "packages/data/src/index.ts",
    data.map((s) => `export * from "./${s}";`).join("\n") + "\n",
  );
  put(
    "packages/testing/src/index.ts",
    testing.map((t) => `export * from "./${t}.factory";`).join("\n") + "\n",
  );
  return labels;
}
