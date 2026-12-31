import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { walkDirCache } from "../../indexing/walkDir";
import { forgetIndexes } from "../../tools/projectIndex/projectIndex";
import { projectIde } from "../testIde";
import { Files, writeFiles } from "../project/testProjects";
import { discover } from "./discover";
import { isDatabaseUrl, parsePairs, parseUrl } from "./url";
import { expression, parseEnv, resolveVariable } from "./values";

// every password in here has this in it, and nothing that is shown may
const S = "S3cr3t";
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "config-")));
  forgetIndexes();
  walkDirCache.invalidate();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function find(files: Files, environment: Record<string, string> = {}) {
  writeFiles(dir, files);
  const r = await discover(projectIde(dir).ide, {
    environment: (n) => environment[n],
  });
  const shown = r.all.map((c) => c.shown);
  expect(JSON.stringify([shown, r.looked, r.notes])).not.toMatch(/s3cr3t/i);
  return {
    ...r,
    shown,
    by: (name: string) => r.all.find((c) => c.shown.name === name),
  };
}
const list = (r: { shown: { name: string; status: string }[] }) =>
  r.shown.map((s) => `${s.name} ${s.status}`);

describe("environment files", () => {
  it("are read as dotenv does", () => {
    const e = parseEnv(
      `# A=1\nexport B = two # note\nC="x # y\\n${"$"}{B}"\nD='${"$"}{B} raw'\nE=\nF=a#b\nG="multi\nline"\n  H=\`tick\`\nB=three\r\nI=${"$"}B-${"$"}{NOPE:-other}\nJ=pa${"$"}word`,
    );
    expect(e.has("A")).toBe(false);
    expect(e.get("B")).toMatchObject({ value: "three" });
    expect(e.get("E")!.value).toBe("");
    expect(e.get("F")!.value).toBe("a");
    expect(parseEnv("F=a#b", false).get("F")!.value).toBe("a#b");
    expect(e.get("G")!.value).toBe("multi\nline");
    expect(e.get("H")).toMatchObject({ value: "tick", line: 9 });
    const look = (n: string) =>
      e.has(n) ? { ...e.get(n)!, from: "x" } : undefined;
    expect(resolveVariable("C", look).value).toBe("x # y\nthree");
    expect(resolveVariable("D", look).value).toBe("${B} raw");
    expect(resolveVariable("I", look).value).toBe("three-other");
    // it is a password, not a variable
    expect(resolveVariable("J", look).value).toBe("pa$word");
  });
  it("a variable that leads to itself, and one that is not there", () => {
    const e = parseEnv("A=${B}\nB=${A}\nC=x${NOPE}");
    const look = (n: string) =>
      e.has(n) ? { ...e.get(n)!, from: "x" } : undefined;
    expect(resolveVariable("A", look)).toMatchObject({ missing: ["A"] });
    expect(resolveVariable("A", look).value).toBeUndefined();
    expect(resolveVariable("C", look)).toMatchObject({ missing: ["NOPE"] });
  });
  it("values in code: texts, variables with a default, and what only running it would tell", () => {
    const v = (name: string, or?: string) => ({
      is: "variable",
      name,
      ...(or !== undefined && { or }),
    });
    expect(expression("process.env.A!")).toEqual(v("A"));
    expect(expression("process.env['A'] ?? 'x'")).toEqual(v("A", "x"));
    expect(expression("parseInt(process.env.A || '5432', 10)")).toEqual(
      v("A", "5432"),
    );
    expect(expression("+process.env.A")).toEqual(v("A"));
    expect(expression("Number(process.env.A) || 5432")).toEqual(v("A", "5432"));
    expect(expression("configService.get<string>('DB_HOST', 'h')")).toEqual(
      v("DB_HOST", "h"),
    );
    expect(expression("this.config.getOrThrow('DB_HOST')")).toEqual(
      v("DB_HOST"),
    );
    expect(expression("configService.get('database.host')")).toEqual({
      is: "code",
    });
    expect(expression("os.environ.get('A', 'x')")).toEqual(v("A", "x"));
    expect(expression('os.environ["A"]')).toEqual(v("A"));
    expect(expression('ENV.fetch("A") { "x" }')).toEqual(v("A", "x"));
    expect(expression("env('A', default='x')")).toEqual(v("A", "x"));
    expect(
      expression("`postgres://${process.env.U}:${process.env.P ?? 'x'}@h/d`"),
    ).toEqual({ is: "template", value: "postgres://${U}:${P:-x}@h/d" });
    expect(expression("`postgres://${user()}@h/d`")).toEqual({ is: "code" });
    expect(expression("await secrets.load('db')")).toEqual({ is: "code" });
    expect(expression("isProd ? 'a' : 'b'")).toEqual({ is: "code" });
  });
});

describe("addresses", () => {
  const ok = (u: string) => {
    const p = parseUrl(u);
    return "ok" in p ? p.ok : p;
  };
  it("PostgreSQL with encoded signs, a port, SSL and an IPv6 host", () => {
    expect(
      ok(
        `postgresql://ann%40x:${S}%2F%23%3A%40@db.example.com:6543/shop%20one?sslmode=verify-full&sslrootcert=/etc/ca.pem`,
      ),
    ).toEqual({
      kind: "postgres",
      host: "db.example.com",
      port: 6543,
      database: "shop one",
      user: "ann@x",
      password: `${S}/#:@`,
      ssl: "verify",
      caFile: "/etc/ca.pem",
    });
    expect(ok("postgres://u@[::1]:5433/d?sslmode=disable")).toEqual({
      kind: "postgres",
      host: "::1",
      port: 5433,
      database: "d",
      user: "u",
      ssl: "off",
    });
    // the last @ ends the login
    expect(ok(`postgres://u:a@${S}@h/d`)).toMatchObject({
      host: "h",
      password: `a@${S}`,
    });
    expect(ok(`jdbc:postgresql://h:5432/d?user=u&password=${S}`)).toMatchObject(
      { host: "h", user: "u", password: S },
    );
    expect(ok(`postgresql+asyncpg://u:${S}@h/d`)).toMatchObject({
      kind: "postgres",
      host: "h",
    });
    expect(ok("postgresql:///d?host=/var/run/postgresql&user=u")).toMatchObject(
      { host: "/var/run/postgresql", database: "d", user: "u" },
    );
  });
  it("a password that breaks the address does not end up in another field", () => {
    for (const u of [
      `postgres://u:12/${S}@h/d`,
      `postgres://u:a/${S}@h:5432/d`,
      `postgres://u:#${S}@h/d`,
      `postgres://u:%${S}@h/d`,
      `postgres://u:${S}@h:port/d`,
      `postgres://u:${S}@a:1,b:2/d`,
    ]) {
      const p = parseUrl(u);
      expect(p, u).toHaveProperty("problem");
      expect(JSON.stringify(p)).not.toContain(S);
    }
  });
  it("SQLite: relative, whole, for Prisma and SQLAlchemy", () => {
    const file = (u: string) =>
      (parseUrl(u) as any).ok?.file ?? (parseUrl(u) as any).problem;
    expect(file("file:./dev.db")).toBe("./dev.db");
    expect(file("file:../x.db?connection_limit=1")).toBe("../x.db");
    expect(file("file:///srv/x.db")).toBe("/srv/x.db");
    expect(file("sqlite:///data/x.db")).toBe("data/x.db");
    expect(file("sqlite:////srv/x.db")).toBe("/srv/x.db");
    expect(file("sqlite:x%20y.db")).toBe("x y.db");
    expect(file("sqlite+aiosqlite:///./x.db")).toBe("./x.db");
    expect(file("sqlite:///C:/a/x.db")).toBe("C:/a/x.db");
    expect(file("sqlite://")).toMatch(/only in memory/);
    expect(file("sqlite::memory:")).toMatch(/only in memory/);
  });
  it("other databases are named, and other addresses are none", () => {
    expect(parseUrl(`mysql://u:${S}@h/d`)).toEqual({ other: "MySQL" });
    expect(parseUrl(`mongodb+srv://u:${S}@h/d`)).toEqual({ other: "MongoDB" });
    expect(isDatabaseUrl("https://example.com")).toBe(false);
    expect(
      parsePairs(`Host=h;Port=5433;Database=d;Username=u;Password="${S};x"`),
    ).toMatchObject({
      ok: { host: "h", port: 5433, user: "u", password: `${S};x` },
    });
    expect(
      parsePairs(`Server=.\\SQL;Database=d;User Id=u;Password=${S}`),
    ).toEqual({ other: "SQL Server" });
    expect(parsePairs("Data Source=app.db")).toMatchObject({
      ok: { kind: "sqlite", file: "app.db" },
    });
    expect(parsePairs(`host=h dbname=d user=u password='${S}'`)).toMatchObject({
      ok: { host: "h", database: "d", password: S },
    });
  });
});

describe("configurations of a project", () => {
  it("one address in .env, used by Prisma", async () => {
    const r = await find({
      ".env": `NODE_ENV=development\n# the database\nDATABASE_URL="postgresql://app:${S}%21@localhost:5433/shop?schema=public"\nAPI_URL=https://x\n`,
      "prisma/schema.prisma":
        'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
    });
    expect(r.shown).toEqual([
      {
        name: ".env:DATABASE_URL",
        status: "COMPLETE",
        kind: "postgres",
        host: "localhost",
        port: 5433,
        database: "shop",
        user: "app",
        hasPassword: true,
        ssl: "off",
        environment: "Development",
        evidence: [
          "Development: NODE_ENV in the same file says development",
          "Development: the server is on this computer",
        ],
        sources: ["prisma/schema.prisma:1", ".env:3"],
        variables: ["DATABASE_URL"],
        missing: [],
        notes: [],
      },
    ]);
    expect(r.all[0].settings).toMatchObject({ password: `${S}!` });
  });
  it("a NestJS module with TypeORM and its variables", async () => {
    const r = await find({
      ".env": `DB_HOST=127.0.0.1\nDB_PORT=5432\nDB_USERNAME=nest\nDB_PASSWORD='${S}#1'\nDB_DATABASE=focal\nJWT_SECRET=${S}jwt\n`,
      ".env.example":
        "DB_HOST=localhost\nDB_PORT=5432\nDB_USERNAME=\nDB_PASSWORD=\nDB_DATABASE=focal\n",
      "src/app.module.ts": `@Module({ imports: [TypeOrmModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    type: 'postgres',
    host: config.get<string>('DB_HOST'),
    port: +config.get('DB_PORT', 5432),
    username: config.get('DB_USERNAME'),
    password: config.get('DB_PASSWORD'),
    database: config.get('DB_DATABASE'),
    entities: [__dirname + '/**/*.entity{.ts,.js}'],
    ssl: config.get('DB_SSL') === 'true' ? { rejectUnauthorized: false } : false,
  }),
})] })
export class AppModule {}`,
    });
    expect(list(r)).toEqual([
      ".env:DB_* COMPLETE",
      ".env.example:DB_* TEMPLATE",
    ]);
    expect(r.shown[0]).toMatchObject({
      host: "127.0.0.1",
      database: "focal",
      user: "nest",
      hasPassword: true,
      sources: [
        "src/app.module.ts:3",
        ".env:1",
        ".env:2",
        ".env:3",
        ".env:4",
        ".env:5",
      ],
    });
    expect(r.all[0].settings!.password).toBe(`${S}#1`);
    expect(r.all[1].settings).toBeUndefined();
  });
  it("a value that only running the code would tell is not guessed", async () => {
    const r = await find({
      "src/data-source.ts": `import { DataSource } from "typeorm";\nexport default new DataSource({ type: "postgres", host: vault.read("host"), username: "u", password: loadSecret(), database: "d" });`,
    });
    expect(list(r)).toEqual(["src/data-source.ts UNSUPPORTED"]);
    expect(r.shown[0].notes[0]).toMatch(
      /host, password come from code, which is not run/,
    );
    expect(r.all[0].settings).toBeUndefined();
  });
  it("several files, and which one is for what", async () => {
    const r = await find({
      "package.json": '{"dependencies":{"pg":"8"}}',
      ".env": `DATABASE_URL=postgres://a:${S}1@localhost/shop_dev`,
      ".env.test": `DATABASE_URL=postgres://a:${S}2@localhost/shop_check`,
      ".env.production": `DATABASE_URL=postgres://a:${S}3@db.shop.example/shop?sslmode=require`,
      ".env.staging": "DATABASE_URL=${STAGING_URL}",
      ".env.sample": "DATABASE_URL=postgres://user:password@localhost/shop",
    });
    expect(
      r.shown.map((s) => `${s.name} ${s.status} ${s.environment}`),
    ).toEqual([
      ".env:DATABASE_URL COMPLETE Development",
      ".env.production:DATABASE_URL COMPLETE Production",
      ".env.test:DATABASE_URL COMPLETE Testing",
      ".env.staging:DATABASE_URL INCOMPLETE Staging",
      ".env.sample:DATABASE_URL TEMPLATE Development",
    ]);
    expect(r.by(".env.staging:DATABASE_URL")!.shown).toMatchObject({
      missing: ["STAGING_URL"],
    });
    expect(r.by(".env.production:DATABASE_URL")!.shown).toMatchObject({
      ssl: "require",
      evidence: ["Production: the file is called .env.production"],
    });
  });
  it("production is said even where the name sounds harmless", async () => {
    const r = await find({
      ".env": `APP_ENV=production\nDATABASE_URL=postgres://a:${S}@localhost/shop_test`,
    });
    expect(r.shown[0].environment).toBe("Production");
    expect(r.shown[0].evidence).toEqual(
      expect.arrayContaining([
        "Testing: the name of the database sounds like it, which is a weak sign",
      ]),
    );
  });
  it(".env.test takes what it does not say from .env, and .env.local goes before .env", async () => {
    const r = await find({
      ".env": `PGHOST=localhost\nPGUSER=u\nPGPASSWORD=${S}\nPGDATABASE=main`,
      ".env.test": "PGDATABASE=other",
      ".env.local": "PGPORT=6000\nPGDATABASE=mine",
    });
    expect(r.by(".env.test:PG*")!.settings).toMatchObject({
      database: "other",
      password: S,
      host: "localhost",
    });
    expect(r.by(".env.local:PG*")!.settings).toMatchObject({
      database: "mine",
      port: 6000,
    });
    expect(r.by(".env:PG*")!.shown.notes).toContain(
      ".env.local has other values, and most tools take those",
    );
  });
  it("what is missing is named, what is wrong is said without the value", async () => {
    const r = await find({
      ".env": `DB_HOST=db.example.com\nDB_NAME=shop\nDB_USER=u\nDB_PASSWORD=\nDB_PORT=54x${S}\n`,
      "a/package.json": "{}",
      "a/.env": `DATABASE_URL=postgres://u:x/${S}@h/d`,
      "b/package.json": "{}",
      "b/.env": `POSTGRES_HOST=postgres://u:${S}@h/d\nPOSTGRES_USER=u\nPOSTGRES_PASSWORD=${S}\nPOSTGRES_DB=d`,
      "c/package.json": "{}",
      "c/.env": `POSTGRES_USER=u\nPOSTGRES_PASSWORD=${S}\nPOSTGRES_DB=d`,
      "d/package.json": "{}",
      "d/.env": `DATABASE_URL=mysql://u:${S}@h/d`,
      "e/package.json": "{}",
      "e/.env": "DATABASE_URL=postgres://<user>:<password>@h/d",
    });
    expect(list(r).sort()).toEqual([
      ".env:DB_* INVALID",
      "a/.env:DATABASE_URL INVALID",
      "b/.env:POSTGRES_* INVALID",
      "c/.env:POSTGRES_* INCOMPLETE",
      "d/.env:DATABASE_URL UNSUPPORTED",
      "e/.env:DATABASE_URL TEMPLATE",
    ]);
    expect(r.by("c/.env:POSTGRES_*")!.shown.notes[0]).toBe("Missing: host.");
    expect(r.by("b/.env:POSTGRES_*")!.shown.host).toBeUndefined();
    expect(r.all.every((c) => !c.settings)).toBe(true);
  });
  it("the environment of the editor only for what a configuration asks for", async () => {
    const code = `import { Pool } from "pg";\nexport const pool = new Pool({ connectionString: process.env.SHOP_DATABASE_URL });`;
    const r = await find(
      { "src/db.ts": code },
      {
        SHOP_DATABASE_URL: `postgres://u:${S}@localhost/d`,
        DATABASE_URL: `postgres://other:${S}@h/x`,
      },
    );
    expect(list(r)).toEqual(["src/db.ts COMPLETE"]);
    expect(r.shown[0]).toMatchObject({
      database: "d",
      sources: ["src/db.ts:2", "the environment of the editor"],
    });
    expect((await find({ "src/db.ts": code })).shown[0]).toMatchObject({
      status: "INCOMPLETE",
      missing: ["SHOP_DATABASE_URL"],
    });
  });
  it("Django, SQLAlchemy, Rails, Laravel, Spring, .NET, Knex, Sequelize, docker compose", async () => {
    const r = await find({
      "dj/manage.py": "",
      "dj/requirements.txt": "django\n",
      "dj/shop/settings.py": `BASE_DIR = Path(__file__).resolve().parent.parent\nDATABASES = {\n  'default': {\n    'ENGINE': 'django.db.backends.postgresql',\n    'NAME': 'dj', 'USER': os.environ.get('DJ_USER', 'dju'), 'PASSWORD': '${S}', 'HOST': 'localhost', 'PORT': '5434',\n  }\n}\n`,
      "ror/Gemfile": "gem 'pg'",
      "ror/config/database.yml": `default: &default\n  adapter: postgresql\n  host: localhost\n  username: ror\n  password: <%= ENV["ROR_PASSWORD"] %>\ndevelopment:\n  <<: *default\n  database: ror_development\nproduction:\n  <<: *default\n  database: ror_production\n`,
      "ror/.env": `ROR_PASSWORD=${S}`,
      "lar/composer.json": "{}",
      "lar/.env": `APP_ENV=local\nDB_CONNECTION=pgsql\nDB_HOST=127.0.0.1\nDB_PORT=5432\nDB_DATABASE=lar\nDB_USERNAME=l\nDB_PASSWORD=${S}\nREDIS_HOST=127.0.0.1`,
      "spr/pom.xml": "<project/>",
      "spr/src/main/resources/application-dev.yml": `spring:\n  datasource:\n    url: jdbc:postgresql://\${DBH:localhost}:5432/spr\n    username: s\n    password: ${S}\n`,
      "net/x.csproj": "<Project/>",
      "net/appsettings.Development.json": `{\n // local\n "ConnectionStrings": { "Main": "Host=localhost;Database=net;Username=n;Password=${S}", "Lite": "Data Source=app.db" } }`,
      "net/app.db": "x",
      "kn/package.json": "{}",
      "kn/knexfile.js": `module.exports = {\n  development: { client: 'pg', connection: { host: 'localhost', user: 'k', password: '${S}', database: 'kn' } },\n  production: { client: 'pg', connection: process.env.KN_URL },\n};`,
      "seq/package.json": "{}",
      "seq/config/config.json": `{"development":{"username":"q","password":"${S}","database":"seq","host":"localhost","dialect":"postgres"},"test":{"username":"q","password":"${S}","database":"seq_test","host":"localhost","dialect":"mysql"}}`,
      "docker-compose.yml": `services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_USER: comp\n      POSTGRES_PASSWORD: \${COMP_PASSWORD:-${S}}\n    ports: ["5439:5432"]\n  web:\n    image: node\n`,
    });
    const s = (name: string) => r.by(name)?.shown;
    expect(s("dj/shop/settings.py")).toMatchObject({
      status: "COMPLETE",
      port: 5434,
      database: "dj",
      user: "dju",
    });
    expect(
      s("ror/config/database.yml:development") ?? s("ror/.env:ROR_PASSWORD"),
    ).toMatchObject({
      status: "COMPLETE",
      database: "ror_development",
      environment: "Development",
    });
    expect(r.shown.find((x) => x.database === "ror_production")).toMatchObject({
      environment: "Production",
    });
    expect(s("lar/.env:DB_*")).toMatchObject({
      status: "COMPLETE",
      kind: "postgres",
      database: "lar",
      environment: "Development",
    });
    expect(s("spr/src/main/resources/application-dev.yml")).toMatchObject({
      status: "COMPLETE",
      host: "localhost",
      database: "spr",
      user: "s",
      environment: "Development",
    });
    expect(s("net/appsettings.Development.json:Main")).toMatchObject({
      status: "COMPLETE",
      database: "net",
    });
    expect(s("net/appsettings.Development.json:Lite")).toMatchObject({
      status: "COMPLETE",
      kind: "sqlite",
      file: "net/app.db",
    });
    expect(s("kn/knexfile.js:development")).toMatchObject({
      status: "COMPLETE",
      database: "kn",
      environment: "Development",
    });
    expect(s("seq/config/config.json:development")).toMatchObject({
      status: "COMPLETE",
      database: "seq",
    });
    expect(s("seq/config/config.json:test")).toMatchObject({
      status: "UNSUPPORTED",
      other: "MySQL",
    });
    expect(s("docker-compose.yml:db")).toMatchObject({
      status: "COMPLETE",
      host: "localhost",
      port: 5439,
      database: "comp",
      user: "comp",
    });
  });
  it("the name of a compose service is no address for this computer", async () => {
    const r = await find({
      ".env": `DATABASE_URL=postgres://u:${S}@db:5432/d`,
      "docker-compose.yml": `services:\n  db:\n    image: postgres\n    environment: { POSTGRES_USER: u, POSTGRES_DB: d, POSTGRES_PASSWORD: ${S} }\n    ports: ["5433:5432"]\n`,
    });
    expect(r.by(".env:DATABASE_URL")!.shown.notes.join()).toContain(
      "db is a service of docker compose",
    );
    expect(r.by("docker-compose.yml:db")!.shown).toMatchObject({
      host: "localhost",
      port: 5433,
    });
  });
  it("the file of SQLite: relative to what reads it, never made, and said when it is outside", async () => {
    const outside = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "outside-")),
    );
    fs.writeFileSync(path.join(outside, "far.db"), "x");
    const r = await find({
      ".env":
        "DATABASE_URL=file:./dev.db\nCACHE_DB_PATH=./data/cache.db\nLOG_DATABASE_PATH=./data/none.db",
      "prisma/schema.prisma":
        'datasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n',
      "prisma/dev.db": "x",
      "data/cache.db": "x",
      "dj/manage.py": "",
      "dj/requirements.txt": "",
      "dj/shop/settings.py":
        "BASE_DIR = Path(__file__).resolve().parent.parent\nDATABASES = { 'default': { 'ENGINE': 'django.db.backends.sqlite3', 'NAME': BASE_DIR / 'db.sqlite3' } }",
      "dj/db.sqlite3": "x",
      "src/store.js":
        'const Database = require("better-sqlite3");\nmodule.exports = new Database(path.join(__dirname, "../data/app.sqlite"));',
      "data/app.sqlite": "x",
      "far/package.json": "{}",
      "far/.env": `SQLITE_PATH=${outside}/far.db`,
    });
    const s = (name: string) => r.by(name)?.shown;
    expect(s(".env:DATABASE_URL")).toMatchObject({
      status: "COMPLETE",
      file: "prisma/dev.db",
    });
    expect(s(".env:CACHE_DB_PATH")).toMatchObject({
      status: "COMPLETE",
      file: "data/cache.db",
    });
    expect(s(".env:LOG_DATABASE_PATH")).toMatchObject({ status: "INVALID" });
    expect(s(".env:LOG_DATABASE_PATH")!.notes[0]).toMatch(
      /does not exist\. It is not created/,
    );
    expect(fs.existsSync(path.join(dir, "data/none.db"))).toBe(false);
    expect(s("dj/shop/settings.py")).toMatchObject({
      status: "COMPLETE",
      file: "dj/db.sqlite3",
    });
    expect(s("src/store.js")).toMatchObject({
      status: "COMPLETE",
      file: "data/app.sqlite",
    });
    expect(s("far/.env:SQLITE_PATH")).toMatchObject({
      status: "COMPLETE",
      outside: true,
      file: path.join(outside, "far.db"),
    });
    fs.rmSync(outside, { recursive: true });
  });
  it("a link that leads out of the workspace is not read, and a path that climbs out is said", async () => {
    const outside = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "outside-")),
    );
    fs.writeFileSync(
      path.join(outside, "env"),
      `DATABASE_URL=postgres://u:${S}@h/d`,
    );
    fs.writeFileSync(path.join(outside, "x.db"), "x");
    fs.symlinkSync(path.join(outside, "env"), path.join(dir, ".env"));
    fs.symlinkSync(path.join(outside, "x.db"), path.join(dir, "linked.db"));
    const r = await find({
      ".env.local": "DB_PATH=./linked.db",
      "sub/package.json": "{}",
      "sub/.env": `DB_PATH=../../${path.basename(outside)}/x.db`,
    });
    expect(r.by(".env")!.shown).toMatchObject({
      status: "BLOCKED",
      notes: [
        "Not read: it is a link to a file outside of the workspace, which is not read.",
      ],
    });
    expect(r.by(".env.local:DB_PATH")!.shown).toMatchObject({
      outside: true,
      file: path.join(outside, "x.db"),
    });
    fs.rmSync(outside, { recursive: true });
  });
  it("one database that several files name is one, and .envrc is not run", async () => {
    const url = `postgres://u:${S}@localhost:5432/d`;
    const r = await find({
      ".env": `DATABASE_URL=${url}\nDIRECT_URL=${url}`,
      ".envrc": `export DATABASE_URL=$(cat ${S})`,
      "config/default.json": `{"db":{"host":"localhost","user":"u","password":"${S}","database":"d","client":"pg"}}`,
    });
    expect(list(r)).toEqual(["config/default.json:db COMPLETE"]);
    expect(r.shown[0].sources).toEqual([
      "config/default.json:1",
      ".env:1",
      ".env:2",
    ]);
    expect(r.notes).toEqual([
      ".envrc is a script of the shell and is not run or read.",
    ]);
  });
  it("nothing is there", async () => {
    expect(
      (
        await find({
          "src/a.ts": "export const host = 'x';",
          ".env": `API_KEY=${S}\nHOST=0.0.0.0\nPORT=3000`,
        })
      ).shown,
    ).toEqual([]);
  });
});
