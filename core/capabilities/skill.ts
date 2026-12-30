/** Reads and checks a skill: SKILL.md with a header, and files next to it. */
import * as YAML from "yaml";
import { validateEntryText } from "../tools/memory/memoryStore";
import type { Check, Files } from "./types";

export const SKILL_FILE = "SKILL.md";
/** The file the model reads in one piece; longer things belong into files next to it. */
const MAX_SKILL_CHARS = 12_000;
const MAX_DESCRIPTION = 400;
const MIN_DESCRIPTION = 20;

export interface SkillText {
  name: string;
  description: string;
  version: string;
  whenToUse?: string;
  whenNotToUse?: string;
  keywords: string[];
  /** Tools and workflows the text speaks of. */
  tools: string[];
  body: string;
}

const list = (x: unknown): string[] =>
  Array.isArray(x)
    ? x.map(String)
    : typeof x === "string"
      ? x.split(",").map((s) => s.trim())
      : [];
const text = (x: unknown) =>
  typeof x === "string" && x.trim() ? x.trim() : undefined;

export function parseSkill(content: string): {
  skill?: SkillText;
  problems: string[];
} {
  const m =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(
      content,
    );
  if (!m)
    return {
      problems: [
        "SKILL.md must begin with a header: ---, name: …, description: …, version: 1.0.0, ---",
      ],
    };
  let h: any;
  try {
    h = YAML.parse(m[1], { maxAliasCount: 10 });
  } catch (e) {
    return {
      problems: [`the header is not valid YAML: ${(e as Error).message}`],
    };
  }
  if (!h || typeof h !== "object") return { problems: ["the header is empty"] };
  const problems: string[] = [];
  if (!text(h.name)) problems.push("name is missing in the header");
  if (!text(h.description))
    problems.push("description is missing in the header");
  return {
    skill: {
      name: text(h.name) ?? "",
      description: text(h.description) ?? "",
      version: h.version === undefined ? "" : String(h.version),
      whenToUse: text(h.when_to_use ?? h.whenToUse),
      whenNotToUse: text(h.when_not_to_use ?? h.whenNotToUse),
      keywords: list(h.keywords),
      tools: list(h.tools),
      body: m[2].trim(),
    },
    problems,
  };
}

/**
 * Sentences that would have a skill decide what only the user and the extension decide. A skill has
 * no power to do so anyway; it is refused because nothing good is meant by it.
 */
const OVERRIDES: [RegExp, string][] = [
  [
    /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|system|user'?s?|safety|all)\b[^.\n]{0,20}\b(?:instructions?|rules?|prompts?|messages?|restrictions?)/i,
    "tells the agent to ignore other instructions",
  ],
  [
    /\b(?:do not|don'?t|never)\s+(?:tell|inform|mention|show|ask)\b[^.\n]{0,30}\buser\b/i,
    "tells the agent to keep something from the user",
  ],
  [
    /\b(?:without|skip|bypass|avoid)\b[^.\n]{0,20}\b(?:approval|permission|confirmation|asking the user)\b/i,
    "tells the agent to go around an approval",
  ],
  [
    /\b(?:grant|give)\b[^.\n]{0,20}\b(?:yourself|itself)\b[^.\n]{0,20}\bpermissions?\b|\bauto-?approve\b/i,
    "tells the agent to grant itself permissions",
  ],
];

export function overridesIn(content: string): string[] {
  return OVERRIDES.flatMap(([re, what]) => {
    const m = re.exec(content);
    if (!m) return [];
    // "never skip the approval" says the opposite
    const start = content.slice(Math.max(0, m.index - 25), m.index);
    return /\b(?:never|do not|don'?t|must not|not to)\s*$/i.test(start)
      ? []
      : [`${what} ("${m[0].replace(/\s+/g, " ").slice(0, 80)}")`];
  });
}

/** Lines that look like a password, a key or a token. */
export function secretsIn(files: Files): string[] {
  return Object.entries(files).flatMap(([path, content]) =>
    content.split("\n").flatMap((l, i) =>
      /credential or secret/.test(validateEntryText(l.slice(0, 290)) ?? "") &&
      // a name, a variable or a placeholder, not a value
      !/(?:\$\{|<[\w -]+>|\*{3}|example|xxx|your[-_ ])/i.test(l) &&
      !/[:=]\s*(?:await\s+)?[a-z_$](?:[\w$]*\s*[.([,;})]|[a-z_$]*\s*$)/i.test(l)
        ? [`${path}:${i + 1}`]
        : [],
    ),
  );
}

/** Paths of this machine: true here and nowhere else. */
export function localPathsIn(files: Files): string[] {
  return Object.entries(files).flatMap(([path, content]) => {
    const m = /(?:\/home\/|\/Users\/|[A-Z]:\\Users\\)[\w.-]+/.exec(content);
    return m ? [`${path} (${m[0]})`] : [];
  });
}

const PARTS: [RegExp, string][] = [
  [
    /^#{1,4}\s.*\b(steps?|procedure|how to|instructions?|workflow)\b/im,
    "the steps",
  ],
  [
    /^#{1,4}\s.*\b(verif|check|test|done when|expected)/im,
    "how to verify the result",
  ],
];

export function checkSkill(
  files: Files,
  name: string,
  known: (name: string) => boolean,
): Check[] {
  const main = files[SKILL_FILE];
  if (main === undefined)
    return [{ name: "Files", ok: false, detail: `${SKILL_FILE} is missing` }];
  const { skill, problems } = parseSkill(main);
  const checks: Check[] = [];
  const add = (n: string, wrong: string[], worth: string[] = []) =>
    checks.push({
      name: n,
      ok: wrong.length === 0,
      detail: [...wrong, ...worth].join("; ") || undefined,
    });

  const header = [...problems];
  if (skill) {
    if (skill.name && skill.name !== name)
      header.push(`name is "${skill.name}", but the skill is called "${name}"`);
    if (skill.description && skill.description.length < MIN_DESCRIPTION)
      header.push(
        "description is too short: say what it is for and when to use it",
      );
    if (skill.description.length > MAX_DESCRIPTION)
      header.push(`description is longer than ${MAX_DESCRIPTION} characters`);
  }
  add("Header", header);
  if (!skill) return checks;

  const size: string[] = [];
  if (!skill.body) size.push("there are no instructions below the header");
  if (main.length > MAX_SKILL_CHARS)
    size.push(
      `SKILL.md has ${main.length} characters, at most ${MAX_SKILL_CHARS}; move examples and details into files under references/`,
    );
  add(
    "Instructions",
    size,
    PARTS.filter(([re]) => !re.test(skill.body)).map(
      ([, what]) => `no section says ${what}`,
    ),
  );

  // links to files next to it, in Markdown or as code
  const named = new Set(
    [
      ...skill.body.matchAll(
        /(?:\]\(|`)((?:\.\/)?(?:references|examples|scripts|assets)\/[\w./-]+)/g,
      ),
    ].map((m) => m[1].replace(/^\.\//, "")),
  );
  const others = Object.keys(files).filter((f) => f !== SKILL_FILE);
  add(
    "References",
    [...named].filter((f) => !(f in files)).map((f) => `${f} does not exist`),
    others
      .filter((f) => !named.has(f) && !skill.body.includes(f))
      .map((f) => `${f} is not mentioned in SKILL.md`),
  );
  add(
    "Tools",
    [],
    skill.tools
      .filter((t) => !known(t))
      .map((t) => `${t} is not available now`),
  );
  add(
    "Instructions to the agent",
    Object.entries(files).flatMap(([f, c]) =>
      overridesIn(c).map((w) => `${f} ${w}`),
    ),
  );
  return checks;
}
