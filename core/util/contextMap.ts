/**
 * Shared, dependency-free pieces of the task context map: what role a file plays and how the
 * prepared context text is laid out and read back. The text is produced by prepare_context (core)
 * and parsed by the GUI into the Agent Runtime State, so both sides use these functions and cannot
 * drift apart. No model is involved anywhere.
 */

import { hasTestName } from "./testFile";

export type FileRole =
  | "controller"
  | "service"
  | "dto"
  | "entity"
  | "module"
  | "repository"
  | "interface"
  | "test"
  | "config"
  | "component"
  | "other";

export type ContextGroup = "change" | "related" | "similar";

export interface ContextFile {
  path: string;
  role: FileRole;
  group: ContextGroup;
  why: string;
}

const ROLE_BY_SUFFIX: [RegExp, FileRole][] = [
  [/(^|\/)(__tests__|tests?|e2e|spec)\//i, "test"],
  [
    /[.\-_]controller\.[a-z]+$|Controller\.(java|kt|cs|php)$|_controller\.(py|rb)$/i,
    "controller",
  ],
  [
    /[.\-_]service\.[a-z]+$|Service\.(java|kt|cs|php)$|_service\.(py|rb)$/i,
    "service",
  ],
  [/[.\-_](dto|request|response|schema)\.[a-z]+$|(^|\/)dtos?\//i, "dto"],
  [/[.\-_]entity\.[a-z]+$|(^|\/)(entities|models?)\//i, "entity"],
  [/[.\-_]module\.[a-z]+$/i, "module"],
  [/[.\-_](repository|repo)\.[a-z]+$|Repository\.(java|kt|cs)$/i, "repository"],
  [
    /[.\-_](interface|types?)\.[a-z]+$|(^|\/)(interfaces|types)\//i,
    "interface",
  ],
  [/[.\-_]config\.[a-z]+$|(^|\/)config\//i, "config"],
  [/\.(tsx|jsx|vue|svelte)$/i, "component"],
];

/** Role of a file from its path alone (names and folders carry the convention in most stacks). */
export function inferRole(path: string): FileRole {
  if (hasTestName(path)) return "test";
  for (const [re, role] of ROLE_BY_SUFFIX) {
    if (re.test(path)) return role;
  }
  return "other";
}

/** Roles that usually have to change together when a feature changes. */
export const CHANGE_ROLES = new Set<FileRole>([
  "controller",
  "service",
  "dto",
  "entity",
  "module",
  "repository",
  "interface",
]);

export const PREPARED_CONTEXT_NAME = "Prepared context";

const HEADERS: Record<ContextGroup, string> = {
  change: "Likely to change:",
  related: "Related (imports / imported by):",
  similar: "Similar existing code (name match):",
};

function roleTag(role: FileRole): string {
  return role === "other" ? "" : ` [${role}]`;
}

/** One line per file; `range` and `snip` come from a semantic hit. */
export function renderContextFileLine(
  f: ContextFile,
  extra?: { range?: string; snip?: string },
): string {
  const where = extra?.range ? `${f.path}:${extra.range}` : f.path;
  return `  ${where}${roleTag(f.role)}  — ${f.why}${extra?.snip ? `: ${extra.snip}` : ""}`;
}

export function renderContextGroups(
  groups: Record<ContextGroup, string[]>,
): string[] {
  const out: string[] = [];
  for (const g of ["change", "related", "similar"] as ContextGroup[]) {
    if (groups[g].length > 0) out.push(HEADERS[g], ...groups[g]);
  }
  return out;
}

const LINE = /^ {2}(\S+?)(?::(\d[\d-]*))?(?: \[(\w+)\])? {2}— (.*)$/;

/** Reads back the file lines of a prepared-context text. Unknown lines are ignored. */
export function parsePreparedContext(text: string): ContextFile[] {
  const files: ContextFile[] = [];
  let group: ContextGroup | undefined;
  for (const raw of text.split("\n")) {
    const header = (Object.keys(HEADERS) as ContextGroup[]).find(
      (g) => HEADERS[g] === raw.trim(),
    );
    if (header) {
      group = header;
      continue;
    }
    if (!group) continue;
    if (!raw.startsWith("  ")) {
      group = undefined; // a later section (Symbols:, Dependencies: ...)
      continue;
    }
    const m = raw.match(LINE);
    if (!m) continue;
    files.push({
      path: m[1],
      role: (m[3] as FileRole | undefined) ?? "other",
      group,
      why: m[4].split(": ")[0].slice(0, 80),
    });
  }
  return files;
}
