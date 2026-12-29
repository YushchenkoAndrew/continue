/**
 * A small API project with the shape of a real task: a bug fix in the last commit, tests with their
 * own style, seeds, fixtures, a factory. Files are as long as such files are, because how much fits
 * into a request is the point. Each has one line (`needs`) without which the new test cannot be
 * written correctly.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const REQUEST_TEXT = `I want you to create an autotest. Check out the last commit on this branch containing my bug fix. Then inspect how other tests are made and add another test in the same style.

HOT - FIX: Data is displayed in an incorrect format on the output field on the Request details page.

Check that GET /v1/requests/:id returns the output field answer in the correct format:

{
  'value': {
    'id': 'id',
    'name': 'string'
  }
}

Check that value contains the answer object with id and name properties.

Check that the id and name at the root level match the corresponding values inside value.

Check that the response data is correctly displayed as an answer in the output field on the Request details page.`;

const many = (n: number, line: (i: number) => string[]) =>
  Array.from({ length: n }, (_, i) => line(i)).flat();

export const PROJECT = {
  spec: {
    path: "test/requests/requests.e2e-spec.ts",
    needs: "const details = await client.get(`/v1/requests/${seed.id}`)",
    text: () =>
      [
        "import { client } from '../support/client';",
        "import { seedRequestDetails } from '../seeds/request-details.seed';",
        "",
        "describe('Requests (e2e)', () => {",
        ...many(24, (i) => [
          `  it('lists requests of page ${i}', async () => {`,
          `    const list = await client.get('/v1/requests?page=${i}');`,
          "    expect(list.status).toBe(200);",
          `    expect(list.body.items).toHaveLength(${i + 1});`,
          "  });",
          "",
        ]),
        "  it('returns the details of a request', async () => {",
        "    const seed = await seedRequestDetails();",
        "    const details = await client.get(`/v1/requests/${seed.id}`);",
        "    expect(details.status).toBe(200);",
        "    expect(details.body.fields).toBeDefined();",
        "  });",
        "});",
        "",
      ].join("\n"),
  },
  seed: {
    path: "test/seeds/request-details.seed.ts",
    needs: "outputFieldKey: 'approved_vendor'",
    text: () =>
      [
        "import { insert } from '../support/db';",
        "import { contextFieldSeed } from './context-field.seed';",
        "",
        "export async function seedRequestDetails() {",
        "  return insert('requests', {",
        ...many(90, (i) => [`    column_${i}: 'value ${i}',`]),
        "    outputFieldKey: 'approved_vendor',",
        "    contextFields: [contextFieldSeed('approved_vendor')],",
        ...many(40, (i) => [`    audit_${i}: null,`]),
        "  });",
        "}",
        "",
      ].join("\n"),
  },
  dto: {
    path: "src/requests/dto/request-details.response.dto.ts",
    needs: "output: { id: string; name: string; value: AnswerDto }",
    text: () =>
      [
        "import { ApiProperty } from '../../support/swagger';",
        "",
        ...many(16, (i) => [
          `export class Section${i}Dto {`,
          "  @ApiProperty()",
          `  title${i}: string;`,
          "}",
          "",
        ]),
        "export class RequestDetailsResponseDto {",
        "  @ApiProperty()",
        "  id: string;",
        "",
        "  @ApiProperty({ description: 'answer of the output field' })",
        "  output: { id: string; name: string; value: AnswerDto };",
        "}",
        "",
        "export class AnswerDto {",
        "  id: string;",
        "  name: string;",
        "}",
        "",
      ].join("\n"),
  },
  contextSeed: {
    path: "test/seeds/context-field.seed.ts",
    needs: "answer: { id: 'vendor-1', name: 'Acme' }",
    text: () =>
      [
        "import { contextFieldFixture } from '../fixtures/context-field.fixture';",
        "",
        "export const contextFieldSeed = (key: string) => ({",
        "  ...contextFieldFixture(key),",
        ...many(80, (i) => [`  option_${i}: { id: '${i}', label: 'o${i}' },`]),
        "  answer: { id: 'vendor-1', name: 'Acme' },",
        "});",
        "",
      ].join("\n"),
  },
  fixture: {
    path: "test/fixtures/context-field.fixture.ts",
    needs: "type: ContextFieldType.SELECT_OUTPUT",
    text: () =>
      [
        "import { ContextFieldType } from '../../src/context-fields/context-field.type';",
        "",
        "export const contextFieldFixture = (key: string) => ({",
        "  key,",
        ...many(70, (i) => [`  meta_${i}: ${i},`]),
        "  type: ContextFieldType.SELECT_OUTPUT,",
        "});",
        "",
      ].join("\n"),
  },
  factory: {
    path: "src/context-fields/context-field.factory.ts",
    needs: "return new SelectOutputField(raw.answer)",
    text: () =>
      [
        "import { ContextFieldType } from './context-field.type';",
        "",
        "export class ContextFieldFactory {",
        "  create(raw: any) {",
        "    switch (raw.type) {",
        ...many(30, (i) => [
          `      case ContextFieldType.KIND_${i}:`,
          `        return new Kind${i}Field(raw);`,
        ]),
        "      case ContextFieldType.SELECT_OUTPUT:",
        "        return new SelectOutputField(raw.answer);",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
  },
} as const;
export type Part = keyof typeof PROJECT;
export const NEW_TEST = "test/requests/request-output.e2e-spec.ts";

export function writeRequestsProject(
  repo: string,
  git: (...args: string[]) => void,
) {
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  for (const [name, f] of Object.entries(PROJECT))
    write(
      f.path,
      name === "dto"
        ? f.text().replace(PROJECT.dto.needs, "output: string")
        : f.text(),
    );
  // the words of the task are all over a real project
  for (let i = 0; i < 14; i++)
    write(
      `src/modules/module-${i}/module-${i}.service.ts`,
      many(12, (j) => [
        `export const output_${i}_${j} = (answer: string) => ({ output: answer, value: { id: '${j}' } });`,
      ]).join("\n"),
    );
  git("add", "-A");
  git("commit", "-q", "-m", "feat: request details");
  write(PROJECT.dto.path, PROJECT.dto.text());
  git("add", "-A");
  git(
    "commit",
    "-q",
    "-m",
    "HOT - FIX: output field answer in the correct format",
  );
}
