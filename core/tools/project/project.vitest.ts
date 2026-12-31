import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { projectIde } from "../../database/testIde";
import { Files, writeFiles } from "../../database/project/testProjects";
import { walkDirCache } from "../../indexing/walkDir";
import { getBaseToolDefinitions } from "..";
import { checkCall, runCall } from "../approval/boundary";
import { apiInspectImpl } from "../implementations/apiTools";
import { projectInspectImpl } from "../implementations/projectInspect";
import { forgetIndexes } from "../projectIndex/projectIndex";
import { routesIn } from "./routes";

const APP: Files = {
  "package.json":
    '{"dependencies":{"@nestjs/common":"^10.0.0"},"devDependencies":{"jest":"29"}}',
  "node_modules/@nestjs/common/package.json": '{"version":"10.3.0"}',
  "tsconfig.json": "{}",
  Dockerfile: "FROM node",
  "src/main.ts": `import { NestFactory } from "@nestjs/core";\nasync function boot() { const app = await NestFactory.create(AppModule); app.setGlobalPrefix("api"); await app.listen(process.env.PORT ?? 3000); }\n`,
  "src/auth/auth.controller.ts": `import { Controller, Post, Body, UseGuards, Get } from "@nestjs/common";
import { AuthService } from "./auth.service";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { LoginDto } from "./login.dto";
@ApiTags("auth")
@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}
  @Post("login")
  @ApiOperation({ summary: "x (y)" })
  login(@Body() dto: LoginDto) { return this.auth.login(dto); }

  @UseGuards(JwtAuthGuard)
  @Get("me")
  async me(@Req() req: any) { return req.user; }
}
`,
  "src/auth/auth.service.ts": `import { Injectable } from "@nestjs/common";\nimport { UsersService } from "../users/users.service";\n@Injectable()\nexport class AuthService {\n  constructor(private users: UsersService, private config: ConfigService) {}\n  login(dto: any) { return this.config.get<string>("JWT_SECRET"); }\n}\n`,
  "src/auth/jwt-auth.guard.ts": `import { Injectable } from "@nestjs/common";\nexport class JwtAuthGuard {}\n`,
  "src/auth/login.dto.ts": `export class LoginDto {\n  @IsEmail() email: string;\n  password: string;\n  remember?: boolean;\n}\n`,
  "src/users/users.service.ts": `import { User } from "./user.entity";\nexport class UsersService { find(id: string): User { return fetch(\`/users/\${id}\`) as any; } }\n`,
  "src/users/user.entity.ts": "export class User { id: string }\n",
  "src/users/users.controller.ts": `import { Controller, Get, Param, Query } from "@nestjs/common";\nimport { UsersService } from "./users.service";\n@Controller({ path: "users", version: undefined })\nexport class UsersController {\n  @Get() list(@Query("page") page: string, @Query("q") q: string) {}\n  @Get(":id") one(@Param("id") id: string) {}\n  @Delete(":id") remove(@Param("id") id: string) {}\n}\n`,
  "src/reports/monthly.ts":
    "export function monthly() { return 1; }\nexport const other = 2;\n",
  "test/auth.service.spec.ts": `import { AuthService } from "../src/auth/auth.service";\nit("logs in", () => { new AuthService({} as any, {} as any); });\n`,
  "web/client.ts":
    "export const me = () => fetch('/api/auth/me');\nexport const user = (id: string) => http.get(`/api/users/${id}`);\nexport const orders = (id: string) => http.get(`/api/users/${id}/orders`);\n",
  ".env": "JWT_SECRET=very-Secret-1\nPORT=3000\nOLD_FLAG=1\nEMPTY=\n",
  "openapi.yaml": `openapi: 3.0.3
info: { title: Shop, version: "1.0" }
servers: [{ url: https://shop.example/api }]
security: [{ bearer: [] }]
paths:
  /auth/login:
    post:
      operationId: login
      summary: Get a token
      security: []
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/Login" } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, required: [token], properties: { token: { type: string } } } } } } }
  /users:
    get:
      parameters: [{ name: page, in: query, schema: { type: integer } }]
      responses: { "200": { description: ok, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/User" } } } } } }
  /users/{userId}:
    get: { responses: { "200": { description: ok, content: { application/json: { schema: { $ref: "#/components/schemas/User" } } } } } }
    put: { responses: { "200": { description: ok } } }
  /health:
    get: { responses: { "200": { description: ok } } }
components:
  securitySchemes: { bearer: { type: http, scheme: bearer } }
  schemas:
    Login: { type: object, required: [email, password], properties: { email: { type: string, format: email }, password: { type: string }, otp: { type: string } } }
    User: { allOf: [{ $ref: "#/components/schemas/Base" }, { type: object, properties: { name: { type: string }, role: { enum: [admin, user] }, boss: { $ref: "#/components/schemas/User" } } }] }
    Base: { type: object, required: [id], properties: { id: { type: string } } }
`,
  "openapi.next.yaml": `openapi: 3.0.3
info: { title: Shop, version: "2.0" }
servers: [{ url: https://shop.example/api }]
paths:
  /auth/login:
    post:
      requestBody: { content: { application/json: { schema: { type: object, required: [email, password, otp], properties: { email: { type: string, format: email }, password: { type: string }, otp: { type: string } } } } } }
      responses: { "200": { description: ok, content: { application/json: { schema: { type: object, properties: { access: { type: string } } } } } } }
  /users:
    get:
      parameters: [{ name: page, in: query, required: true, schema: { type: integer } }, { name: size, in: query, schema: { type: integer } }]
      responses: { "200": { description: ok } }
  /teams: { get: { responses: { "200": { description: ok } } } }
`,
};

let ide: any;
let dir: string;
beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-")));
  writeFiles(dir, APP);
  forgetIndexes();
  walkDirCache.invalidate();
  ide = projectIde(dir).ide;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const extras = () =>
  ({
    ide,
    toolCallId: "t",
    config: { selectedModelByRole: { chat: { contextLength: 65536 } } },
  }) as any;
const project = async (args: any) =>
  (await projectInspectImpl(args, extras()))[0].content;
const api = async (args: any) =>
  (await apiInspectImpl({ spec: "openapi.yaml", ...args }, extras()))[0]
    .content;

describe("routes of the usual frameworks", () => {
  const list = (text: string, file: string) =>
    routesIn(text, file).map(
      (r) => `${r.method} ${r.path}${r.handler ? ` ${r.handler}` : ""}`,
    );
  it("Express, Fastify, Next.js", () => {
    expect(
      list(
        `const router = express.Router();\nrouter.get("/users/:id", auth, getUser);\nrouter.post('/users', (req, res) => {});\ncache.get("/x");\napp.use("/y", z);\n// app.get("/no", x)\nfastify.route({ method: "PUT", url: "/z/:a", handler });`,
        "a.js",
      ),
    ).toEqual(["GET /users/{id} getUser", "POST /users", "PUT /z/{a}"]);
    expect(
      list(
        "export async function GET() {}\nexport const POST = 1;",
        "src/app/(shop)/orders/[id]/route.ts",
      ),
    ).toEqual(["GET /orders/{id} GET", "POST /orders/{id} POST"]);
    expect(
      list("export default function h() {}", "pages/api/users/[id].ts"),
    ).toEqual(["ALL /api/users/{id}"]);
  });
  it("FastAPI, Flask, Django", () => {
    expect(
      list(
        `router = APIRouter(prefix="/items", tags=["x"])\n@router.get("/{item_id}", response_model=Item)\nasync def read(item_id: int): ...\n@app.route("/form/<int:n>", methods=["GET", "POST"])\ndef form(n): ...`,
        "a.py",
      ),
    ).toEqual([
      "GET /items/{item_id} read",
      "GET /form/{n} form",
      "POST /form/{n} form",
    ]);
    expect(
      list(
        `urlpatterns = [path("users/<int:pk>/", views.user), re_path(r"^old/(?P<y>[0-9]{4})/$", views.old), path("x/", include("y"))]`,
        "urls.py",
      ),
    ).toEqual(["ALL /users/{pk} views.user", "ALL /old/{y} views.old"]);
  });
  it("Spring, ASP.NET, Laravel, Rails, Go", () => {
    expect(
      list(
        `@RestController\n@RequestMapping("/orders")\npublic class C {\n  @GetMapping("/{id}")\n  public Order one(@PathVariable long id) { }\n  @PostMapping\n  public Order add() { }\n}`,
        "C.java",
      ),
    ).toEqual(["GET /orders/{id} one", "POST /orders add"]);
    expect(
      list(
        `[Route("api/[controller]")]\npublic class UsersController { [HttpGet("{id:int}")] public X Get(int id) {} [HttpPost] public X P() {} }`,
        "U.cs",
      ),
    ).toEqual(["GET /api/users/{id}", "POST /api/users"]);
    expect(
      list(
        `Route::get('/users/{id}', [UserController::class, 'show']);`,
        "routes/web.php",
      ),
    ).toEqual(["GET /users/{id} UserController.show"]);
    expect(
      list(
        `Rails.application.routes.draw do\n  get "/x", to: "a#b"\n  resources :posts, only: [:index, :show]\nend`,
        "config/routes.rb",
      ),
    ).toEqual([
      "GET /x a#b",
      "GET /posts posts#index",
      "GET /posts/{id} posts#show",
    ]);
    expect(
      list(
        `r.GET("/a/:id", h.Get)\nmux.HandleFunc("POST /b", post)\nm.Get("key")`,
        "m.go",
      ),
    ).toEqual(["GET /a/{id} h.Get", "POST /b post"]);
  });
});

describe("the project", () => {
  it("a feature from the route to the tests", async () => {
    const t = await project({ what: "feature", name: "authentication" });
    expect(t).toMatch(
      /Routes \(all under \/api\):\n  POST \/auth\/login → AuthController\.login, src\/auth\/auth\.controller\.ts:9/,
    );
    expect(t).toContain("GET /auth/me → AuthController.me");
    expect(t).toMatch(
      /Guards and middleware:\n  src\/auth\/jwt-auth\.guard\.ts: JwtAuthGuard:2/,
    );
    expect(t).toMatch(
      /Services:\n  src\/auth\/auth\.service\.ts: AuthService:4/,
    );
    expect(t).toMatch(
      /One step away:\n[^]*src\/users\/users\.service\.ts \(used by auth\.service\.ts\)/,
    );
    expect(t).toMatch(
      /Tests:\n  test\/auth\.service\.spec\.ts \(imports auth\.service\.ts\)/,
    );
    expect(t).toMatch(/No test imports: .*src\/auth\/auth\.controller\.ts/);
    expect(await project({ what: "feature", name: "payments" })).toMatch(
      /Nothing in the source is called like "payments"/,
    );
    await expect(project({ what: "feature" })).rejects.toThrow(
      /`name` is missing/,
    );
  });
  it("variables by name, and never a value", async () => {
    const t = await project({ what: "environment" });
    expect(t).toMatch(
      /JWT_SECRET: src\/auth\/auth\.service\.ts:6; set in \.env/,
    );
    expect(t).toMatch(/PORT: src\/main\.ts:2/);
    expect(t).toMatch(
      /not read under this name in the source: OLD_FLAG, EMPTY/,
    );
    expect(t).not.toContain("very-Secret");
  });
  it("a package, the configuration, what no test reaches", async () => {
    const d = await project({ what: "dependency", name: "@nestjs/common" });
    expect(d).toMatch(/^@nestjs\/common .*10/);
    expect(d).toMatch(/Injectable \(2\)/);
    expect(d).toContain("src/auth/auth.controller.ts:1");
    const c = await project({ what: "configuration" });
    expect(c).toMatch(/Containers: Dockerfile/);
    expect(c).toMatch(/API contract: openapi/);
    const u = await project({ what: "untested" });
    expect(u).toMatch(
      /src\/reports\/monthly\.ts: used by 0 files; no test reaches it/,
    );
    expect(u).toMatch(
      /src\/users\/users\.service\.ts: used by 2 files; a test reaches it through another file/,
    );
    expect(u).not.toMatch(/auth\.service\.ts:/);
  });
});

describe("the API", () => {
  it("what is described", async () => {
    expect(await api({})).toMatch(
      /openapi\.yaml: Shop 1\.0, OpenAPI 3\.0\.3\n5 endpoints, 3 schemas, all under \/api/,
    );
    const e = await api({ what: "endpoint", endpoint: "POST /auth/login" });
    expect(e).toMatch(/Access: open/);
    expect(e).toMatch(
      /Body \(application\/json\): Login\n  email: string \(email\)\n  password: string\n  otp\?: string/,
    );
    // of allOf, one that contains itself, and an address as it is used
    const u = await api({ what: "endpoint", endpoint: "GET /api/users/12" });
    expect(u).toMatch(
      /200: ok, User\n    id: string\n    name\?: string\n    role\?: "admin" \| "user"\n    boss\?: User/,
    );
    await expect(
      api({ what: "endpoint", endpoint: "/users/{id}" }),
    ).rejects.toThrow(/has several: GET \/users\/\{userId\}, PUT/);
    await expect(api({ what: "endpoint", endpoint: "/user" })).rejects.toThrow(
      /Similar: GET \/users/,
    );
  });
  it("against the source", async () => {
    const t = await api({ what: "compare" });
    expect(t).toMatch(/3 of 5 endpoints have one/);
    expect(t).toMatch(
      /PUT \/users\/\{userId\}: the source has only DELETE, GET for it/,
    );
    expect(t).toMatch(/- GET \/health/);
    expect(t).toMatch(
      /In the source, but not described \(2\):\n  - GET \/auth\/me[^\n]*\n  - DELETE \/users\/\{id\}/,
    );
    expect(t).toMatch(
      /POST \/auth\/login: otp only in the description; remember only in LoginDto \(src\/auth\/login\.dto\.ts:1\)/,
    );
    expect(t).toMatch(
      /GET \/users: UsersController\.list reads q from the query, which is not described/,
    );
  });
  it("two versions, and what would break a client", async () => {
    const t = await api({
      what: "compare_versions",
      with: "openapi.next.yaml",
    });
    const [breaking, other] = t.split("Other differences");
    expect(breaking).toMatch(/otp in the body is required now/);
    expect(breaking).toMatch(/the answer has no token any more/);
    expect(breaking).toMatch(/parameter page is required now/);
    expect(breaking).toMatch(/GET \/users\/\{userId\} is gone/);
    expect(other).toMatch(/new parameter size/);
    expect(other).toMatch(/GET \/teams is new/);
  });
  it("who asks for an endpoint", async () => {
    const t = await api({ what: "callers", endpoint: "GET /users/{id}" });
    expect(t).toContain("web/client.ts:2");
    expect(t).toContain("src/users/users.service.ts:2");
    expect(t).not.toContain("client.ts:3");
  });
  it("several descriptions have to be named, and another file is none", async () => {
    await expect(api({ spec: undefined })).rejects.toThrow(
      /There are several: openapi\.yaml, openapi\.next\.yaml/,
    );
    await expect(api({ spec: "package.json" })).rejects.toThrow(
      /is no OpenAPI or Swagger description/,
    );
  });
});

describe("one request", () => {
  const tool = getBaseToolDefinitions().find(
    (t) => t.function.name === "api_request",
  )!;
  let server: http.Server;
  let base: string;
  const got: {
    method?: string;
    url?: string;
    body: string;
    headers: http.IncomingHttpHeaders;
  }[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        got.push({
          method: req.method,
          url: req.url,
          body,
          headers: req.headers,
        });
        if (req.url === "/slow") return;
        if (req.url === "/away")
          return void res
            .writeHead(302, { location: "http://elsewhere.example/" })
            .end();
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: 7,
            access_token: "tok-Secret",
            nested: { password: "pw-Secret" },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    (server as any).closeAllConnections();
    server.close();
  });
  let n = 0;
  const call = async (args: any, o: { auto?: boolean; id?: string } = {}) => {
    const id = o.id ?? `r${++n}`;
    const processed: any = await checkCall(tool, args, ide, id);
    const r: any = await runCall(
      tool,
      {
        id,
        type: "function",
        function: { name: "api_request", arguments: JSON.stringify(args) },
      },
      { ...extras(), tool, toolCallId: id, fetch } as any,
      o.auto
        ? { auto: true }
        : {
            planId: processed.plan.id,
            fingerprint: processed.plan.fingerprint,
          },
    );
    return {
      plan: processed.plan,
      text: r.contextItems[0]?.content as string,
      error: r.errorMessage as string | undefined,
      ask: r.ask,
    };
  };
  it("is sent as it was shown, and an answer has no tokens in it", async () => {
    expect(
      tool.evaluateToolCallPolicy!("allowedWithoutPermission", {}, {}),
    ).toBe("allowedWithPermission");
    const r = await call({
      method: "post",
      url: `${base}/users?x=1`,
      headers: { Authorization: "Bearer abc-Secret" },
      body: { name: "Ann", login: { password: "typed-Secret" } },
    });
    expect(r.plan.shown.request).toMatchObject({
      method: "POST",
      local: true,
      body: '{\n  "name": "Ann",\n  "login": {\n    "password": "•••"\n  }\n}',
      headers: expect.arrayContaining([
        { name: "Authorization", value: "•••" },
      ]),
    });
    expect(got.at(-1)).toMatchObject({
      method: "POST",
      url: "/users?x=1",
      body: '{"name":"Ann","login":{"password":"typed-Secret"}}',
      headers: { "content-type": "application/json" },
    });
    expect(r.text).toMatch(/Answer: 201 Created, \d+ ms, application\/json/);
    expect(r.text).toContain('"id": 7');
    expect(r.text).not.toMatch(/Secret/);
  });
  it("is asked for every time, a GET too, and a redirect is not followed", async () => {
    const before = got.length;
    expect((await call({ url: `${base}/x` }, { auto: true })).ask?.kind).toBe(
      "request",
    );
    expect(got.length).toBe(before);
    expect((await call({ url: `${base}/away` })).text).toContain(
      "leads on to http://elsewhere.example/, which was not followed",
    );
  });
  it("what is not sent at all", async () => {
    for (const [args, why] of [
      [{ url: "file:///etc/passwd" }, /Only http/],
      [{ url: "/users" }, /whole address/],
      [{ url: "http://u:p@x.example/" }, /login in it/],
      [{ url: "http://169.254.169.254/latest" }, /machine itself/],
      [
        { url: `${base}/x`, headers: { Authorization: "$TOKEN" } },
        /names a variable/,
      ],
      [{ url: `${base}/x`, headers: { "X\nY": "1" } }, /cannot be sent/],
      [{ url: `${base}/x`, body: "a" }, /GET has no body/],
    ] as const)
      await expect(call(args)).rejects.toThrow(why);
  });
  it("nobody there, and Stop", async () => {
    expect((await call({ url: "http://127.0.0.1:1/" })).error).toMatch(
      /did not answer .*is the server running/,
    );
    const { cancelWeb } = await import("../web/pages");
    const t = setInterval(() => cancelWeb("stop-it"), 50);
    const r = await call({ url: `${base}/slow` }, { id: "stop-it" });
    clearInterval(t);
    expect(r.error).toBeTruthy();
    expect(r.text).toBeUndefined();
  });
});
