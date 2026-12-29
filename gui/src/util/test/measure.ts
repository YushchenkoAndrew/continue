/**
 * What a run cost, from the bodies the server got and the calls that really ran. Token numbers are
 * estimates of the text (see core/util/tokenEstimate.ts); the same estimate for every variant.
 */
import { estimateTokens } from "core/util/tokenEstimate";
import * as fs from "node:fs";
import type { Call } from "./replayHarness";
import type { WireBody } from "./wireModel";

const TAIL_STATE = "TASK STATE";

export interface Measured {
  requests: number;
  inputTokens: number;
  largestRequest: number;
  /** Results of tools, over all requests; and the largest single one that was sent. */
  toolOutputTokens: number;
  largestResult: number;
  stateTokens: number;
  systemAndTools: number;
  executed: number;
  fullReads: number;
  rangeReads: number;
  reads: number;
  searches: number;
  git: number;
  repeatedCalls: number;
  /** Text at the start of a request that is the same as in the one before: what a prompt cache can
   * use at best. Not a measurement of a server. */
  samePrefixTokens: number;
  changedPrefixes: number;
}

const flat = (b: WireBody) =>
  JSON.stringify(b.tools ?? []) +
  b.messages.map((m) => `\n<${m.role}>${JSON.stringify(m)}`).join("");

export function measure(
  bodies: WireBody[],
  executed: Call[],
  lines: (file: string) => number,
): Measured {
  const n = (s: string) => estimateTokens(s);
  let samePrefixTokens = 0;
  let changedPrefixes = 0;
  let before = "";
  let toolOutputTokens = 0;
  let largestResult = 0;
  let stateTokens = 0;
  const sizes: number[] = [];
  for (const b of bodies) {
    const text = flat(b);
    let same = 0;
    while (same < before.length && before[same] === text[same]) same++;
    samePrefixTokens += n(text.slice(0, same));
    // the end always changes; something before the last two messages should not
    const older = before.lastIndexOf("\n<", before.lastIndexOf("\n<") - 1);
    if (before && same < older) changedPrefixes++;
    before = text;
    sizes.push(n(text));
    for (const m of b.messages) {
      const at = m.content?.indexOf(TAIL_STATE) ?? -1;
      const body = at >= 0 ? m.content.slice(0, at) : (m.content ?? "");
      if (at >= 0) stateTokens += n(m.content.slice(at));
      if (m.role !== "tool") continue;
      const t = n(body);
      toolOutputTokens += t;
      largestResult = Math.max(largestResult, t);
    }
  }
  const names = (re: RegExp) => executed.filter(([t]) => re.test(t));
  const reads = names(/^read_file/);
  const isRange = ([, a]: Call) =>
    (a.startLine !== undefined && Number(a.startLine) > 1) ||
    (a.endLine !== undefined && Number(a.endLine) < lines(String(a.filepath)));
  const seen = new Set<string>();
  let repeatedCalls = 0;
  for (const c of executed) {
    const key = JSON.stringify(c);
    if (seen.has(key) && !/^(run_|edit$|update_plan)/.test(c[0]))
      repeatedCalls++;
    seen.add(key);
  }
  return {
    requests: bodies.length,
    inputTokens: sizes.reduce((a, b) => a + b, 0),
    largestRequest: Math.max(0, ...sizes),
    toolOutputTokens,
    largestResult,
    stateTokens,
    systemAndTools: bodies[0]
      ? n(JSON.stringify(bodies[0].tools ?? [])) +
        n(bodies[0].messages[0]?.content ?? "")
      : 0,
    executed: executed.length,
    reads: reads.length,
    fullReads: reads.filter((c) => !isRange(c)).length,
    rangeReads: reads.filter(isRange).length + names(/^read_symbol/).length,
    searches: names(/^grep_search/).length,
    git: names(/^git_/).length,
    repeatedCalls,
    samePrefixTokens,
    changedPrefixes,
  };
}

/** Bodies for a replay against a real server, when BODIES names a folder. */
export function keepBodies(name: string, bodies: WireBody[]) {
  const dir = process.env.BODIES;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/${name}.json`, JSON.stringify(bodies));
}
