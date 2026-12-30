/**
 * The second run that was reported: a test that needs parts of fifteen files, about 2,400 lines in
 * all, with the sizes they have in that project. Read once it is about 27,000 tokens, which fits in a
 * context of 64K next to everything else; it did not work because nothing kept it there.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { HOTFIX_REQUEST } from "./hotfixProject";
import type { Fact } from "./largeProjects";

type Git = (...args: string[]) => void;
/** With their numbers of lines. */
const FILES: [file: string, lines: number][] = [
  ["src/v1/requests/__tests__/requests.e2e-spec.ts", 563],
  ["src/v1/context/types/context-field-type.enum.ts", 62],
  ["src/v1/context/entities/context-field.entity.ts", 332],
  ["src/v1/requests/__tests__/request-detail-response.seed.ts", 79],
  ["src/v1/requests/__tests__/request-context-fields.seed.ts", 370],
  ["src/v1/context/__tests__/context-field-object.fixture.ts", 170],
  ["src/v1/context/response-dto/context-field-basic-response.dto.ts", 117],
  ["src/v1/context/lib/context-field-value-display.util.ts", 45],
  ["src/v1/context/repositories/context-field.repository.ts", 990],
  ["src/v1/requests/response-dto/request-detailed-response.dto.ts", 119],
  ["src/v1/context/entities/context-field-value.entity.ts", 209],
  ["src/v1/context/__tests__/context-field-value.factory.ts", 120],
  ["src/v1/context/__tests__/context-field.factory.ts", 252],
  ["src/v1/supplier/__tests__/contact.factory.ts", 99],
  ["src/v1/common/basic.entities.ts", 172],
];
export const WIDE_SPEC = FILES[0][0];

const VERBS = ["load", "map", "check", "merge", "count", "filter", "resolve"];
const NOUNS = [
  "Supplier",
  "Category",
  "Contract",
  "Approver",
  "Budget",
  "Site",
];
/** One of the many functions of a file; all look alike. */
const nameOf = (file: number, i: number) =>
  `${VERBS[(i + file) % 7]}${NOUNS[(i * 5 + file) % 6]}F${file}N${i}`;
const head = (file: number, i: number) =>
  `export async function ${nameOf(file, i)}(input: ${NOUNS[i % 6]}Input, scope?: string) {`;

/**
 * Two ordinary functions of every file, and nothing about them that would tell that they matter: what
 * a model needs cannot be told from the words of the request.
 */
export const WIDE_FACTS: Fact[] = FILES.flatMap(([file, length], f) =>
  (length > 60 ? [0.25, 0.7] : [0.4]).map((share) => {
    const i = Math.floor((Math.min(length, 380) * share) / 7);
    return { file, needs: head(f, i), symbol: nameOf(f, i) };
  }),
);

export function writeWide(repo: string, git: Git) {
  FILES.forEach(([file, length], f) => {
    const lines = [
      "import { Injectable } from '@nestjs/common';",
      `import { ${NOUNS[f % 6]}Service } from '../services/${NOUNS[f % 6].toLowerCase()}.service';`,
      "",
    ];
    for (let i = 0; lines.length < length - 8; i++)
      lines.push(
        head(f, i),
        `  const rows = await repository.${VERBS[i % 7]}({ company_id: input.companyId, scope });`,
        `  if (!rows.length) throw new NotFoundException('${NOUNS[(i + 2) % 6]} was not found');`,
        "  const active = rows.filter(({ deleted_at }) => deleted_at === null);",
        `  return active.map((row) => ({ uuid: row.uuid, name: row.name, position: ${i} }));`,
        "}",
        "",
      );
    while (lines.length < length) lines.push(`// ${file} ends`);
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), lines.join("\n"));
  });
  git("add", ".");
  git(
    "commit",
    "-qm",
    "FPF-38807 Update the context_fields add contact relation",
  );
}
export const WIDE_REQUEST = HOTFIX_REQUEST;
