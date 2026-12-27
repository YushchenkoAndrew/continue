/**
 * robots.txt, to the extent a documentation crawler needs it (RFC 9309): the group for our
 * agent, else the one for `*`; the longest matching rule wins and Allow wins a tie.
 */

export const CRAWLER_AGENT = "continueagent";

interface Rule {
  allow: boolean;
  /** path pattern; `*` is any run of characters, a final `$` anchors the end */
  pattern: string;
}

export interface RobotsPolicy {
  isAllowed(path: string): boolean;
}

export const ALLOW_ALL: RobotsPolicy = { isAllowed: () => true };
export const DISALLOW_ALL: RobotsPolicy = { isAllowed: () => false };

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const last = i === parts.length - 1;
    if (last && anchored) {
      return path.length - parts[i].length >= at && path.endsWith(parts[i]);
    }
    const found = path.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  return !anchored || at === path.length;
}

export function parseRobots(text: string, agent = CRAWLER_AGENT): RobotsPolicy {
  const groups = new Map<string, Rule[]>();
  let names: string[] = [];
  let collectingNames = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split("#")[0].trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!collectingNames) names = [];
      collectingNames = true;
      const name = value.toLowerCase();
      names.push(name);
      if (!groups.has(name)) groups.set(name, []);
    } else if (key === "allow" || key === "disallow") {
      collectingNames = false;
      // an empty value restricts nothing
      if (value === "") continue;
      for (const n of names) {
        groups.get(n)!.push({ allow: key === "allow", pattern: value });
      }
    }
  }
  const rules = groups.get(agent) ?? groups.get("*") ?? [];
  return {
    isAllowed(path: string) {
      let best: Rule | undefined;
      for (const rule of rules) {
        if (!matches(rule.pattern, path)) continue;
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow)
        ) {
          best = rule;
        }
      }
      return best?.allow ?? true;
    },
  };
}

/** A missing file allows everything; a failing server is read as "not now". */
export async function fetchRobots(
  origin: string,
  timeoutMs = 10_000,
): Promise<RobotsPolicy> {
  try {
    const res = await fetch(new URL("/robots.txt", origin).toString(), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 500) return DISALLOW_ALL;
    if (!res.ok) return ALLOW_ALL;
    return parseRobots((await res.text()).slice(0, 500_000));
  } catch {
    // unreachable: the page requests will fail and report why
    return ALLOW_ALL;
  }
}
