/** Whether a page is by those who make a thing, or by somebody who writes about it. */
import type { IDE } from "../..";

export type SourceKind = "official" | "repository" | "community" | "other";

const COMMUNITY =
  /(^|\.)(stackoverflow\.com|stackexchange\.com|superuser\.com|serverfault\.com|reddit\.com|medium\.com|dev\.to|hashnode\.\w+|quora\.com|youtube\.com|w3schools\.com|geeksforgeeks\.org|tutorialspoint\.com|baeldung\.com|freecodecamp\.org|digitalocean\.com|logrocket\.com|substack\.com|hackernoon\.com|news\.ycombinator\.com|wikipedia\.org)$/;

export interface Makers {
  /** Hosts of the homepage of the library, and its repository, from its own package.json. */
  hosts: string[];
  repository?: string;
  names: string[];
}

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** What the installed package says about itself. */
export async function makersOf(
  ide: IDE,
  library: string | undefined,
  dirs: string[],
): Promise<Makers> {
  const names = library
    ? library
        .replace(/^@/, "")
        .split("/")
        .filter(
          (n) => !/^(core|common|cli|types|node|js|client|server|api)$/.test(n),
        )
    : [];
  const out: Makers = {
    hosts: [],
    names: names.map(plain).filter((n) => n.length > 2),
  };
  const root = (await ide.getWorkspaceDirs())[0];
  if (!library || !root) return out;
  for (const dir of dirs) {
    try {
      const at = `${root.replace(/\/$/, "")}/${dir ? `${dir}/` : ""}node_modules/${library}/package.json`;
      if (!(await ide.fileExists(at))) continue;
      const p = JSON.parse(await ide.readFile(at));
      const repo = String(p.repository?.url ?? p.repository ?? "");
      const name =
        /(?:github\.com[/:]|gitlab\.com[/:]|^github:|^)([\w.-]+\/[\w.-]+?)(?:\.git)?(?:#.*)?$/.exec(
          repo,
        )?.[1];
      if (name) out.repository = name.toLowerCase();
      const host = URL.canParse(String(p.homepage))
        ? new URL(p.homepage).host
        : undefined;
      if (host && !/github\.com|gitlab\.com|npmjs\.com/.test(host))
        out.hosts.push(host.replace(/^www\./, ""));
      break;
    } catch {
      // then it is judged by the name
    }
  }
  return out;
}

export function kindOf(url: string, by: Makers): SourceKind {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "other";
  }
  const host = u.host.replace(/^www\./, "");
  const under = (h: string) => host === h || host.endsWith(`.${h}`);
  if (/^(github|gitlab)\.com$/.test(host)) {
    const repo = u.pathname
      .slice(1)
      .split("/")
      .slice(0, 2)
      .join("/")
      .toLowerCase();
    const own = by.repository
      ? repo === by.repository
      : by.names.some((n) =>
          repo
            .split("/")
            .map(plain)
            .every((x) => x.includes(n)),
        );
    return own ? "repository" : "community";
  }
  if (COMMUNITY.test(host)) return "community";
  // docs.nestjs.com belongs to nestjs.com
  const base = (h: string) => h.split(".").slice(-2).join(".");
  if (by.hosts.some((h) => under(h) || base(h) === base(host)))
    return "official";
  const label = plain(host.split(".").slice(-2)[0] ?? "");
  return by.names.some(
    (n) =>
      label === n ||
      label === `${n}js` ||
      `${label}js` === n ||
      label === `${n}lang`,
  )
    ? "official"
    : "other";
}

export const KIND_ORDER: Record<SourceKind, number> = {
  official: 0,
  repository: 1,
  other: 2,
  community: 3,
};
