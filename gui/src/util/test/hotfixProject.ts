/**
 * The task that was reported from a real project, with its proportions: a spec of about 650 dense
 * lines, a seed of 370, a fixture of 170, a repository, an enum, and rules of the user that take
 * about 3,000 tokens of every request. What has to be known for the test is spread over all of them,
 * so it only works if what was read is still there when the test is written.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Fact } from "./largeProjects";

type Git = (...args: string[]) => void;
export const HOTFIX = {
  spec: "test/requests/requests.e2e-spec.ts",
  seed: "test/seeds/request-context-fields.seed.ts",
  fixture: "test/fixtures/context-field-object.fixture.ts",
  repository: "src/v1/context/repositories/context-field.repository.ts",
  types: "src/v1/context/enums/context-field-type.enum.ts",
  dto: "src/v1/requests/dto/request-output.dto.ts",
} as const;

export const HOTFIX_REQUEST = `i want u to create me a test

for that u can checkout the last commit on this branch, which contains the bug fix that i made

and aftre i want u to create test based on this description

checkout how other tests are made and add it to additional one in the same style

Create autotest for | HOT - FIX | Data is displayed in an incorrect format on the output field on the [Request details] page

Check that GET /v1/requests/:id returns the output field answer in the correct format: { "value": { "id": "id", "name": "string" } }
Check that value contains the answer object with id and name properties.
Check that the id and name at the root level match the corresponding values inside value.`;

export const HOTFIX_FACTS: Fact[] = [
  {
    file: HOTFIX.spec,
    needs: "const seeder = new RequestContextFieldsSeed(app.get(DataSource));",
    symbol: "Requests (e2e)",
  },
  {
    file: HOTFIX.spec,
    needs:
      "const seeded = await seeder.seedObjectField(ctx, 'supplier', 'output');",
    symbol: "returns the supplier of the output field",
  },
  {
    file: HOTFIX.seed,
    needs:
      "async seedObjectField(ctx: SeedContext, key: ObjectFieldKey, direction: 'input' | 'output') {",
    symbol: "seedObjectField",
  },
  {
    file: HOTFIX.fixture,
    needs:
      "contact: { key: 'contact', type: ContextFieldTypeEnum.object, valueType: ContextFieldValueTypeEnum.contact },",
    symbol: "CONTEXT_FIELD_OBJECT_FIXTURES",
  },
  {
    file: HOTFIX.repository,
    needs:
      "return { id: entity.id, name: entity.name, value: { id: entity.id, name: entity.name } };",
    symbol: "toObjectAnswer",
  },
  {
    file: HOTFIX.types,
    needs: "export enum ContextFieldValueTypeEnum {",
    symbol: "ContextFieldValueTypeEnum",
  },
  {
    file: HOTFIX.dto,
    needs: "export class RequestOutputAnswerDto {",
    symbol: "RequestOutputAnswerDto",
  },
];

/** Rules as people write them for a test engineer. */
export const HOTFIX_RULES = [
  "You are a senior NestJS test engineer. Tests verify behaviour, not implementation.",
  ...Array.from(
    { length: 95 },
    (_, i) =>
      `- ${["Seeds", "Fixtures", "Factories", "Assertions", "Requests"][i % 5]} ${i}: use the helpers that exist in test/, do not repeat their setup, and compare whole objects where the response is small (${i}).`,
  ),
].join("\n");

const many = (n: number, f: (i: number) => string[]) =>
  Array.from({ length: n }, (_, i) => f(i)).flat();

export function writeHotfix(repo: string, git: Git) {
  const write = (file: string, lines: string[]) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), `${lines.join("\n")}\n`);
  };
  const test = (title: string, body: string[]) => [
    `    it('${title}', async () => {`,
    ...body.map((l) => `      ${l}`),
    "    });",
    "",
  ];
  write(HOTFIX.spec, [
    "import { INestApplication } from '@nestjs/common';",
    "import * as request from 'supertest';",
    "import { DataSource } from 'typeorm';",
    "import { createTestApp, SeedContext } from '../support/app';",
    "import { CONTEXT_FIELD_OBJECT_FIXTURES } from '../fixtures/context-field-object.fixture';",
    "import { RequestContextFieldsSeed } from '../seeds/request-context-fields.seed';",
    "",
    "describe('Requests (e2e)', () => {",
    "  let app: INestApplication;",
    "  let ctx: SeedContext;",
    "",
    "  beforeAll(async () => {",
    "    app = await createTestApp();",
    "    const seeder = new RequestContextFieldsSeed(app.get(DataSource));",
    "    ctx = await seeder.context({ company: 'focal', user: 'owner@focal.test' });",
    "  });",
    "",
    ...many(5, (g) => [
      `  describe('POST /v1/requests, case ${g}', () => {`,
      ...many(7, (i) =>
        test(`creates a request with ${g * 7 + i} context fields`, [
          `const payload = { title: 'Request ${g * 7 + i}', workflowId: ctx.workflow.id, contextFields: ctx.fields.slice(0, ${i}) };`,
          "const response = await request(app.getHttpServer()).post('/v1/requests').set(ctx.auth).send(payload);",
          "expect(response.status).toBe(201);",
          "expect(response.body).toMatchObject({ id: expect.any(String), title: payload.title });",
          `expect(response.body.contextFields).toHaveLength(${i});`,
        ]),
      ),
      "  });",
      "",
    ]),
    "  describe('GET /v1/requests/:id', () => {",
    ...many(12, (i) =>
      test(`returns section ${i} of the request`, [
        `const seeded = await seeder.seedSection(ctx, ${i});`,
        "const response = await request(app.getHttpServer()).get(`/v1/requests/${seeded.requestId}`).set(ctx.auth);",
        "expect(response.status).toBe(200);",
        `expect(response.body.sections[${i}]).toEqual({ id: seeded.sectionId, title: seeded.title, position: ${i} });`,
      ]),
    ),
    ...test("returns the supplier of the output field", [
      "const seeded = await seeder.seedObjectField(ctx, 'supplier', 'output');",
      "const response = await request(app.getHttpServer()).get(`/v1/requests/${seeded.requestId}`).set(ctx.auth);",
      "const field = response.body.outputFields.find(({ id }) => id === seeded.fieldId);",
      "expect(response.status).toBe(200);",
      "expect(field.answer).toMatchObject({ id: seeded.supplier.id, name: seeded.supplier.name });",
    ]),
    "  });",
    "",
    "  describe('PATCH /v1/requests/:id', () => {",
    ...many(20, (i) =>
      test(`updates field ${i}`, [
        `const seeded = await seeder.seedSection(ctx, ${i});`,
        `const response = await request(app.getHttpServer()).patch(\`/v1/requests/\${seeded.requestId}\`).set(ctx.auth).send({ title: 'New ${i}' });`,
        "expect(response.status).toBe(200);",
        `expect(response.body.title).toBe('New ${i}');`,
      ]),
    ),
    "  });",
    "});",
  ]);
  write(HOTFIX.seed, [
    "import { DataSource } from 'typeorm';",
    "import { ContactFactory, ContextFieldFactory, RequestFactory, SupplierFactory } from '../factories';",
    "import { CONTEXT_FIELD_OBJECT_FIXTURES, ObjectFieldKey } from '../fixtures/context-field-object.fixture';",
    "",
    "export class RequestContextFieldsSeed {",
    "  constructor(private readonly dataSource: DataSource) {}",
    "",
    ...many(24, (i) => [
      `  async seedPart${i}(ctx: SeedContext) {`,
      `    const field = await new ContextFieldFactory(this.dataSource).create({ key: 'part_${i}', companyId: ctx.company.id });`,
      `    const request = await new RequestFactory(this.dataSource).create({ workflowId: ctx.workflow.id, title: 'Part ${i}' });`,
      `    await this.dataSource.getRepository('request_context_field').save({ requestId: request.id, fieldId: field.id, value: 'v${i}' });`,
      "    return { requestId: request.id, fieldId: field.id };",
      "  }",
      "",
    ]),
    "  async seedObjectField(ctx: SeedContext, key: ObjectFieldKey, direction: 'input' | 'output') {",
    "    const fixture = CONTEXT_FIELD_OBJECT_FIXTURES[key];",
    "    const field = await new ContextFieldFactory(this.dataSource).create({ ...fixture, direction, companyId: ctx.company.id });",
    "    const supplier = await new SupplierFactory(this.dataSource).create({ companyId: ctx.company.id });",
    "    const contact = await new ContactFactory(this.dataSource).create({ supplierId: supplier.id });",
    "    const request = await new RequestFactory(this.dataSource).create({ workflowId: ctx.workflow.id, supplierId: supplier.id });",
    "    await this.dataSource.getRepository('request_context_field').save({ requestId: request.id, fieldId: field.id, value: key === 'contact' ? contact.id : supplier.id });",
    "    return { requestId: request.id, fieldId: field.id, supplier, contact };",
    "  }",
    "",
    ...many(25, (i) => [
      `  async clear${i}(ctx: SeedContext) {`,
      `    await this.dataSource.getRepository('table_${i}').delete({ companyId: ctx.company.id });`,
      `    await this.dataSource.getRepository('table_${i}_history').delete({ companyId: ctx.company.id });`,
      "    return true;",
      "  }",
      "",
    ]),
    "}",
  ]);
  write(HOTFIX.fixture, [
    "import { ContextFieldTypeEnum, ContextFieldValueTypeEnum } from '../../src/v1/context/enums/context-field-type.enum';",
    "",
    "export const CONTEXT_FIELD_OBJECT_FIXTURES = {",
    ...many(40, (i) => [
      `  object_${i}: {`,
      `    key: 'object_${i}', type: ContextFieldTypeEnum.object, label: 'Object ${i}', required: ${i % 2 === 0},`,
      `    options: { searchable: true, multiple: ${i % 3 === 0}, placeholder: 'Choose object ${i}' },`,
      "  },",
    ]),
    "  supplier: { key: 'supplier', type: ContextFieldTypeEnum.object, valueType: ContextFieldValueTypeEnum.supplier },",
    "  contact: { key: 'contact', type: ContextFieldTypeEnum.object, valueType: ContextFieldValueTypeEnum.contact },",
    "} as const;",
    "",
    "export type ObjectFieldKey = keyof typeof CONTEXT_FIELD_OBJECT_FIXTURES;",
  ]);
  write(HOTFIX.types, [
    "export enum ContextFieldTypeEnum {",
    ...many(20, (i) => [`  type_${i} = 'type_${i}',`]),
    "  object = 'object',",
    "}",
    "",
    "export enum ContextFieldValueTypeEnum {",
    ...many(30, (i) => [`  value_${i} = 'value_${i}',`]),
    "  supplier = 'supplier',",
    "  contact = 'contact',",
    "}",
  ]);
  write(HOTFIX.dto, [
    ...many(14, (i) => [
      `export class RequestSection${i}Dto {`,
      "  @ApiProperty({ type: String, format: 'uuid' }) id: string;",
      `  @ApiProperty({ type: String, example: 'Section ${i}' }) title: string;`,
      "}",
      "",
    ]),
    "export class RequestOutputAnswerDto {",
    "  @ApiProperty({ type: String, format: 'uuid' }) id: string;",
    "  @ApiProperty({ type: String }) name: string;",
    "  @ApiProperty({ type: () => AnswerValueDto }) value: AnswerValueDto;",
    "}",
  ]);
  const repository = (answer: string) => [
    "import { Injectable } from '@nestjs/common';",
    "",
    "@Injectable()",
    "export class ContextFieldRepository {",
    ...many(55, (i) => [
      `  async findPart${i}(companyId: string, ids: string[]) {`,
      `    const rows = await this.manager.createQueryBuilder(ContextFieldEntity, 'field').where('field.company_id = :companyId', { companyId }).andWhere('field.part = ${i}').getMany();`,
      "    return rows.filter(({ id }) => ids.includes(id)).map((row) => this.toAnswer(row));",
      "  }",
      "",
    ]),
    "  toObjectAnswer(entity: { id: string; name: string }) {",
    `    ${answer}`,
    "  }",
    "}",
  ];
  write(HOTFIX.repository, repository("return entity.name;"));
  git("add", ".");
  git("commit", "-qm", "FPF-38700 context fields");
  write(
    HOTFIX.repository,
    repository(
      "return { id: entity.id, name: entity.name, value: { id: entity.id, name: entity.name } };",
    ),
  );
  git("add", ".");
  git("commit", "-qm", "FPF-38807 HOT-FIX output field answer format");
}
