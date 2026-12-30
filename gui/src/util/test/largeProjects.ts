/**
 * Two projects with files as long as real ones, for measuring what goes into a request.
 *
 * `requests`: the reported task with its real proportions: a spec of 447 lines, `output` in 168
 * lines of the modules alone. `orders`: a change that goes through six files of 300 to 500 lines.
 *
 * Every fact is one line the stand-in has to have read. `symbol` is what an outline or a search
 * shows of the place where it is, `lines` how much around it is needed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { PROJECT, writeRequestsProject } from "./requestsProject";

export interface Fact {
  file: string;
  needs: string;
  symbol: string;
}
type Git = (...args: string[]) => void;

const many = (n: number, line: (i: number) => string[]) =>
  Array.from({ length: n }, (_, i) => line(i)).flat();

function write(repo: string, file: string, lines: string[]) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), `${lines.join("\n")}\n`);
}

// ------------------------------------------------------------------ requests

const SPEC = PROJECT.spec.path;
const CONTROLLER = "src/requests/requests.controller.ts";
const ENTITY = "src/requests/entities/request.entity.ts";

export const REQUESTS_FACTS: Fact[] = [
  {
    file: SPEC,
    needs: PROJECT.spec.needs,
    symbol: "returns the details of a request",
  },
  {
    file: CONTROLLER,
    needs: "return this.details.of(id, { withOutput: true });",
    symbol: "getDetails",
  },
  {
    file: PROJECT.dto.path,
    needs: PROJECT.dto.needs,
    symbol: "RequestDetailsResponseDto",
  },
  {
    file: ENTITY,
    needs: "@Column({ type: 'jsonb' }) output: OutputAnswer;",
    symbol: "RequestEntity",
  },
  {
    file: PROJECT.seed.path,
    needs: PROJECT.seed.needs,
    symbol: "outputFieldKey",
  },
  {
    file: PROJECT.fixture.path,
    needs: PROJECT.fixture.needs,
    symbol: "SELECT_OUTPUT",
  },
];

export function writeLargeRequests(repo: string, git: Git) {
  writeRequestsProject(repo, git);
  const spec = [
    "import { client } from '../support/client';",
    "import { seedRequestDetails } from '../seeds/request-details.seed';",
    "",
    "describe('Requests (e2e)', () => {",
    ...many(6, (g) => [
      `  describe('list, group ${g}', () => {`,
      ...many(8, (i) => [
        `    it('lists requests of page ${g * 8 + i}', async () => {`,
        `      const list = await client.get('/v1/requests?page=${g * 8 + i}&size=20&sort=createdAt');`,
        "      expect(list.status).toBe(200);",
        `      expect(list.body.items).toHaveLength(${i + 1});`,
        `      expect(list.body.meta).toMatchObject({ page: ${g * 8 + i}, size: 20 });`,
        "    });",
        "",
      ]),
      "  });",
      "",
    ]),
  ];
  const details = [
    "  describe('details', () => {",
    "    it('returns the details of a request', async () => {",
    "      const seed = await seedRequestDetails();",
    "      const details = await client.get(`/v1/requests/${seed.id}`);",
    "      expect(details.status).toBe(200);",
    "      expect(details.body.fields).toBeDefined();",
    "    });",
    "  });",
  ];
  const pad = 447 - spec.length - details.length;
  write(repo, SPEC, [
    ...spec,
    ...details.slice(0, -1),
    ...many(Math.floor((pad - 1) / 5), (i) => [
      "",
      `    it('rejects the malformed id number ${i}', async () => {`,
      `      const res = await client.get('/v1/requests/not-an-id-${i}');`,
      "      expect(res.status).toBe(400);",
      "    });",
    ]),
    ...many((pad - 1) % 5, () => [""]),
    ...details.slice(-1),
    "});",
  ]);
  write(repo, CONTROLLER, [
    "import { Controller, Get, Param, Query } from '@nestjs/common';",
    "import { RequestDetailsResponseDto } from './dto/request-details.response.dto';",
    "",
    "@Controller('v1/requests')",
    "export class RequestsController {",
    "  constructor(private readonly details: any, private readonly lists: any) {}",
    "",
    ...many(28, (i) => [
      `  @Get('section-${i}')`,
      `  async listSection${i}(@Query('page') page: number, @Query('size') size: number) {`,
      `    const found = await this.lists.section(${i}, { page, size });`,
      "    return { items: found.items, meta: { page, size, total: found.total } };",
      "  }",
      "",
    ]),
    "  @Get(':id')",
    "  async getDetails(@Param('id') id: string): Promise<RequestDetailsResponseDto> {",
    "    return this.details.of(id, { withOutput: true });",
    "  }",
    "}",
  ]);
  write(repo, "test/support/client.ts", [
    "import request from 'supertest';",
    "",
    "const server = () => request(process.env.E2E_URL ?? 'http://localhost:3000');",
    "",
    "export const client = {",
    "  get: (url: string) => server().get(url),",
    "  post: (url: string, body?: object) => server().post(url).send(body),",
    "};",
  ]);
  write(repo, ENTITY, [
    "import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';",
    "",
    ...many(20, (i) => [
      `export class RequestPart${i} {`,
      `  @Column({ name: 'part_${i}_title', nullable: true }) title: string;`,
      `  @Column({ name: 'part_${i}_state', default: 'open' }) state: string;`,
      `  @Column({ name: 'part_${i}_order', type: 'int' }) order: number;`,
      "}",
      "",
    ]),
    "export interface OutputAnswer { id: string; name: string }",
    "",
    "@Entity('requests')",
    "export class RequestEntity {",
    "  @PrimaryGeneratedColumn('uuid') id: string;",
    "  @Column({ type: 'jsonb' }) output: OutputAnswer;",
    "}",
  ]);
  git("add", "-A");
  git("commit", "-q", "--amend", "--no-edit");
}

// -------------------------------------------------------------------- orders

export const ORDERS_REQUEST = `Cancelled orders lose their reason. When an order is cancelled with a reason, GET /v1/orders/:id has to return it as cancelReason.

Implement it from the repository to the response, add a focused unit test and run it.`;

const O = {
  service: "src/orders/orders.service.ts",
  repository: "src/orders/orders.repository.ts",
  controller: "src/orders/orders.controller.ts",
  mapper: "src/orders/orders.mapper.ts",
  types: "src/orders/orders.types.ts",
  spec: "test/orders/orders.service.spec.ts",
};
export const ORDERS_FILES = O;
export const ORDERS_TEST = "test/orders/cancel-reason.spec.ts";

export const ORDERS_FACTS: Fact[] = [
  {
    file: O.service,
    needs: "await this.orders.markCancelled(id);",
    symbol: "cancelOrder",
  },
  {
    file: O.repository,
    needs: "return this.db.update('orders', id, { status: 'cancelled' });",
    symbol: "markCancelled",
  },
  {
    file: O.controller,
    needs: "return this.service.cancelOrder(id, body.reason);",
    symbol: "cancel",
  },
  {
    file: O.mapper,
    needs: "return { id: row.id, status: row.status, total: row.total };",
    symbol: "toOrderResponse",
  },
  {
    file: O.types,
    needs: "export interface OrderResponse { id: string; status: string;",
    symbol: "OrderResponse",
  },
  {
    file: O.spec,
    needs: "const { service, db } = createOrdersFixture();",
    symbol: "cancels an order",
  },
];

/** The change, in the files it takes. */
export const ORDERS_EDITS: [string, string, string][] = [
  [
    O.repository,
    "  async markCancelled(id: string) {\n    return this.db.update('orders', id, { status: 'cancelled' });",
    "  async markCancelled(id: string, cancelReason?: string) {\n    return this.db.update('orders', id, { status: 'cancelled', cancelReason });",
  ],
  [
    O.service,
    "    await this.orders.markCancelled(id);",
    "    await this.orders.markCancelled(id, reason);",
  ],
  [
    O.mapper,
    "return { id: row.id, status: row.status, total: row.total };",
    "return { id: row.id, status: row.status, total: row.total, cancelReason: row.cancelReason };",
  ],
];

export function writeOrders(repo: string, git: Git) {
  const filler = (kind: string, n: number) =>
    many(n, (i) => [
      `  async ${kind}Batch${i}(filter: { from: string; to: string; size: number }) {`,
      `    const rows = await this.db.query('${kind}_${i}', { ...filter, archived: false });`,
      "    if (rows.length === 0) {",
      `      throw new Error('no ${kind} rows for batch ${i}');`,
      "    }",
      `    return rows.map((row: any) => ({ id: row.id, batch: ${i}, amount: row.amount }));`,
      "  }",
      "",
    ]);
  write(repo, O.service, [
    "import { OrdersRepository } from './orders.repository';",
    "import { toOrderResponse } from './orders.mapper';",
    "",
    "export class OrdersService {",
    "  constructor(private readonly orders: OrdersRepository, private readonly db: any) {}",
    "",
    ...filler("settle", 28),
    "  async cancelOrder(id: string, reason?: string) {",
    "    await this.orders.markCancelled(id);",
    "    return toOrderResponse(await this.orders.byId(id));",
    "  }",
    "",
    ...filler("refund", 26),
    "}",
  ]);
  write(repo, O.repository, [
    "export class OrdersRepository {",
    "  constructor(private readonly db: any) {}",
    "",
    ...filler("load", 22),
    "  async byId(id: string) {",
    "    return this.db.one('orders', id);",
    "  }",
    "",
    "  async markCancelled(id: string) {",
    "    return this.db.update('orders', id, { status: 'cancelled' });",
    "  }",
    "",
    ...filler("archive", 20),
    "}",
  ]);
  write(repo, O.controller, [
    "import { OrdersService } from './orders.service';",
    "",
    "export class OrdersController {",
    "  constructor(private readonly service: OrdersService, private readonly db: any) {}",
    "",
    ...filler("report", 30),
    "  async cancel(id: string, body: { reason?: string }) {",
    "    return this.service.cancelOrder(id, body.reason);",
    "  }",
    "",
    ...filler("export", 8),
    "}",
  ]);
  write(repo, O.mapper, [
    "import { OrderResponse } from './orders.types';",
    "",
    ...many(45, (i) => [
      `export function toPart${i}(row: any) {`,
      `  const label = row.label_${i} ?? 'part ${i}';`,
      `  const amount = Math.round((row.amount_${i} ?? 0) * 100) / 100;`,
      "  return { label, amount, currency: row.currency ?? 'EUR' };",
      "}",
      "",
    ]),
    "export function toOrderResponse(row: any): OrderResponse {",
    "  return { id: row.id, status: row.status, total: row.total };",
    "}",
  ]);
  write(repo, O.types, [
    ...many(60, (i) => [
      `export interface OrderPart${i} {`,
      `  label_${i}: string;`,
      `  amount_${i}: number;`,
      "}",
      "",
    ]),
    "export interface OrderResponse { id: string; status: string; total: number; cancelReason?: string }",
  ]);
  write(repo, "test/support/orders.fixture.ts", [
    "import { OrdersRepository } from '../../src/orders/orders.repository';",
    "import { OrdersService } from '../../src/orders/orders.service';",
    "",
    "/** The service on a database with one row, which `update` changes and `one` returns. */",
    "export function createOrdersFixture(row: Record<string, unknown> = {}) {",
    "  let saved: Record<string, unknown> = { id: 'o-1', status: 'open', total: 10, ...row };",
    "  const db = {",
    "    one: jest.fn(async () => saved),",
    "    query: jest.fn(async () => []),",
    "    update: jest.fn(async (_table: string, _id: string, values: object) => (saved = { ...saved, ...values })),",
    "  };",
    "  const repository = new OrdersRepository(db);",
    "  return { db, repository, service: new OrdersService(repository, db) };",
    "}",
  ]);
  write(repo, O.spec, [
    "import { createOrdersFixture } from '../support/orders.fixture';",
    "",
    "describe('OrdersService', () => {",
    ...many(48, (i) => [
      `  it('settles batch number ${i}', async () => {`,
      "    const { service } = createOrdersFixture();",
      `    const rows = await service.settleBatch${i % 28}({ from: 'a', to: 'b', size: ${i} });`,
      `    expect(rows).toHaveLength(${i});`,
      "  });",
      "",
    ]),
    "  it('cancels an order', async () => {",
    "    const { service, db } = createOrdersFixture();",
    "    const res = await service.cancelOrder('o-1');",
    "    expect(res.status).toBe('cancelled');",
    "    expect(db.update).toHaveBeenCalled();",
    "  });",
    "});",
  ]);
  git("add", "-A");
  git("commit", "-q", "-m", "feat: orders");
}

/**
 * Whether a cancellation keeps its reason, found out by running the code: there is more than one way
 * to write it.
 */
export async function cancelReasonReturned(repo: string): Promise<boolean> {
  const loaded = new Map<string, any>();
  const load = (file: string): any => {
    const known = loaded.get(file);
    if (known) return known;
    const exports = {};
    loaded.set(file, exports);
    const { outputText } = ts.transpileModule(
      fs.readFileSync(path.join(repo, file), "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
        },
      },
    );
    new Function("exports", "require", outputText)(exports, (name: string) =>
      load(`${path.posix.join(path.posix.dirname(file), name)}.ts`),
    );
    return exports;
  };
  try {
    const cancel = async (body: { reason?: string }) => {
      let row: object = { id: "o-1", status: "open", total: 10 };
      const db = {
        one: async () => row,
        query: async () => [],
        update: async (_: string, __: string, values: object) =>
          (row = { ...row, ...values }),
      };
      const { OrdersRepository } = load(O.repository);
      const { OrdersService } = load(O.service);
      const { OrdersController } = load(O.controller);
      const service = new OrdersService(new OrdersRepository(db), db);
      return new OrdersController(service, db).cancel("o-1", body);
    };
    const withReason = await cancel({ reason: "changed mind" });
    const without = await cancel({});
    return (
      withReason.cancelReason === "changed mind" &&
      withReason.status === "cancelled" &&
      !without.cancelReason
    );
  } catch (e) {
    console.warn("The orders code does not run", e);
    return false;
  }
}
