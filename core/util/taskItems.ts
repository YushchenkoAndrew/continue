/**
 * The separate tasks in a message: the findings of a review, a list of bugs, several features. Taken out
 * of the text by the extension, so that it takes no request to a model and nothing of it can get lost:
 * the ids are the user's, and the text of each is kept as it was written.
 *
 * Only what is clearly a list of tasks is taken apart. The steps of one change, how to reproduce a bug,
 * or the fields of a form are lists as well, and stay one task.
 */
export type ItemKind =
  "finding" | "bug" | "feature" | "refactoring" | "test" | "docs" | "question";

export interface ItemFile {
  path: string;
  line?: number;
}

export interface Dependency {
  /** Of the task it is about. */
  id: string;
  /** Said by the user, or found to be so. Otherwise it is only mentioned, and holds nothing back. */
  sure: boolean;
}

export interface RequestItem {
  /** `R1` as the user wrote it; `#2` for the second of a list with numbers or dots. */
  id: string;
  title: string;
  /** Every word of it, with the first line. */
  text: string;
  /** As it was written: "Blocking", "P2". */
  severity?: string;
  kind: ItemKind;
  files: ItemFile[];
  after: Dependency[];
}

export interface RequestItems {
  /** What stands before and after the list; it is meant for all of them. */
  intro: string;
  outro: string;
  items: RequestItem[];
  /** The user wants them in the order in which they are written. */
  inOrder: boolean;
}

const MOST_ITEMS = 40;
const TITLE = 160;
const MOST_CHARS = 60_000;

const clip = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;

/** `R1.`, `**BUG-12**:`, `### Finding 3 — `, `- [F2] `, `R4 [Blocking]`. */
const WITH_ID =
  /^ {0,3}(?:#{1,6} +|[-*•] +)?(?:\*\*|__)?\[?([A-Z][A-Za-z]{0,11}[-_ ]?\d{1,4}(?:\.\d{1,2})?[a-z]?)\]?(?:\*\*|__)?(?: *[.:)] *(?:\*\*|__)? *| +[-–—] +| +(?=\[|\())(\S.*)$/;
/** Words that are numbered and are no tasks. */
const NOT_AN_ID =
  /^(?:line|case|example|scenario|option|figure|table|version|http|https|error|node|port|note|day|week|month|attempt|page|section|chapter|column|row|level|test|step|phase|utf|sha|es|php|python|java|postgres|angular|react|vue|http\/)[-_ ]?\d/i;
const NUMBERED = /^ {0,3}(\d{1,2})[.)] +(\S.*)$/;
const DOTTED = /^ {0,1}[-*•] +(?:\[( |x|X)\] +)?(\S.*)$/;

const SEVERITY =
  /^\s*(?:\[|\()?(blocking|blocker|non-?blocking|critical|severe|high|medium|low|major|minor|nit(?:pick)?|trivial|optional|p[0-4])(?: priority| severity)?(?:\]|\)|:)?(?=[\s:—–-]|$)\s*(?:[:—–-]\s*)?/i;

/** 0 is the most urgent; what says nothing is in the middle. */
export function urgency(severity: string | undefined): number {
  const s = (severity ?? "").toLowerCase();
  if (/^(blocking|blocker|critical|severe|p0)$/.test(s)) return 0;
  if (/^(high|major|p1)$/.test(s)) return 1;
  if (/^(low|minor|non-?blocking|p3)$/.test(s)) return 3;
  if (/^(nit|nitpick|trivial|optional|p4)$/.test(s)) return 4;
  return 2;
}

const CHANGE =
  /^(?:please |also |then |and )*(?:fix|add|implement|update|change|correct|remove|delete|rename|replace|refactor|create|write|migrate|make|move|extract|handle|support|use|convert|split|improve|introduce|document|adjust|modify|rewrite|allow|prevent|validate|ensure|return|show|hide|clean|simplify|speed|optimi[sz]e|cover|extend|integrate|resolve|repair|stop|enable|disable|drop|port|wire|sort|cache|log|test)\b/i;
const DEFECT =
  /\b(?:wrong(?:ly)?|fail(?:s|ed|ing)?|broken|missing|incorrect(?:ly)?|crash(?:es)?|errors?|exceptions?|does(?:n't| not)|is(?:n't| not)|are(?:n't| not)|cannot|can't|never|should|instead of|ignor(?:es|ed)|leaks?|bugs?|duplicated?|too (?:many|slow|late|early|big|small)|undefined|null)\b/i;

const FILE =
  /(?<![\w@./:-])((?:[\w@.-]+\/)+[\w@.-]*\w\.[a-z]\w{0,7}|[\w.-]*\w\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|rb|php|cs|vue|svelte|sql|json|ya?ml|md|css|scss|html))(?::(\d{1,6})(?:-\d+)?)?(?![\w/])/gi;

export function filesIn(text: string): ItemFile[] {
  const found = new Map<string, ItemFile>();
  // an address on the web is no file
  for (const m of text.replace(/\bhttps?:\/\/\S+/g, " ").matchAll(FILE)) {
    const path = m[1].replace(/^\.\//, "");
    const known = found.get(path);
    if (!known) found.set(path, { path, ...(m[2] && { line: Number(m[2]) }) });
    else if (m[2]) known.line ??= Number(m[2]);
  }
  return [...found.values()];
}

/** What stands right before a list says what kind of list it is. */
const ABOUT_ONE =
  /\b(?:steps?|reproduc\w*|expected|actual|acceptance|criteria|requirements?|examples?|notes?|context|where|fields?|columns?|options?|e\.g|such as|including|like|contains?|with|has|have|must|when)\b[^\n]*$/i;
const ABOUT_MANY =
  /\b(?:following|these|those|below|several|few|tasks?|things|issues|bugs|findings|problems|improvements|changes|features|to-?dos?|items|points|comments|fixes|failures|failing tests|refactorings|requests|regressions)\b/i;

/** "Also:", "Please do:" say nothing about the list. */
const JUST_GOES_ON =
  /^(?:also|and|then|plus|next|additionally|please|now|hi|hello)?[\s,]*(?:also|and|please|do|fix|then|next)?[\s,]*(?:this|the)?[\s:.!]*$/i;
const NAMES_TASKS =
  /\b(?:following|these|findings|bugs|issues|tasks|problems)\b/i;

const ASKS =
  /^\s*(?:what|why|how|where|which|who|when|explain|describe|is|are|does|do|can|could|should)\b/i;

function kindOf(title: string, text: string, reported: boolean): ItemKind {
  if (/\?\s*$/.test(title) || (ASKS.test(title) && !CHANGE.test(title)))
    return "question";
  if (
    /\b(?:docs?|documentation|readme|changelog|comments?)\b/i.test(title) &&
    /^(?:please )?(?:update|add|write|improve|correct|fix|document)\b/i.test(
      title,
    )
  )
    return "docs";
  if (
    /^(?:please )?(?:add|write|create|extend|cover)\b[^.\n]{0,60}\b(?:tests?|specs?|coverage)\b/i.test(
      title,
    )
  )
    return "test";
  if (
    /^(?:please )?(?:refactor|rename|extract|move|simplify|clean|split|remove duplicat)\w*\b/i.test(
      title,
    )
  )
    return "refactoring";
  if (
    /^(?:please )?(?:add|implement|create|support|introduce|allow|show|enable|integrate)\b/i.test(
      title,
    )
  )
    return "feature";
  return reported && !/^(?:please )?fix\b/i.test(title) ? "finding" : "bug";
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** An id in running text: `R1`, `#1`, `finding 1`. */
const mention = (id: string) =>
  id.startsWith("#")
    ? `(?:#|\\b(?:task|item|finding|issue|point|number|no\\.) ?)${id.slice(1)}\\b`
    : `\\b${escaped(id)}\\b`;
const NEEDS =
  "(?:depends? on|depending on|dependent on|blocked by|blocked on|requires?|needs?|only after|after|once|waits? for|waiting for|builds? on|based on|relies on|follows|on top of)";
const HOLDS =
  "(?:before|blocks|unblocks|is needed for|is required for|prerequisite (?:for|of))";
const LIST = "(?:[\\s,&/]|and|or|the|both|finding|task|item|fix(?:es)?|for)*";

/** Which of the others a task says it needs, and which it only mentions. */
function dependenciesOf(
  item: { id: string; text: string },
  all: { id: string; text: string }[],
): Dependency[] {
  const out: Dependency[] = [];
  const any = all.map((o) => mention(o.id)).join("|");
  const said = (lead: string, id: string, text: string) =>
    new RegExp(
      `\\b${lead}\\b${LIST}(?:(?:${any})${LIST})*${mention(id)}`,
      "i",
    ).test(text);
  for (const other of all) {
    if (other.id === item.id) continue;
    if (!new RegExp(mention(other.id), "i").test(item.text)) {
      // "has to be done before R3", in the text of the other one
      if (said(HOLDS, item.id, other.text))
        out.push({ id: other.id, sure: true });
      continue;
    }
    // here it is the other one that waits
    if (said(HOLDS, other.id, item.text) && !said(NEEDS, other.id, item.text))
      continue;
    out.push({ id: other.id, sure: said(NEEDS, other.id, item.text) });
  }
  return out;
}

function titleOf(first: string): { title: string; severity?: string } {
  let title = first.replace(/(?:\*\*|__|`)/g, "").trim();
  let severity: string | undefined;
  const tag = SEVERITY.exec(title);
  // "High memory use" is a title, "High: memory use" has a tag
  if (tag && /[[(:—–]/.test(tag[0])) {
    severity = tag[1];
    title = title.slice(tag[0].length);
  }
  // the place in the code is kept on its own
  title = title
    .replace(
      /\s*(?:[—–-]|\bin\b|\bat\b|\()?\s*\S+\.\w{1,8}:\d+(?:-\d+)?\)?\s*$/,
      "",
    )
    .replace(/\s+[—–-]\s+(?:[\w@.-]+\/)+[\w@.-]+\s*$/, "")
    .replace(/[\s:—–-]+$/, "")
    .trim();
  if (title.length > TITLE) {
    const sentence = /^.{20,}?[.;](?=\s)/.exec(title)?.[0];
    title = clip(sentence ?? title, TITLE);
  }
  return {
    title: title.replace(/\.$/, "") || clip(first.trim(), TITLE),
    severity,
  };
}

interface Found {
  id: string;
  first: string;
  from: number;
}

function heads(
  lines: string[],
  code: boolean[],
  match: (line: string, n: number) => { id: string; first: string } | undefined,
): Found[] {
  const out: Found[] = [];
  lines.forEach((l, i) => {
    const m = code[i] ? undefined : match(l, out.length);
    if (m) out.push({ ...m, from: i });
  });
  return out;
}

const FOR_ALL =
  /^(?:please|fix|run|do|work|implement|keep|don't|do not|after|when|once|make sure|note|go|start|handle|test|verify|be|only|thanks|for (?:all|each|every))\b/i;
const MEANS_ALL =
  /\b(?:them|all(?: of (?:them|these))?|each|these|those|everything|every one|findings|tasks|issues|bugs|items|one by one|one at a time|in (?:this |the given )?order)\b/i;

/** The separate tasks of a message, or undefined when it is one. */
export function itemsIn(message: string): RequestItems | undefined {
  // a log or a file that was pasted is no list of tasks
  if (message.length > MOST_CHARS) return undefined;
  const lines = message.replace(/\r\n?/g, "\n").split("\n");
  let open = false;
  const code = lines.map((l) => {
    const fence = /^\s*(?:```|~~~)/.test(l);
    if (fence) open = !open;
    return fence || open;
  });

  let found = heads(lines, code, (l) => {
    const m = WITH_ID.exec(l);
    return m && !NOT_AN_ID.test(m[1]) ? { id: m[1], first: m[2] } : undefined;
  });
  const reported = new Set(found.map((f) => f.id)).size >= 2;
  if (!reported) {
    found = heads(lines, code, (l, n) => {
      const m = NUMBERED.exec(l);
      return m && Number(m[1]) === n + 1
        ? { id: `#${n + 1}`, first: m[2] }
        : undefined;
    });
    if (found.length < 2)
      found = heads(lines, code, (l, n) => {
        const m = DOTTED.exec(l);
        // what has its tick is done
        return m && !/x/i.test(m[1] ?? "")
          ? { id: `#${n + 1}`, first: m[2] }
          : undefined;
      });
  }
  if (found.length < 2 || found.length > MOST_ITEMS) return undefined;

  const intro = lines.slice(0, found[0].from).join("\n").trim();
  let outro = "";
  const blocks = found.map((f, i) => {
    let to = found[i + 1]?.from ?? lines.length;
    if (i === found.length - 1) {
      // a last paragraph that is about all of them does not belong to the last one
      let at = to;
      while (at > f.from + 1) {
        let start = at - 1;
        while (start > f.from && lines[start - 1].trim()) start--;
        const words = lines.slice(start, at).join(" ").trim();
        if (
          start <= f.from ||
          (words &&
            !(FOR_ALL.test(words) && MEANS_ALL.test(words)) &&
            // with dots and numbers what follows at the margin is no part of the list
            (reported || /^\s/.test(lines[start])))
        )
          break;
        at = start;
        while (at > f.from + 1 && !lines[at - 1].trim()) at--;
      }
      outro = lines.slice(at, to).join("\n").trim();
      to = at;
    }
    return { ...f, text: lines.slice(f.from, to).join("\n").trim() };
  });

  if (!reported) {
    const lead = intro.split("\n").at(-1)?.trim() ?? "";
    if (
      lead &&
      !JUST_GOES_ON.test(lead) &&
      (!ABOUT_MANY.test(lead) ||
        (/:$/.test(lead) && ABOUT_ONE.test(lead) && !NAMES_TASKS.test(lead)))
    )
      return undefined;
    const tasks = blocks.filter(
      (b) =>
        CHANGE.test(b.first) ||
        DEFECT.test(b.first) ||
        filesIn(b.first).length > 0,
    ).length;
    if (tasks < blocks.length * 0.8) return undefined;
  } else if (
    // "explain R1 and R2 to me"
    ASKS.test(intro) &&
    !/\b(?:fix|implement|correct|resolve|address|change)\b/i.test(
      `${intro}\n${outro}`,
    )
  )
    return undefined;

  const seen = new Map<string, number>();
  const named = blocks.map((b) => {
    const n = (seen.get(b.id) ?? 0) + 1;
    seen.set(b.id, n);
    // the same id twice is two tasks as long as nobody says otherwise
    return { ...b, id: n > 1 ? `${b.id}/${n}` : b.id };
  });
  const items = named.map((b): RequestItem => {
    const { title, severity } = titleOf(b.first);
    return {
      id: b.id,
      title,
      text: b.text,
      ...(severity && { severity }),
      kind: kindOf(title, b.text, reported),
      files: filesIn(b.text),
      after: dependenciesOf(b, named),
    };
  });
  return {
    intro,
    outro,
    items,
    inOrder:
      /\b(?:in (?:this|that|the given|the listed|exactly this) order|top to bottom|in order)\b/i.test(
        `${intro}\n${outro}`,
      ),
  };
}

/** Tasks a message tells to leave out: "skip R3 and R4", "R2 is not needed". */
export function leftOutIn(message: string, ids: string[]): string[] {
  return ids.filter((id) => {
    const any = ids.map(mention).join("|");
    return (
      new RegExp(
        `\\b(?:skip|leave out|ignore|cancel|drop|forget(?: about)?|don'?t (?:do|fix)|do not (?:do|fix)|without)\\b${LIST}(?:(?:${any})${LIST})*${mention(id)}`,
        "i",
      ).test(message) ||
      new RegExp(
        `${mention(id)}\\s+(?:is|are)\\s+(?:not needed|no longer needed|obsolete|not necessary|cancell?ed)`,
        "i",
      ).test(message)
    );
  });
}

export const mentions = (message: string, id: string): boolean =>
  new RegExp(mention(id), "i").test(message);
