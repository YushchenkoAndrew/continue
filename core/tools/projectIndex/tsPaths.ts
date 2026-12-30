import { parse } from "comment-json";
import { dirname, normalize } from "./imports";

/**
 * `baseUrl` and `paths` of the tsconfig files of a workspace, by the rules of TypeScript: the nearest
 * config above a file counts, with what it extends; `paths` of a config replace those it inherits,
 * and both are relative to the file that sets them. Packages in `extends` are not followed.
 */
export interface TsConfig {
  /** Folder of `baseUrl`; undefined when there is none. */
  base?: string;
  paths: { prefix: string; suffix: string; exact: boolean; to: string[] }[];
}

const CONFIG = /(^|\/)(tsconfig|jsconfig)\.json$/;
const MAX_CONFIGS = 200;
const MAX_CHAIN = 10;

/** `tsconfig.json` and `jsconfig.json` files, by folder; other names count only when referred to. */
export async function readTsConfigs(
  files: string[],
  read: (path: string) => Promise<string>,
): Promise<Map<string, TsConfig>> {
  const all = new Set(files);
  const raw = new Map<string, Promise<any>>();
  const load = (path: string) => {
    let got = raw.get(path);
    if (!got) {
      got = read(path)
        .then((text) => parse(text, undefined, true) as any)
        .catch(() => undefined); // unreadable: as if it were not there
      raw.set(path, got);
    }
    return got;
  };
  const other = (from: string, name: unknown) => {
    if (typeof name !== "string" || !/^\.{1,2}(\/|$)/.test(name))
      return undefined;
    const at = normalize(`${dirname(from)}/${name}`);
    return [at, `${at}.json`, `${at}/tsconfig.json`].find(
      (p) => p.endsWith(".json") && all.has(p),
    );
  };

  const resolve = async (
    path: string,
    seen: string[] = [],
  ): Promise<{ base?: string; paths?: TsConfig["paths"] }> => {
    if (seen.includes(path) || seen.length >= MAX_CHAIN) return {};
    const json = await load(path);
    if (!json || typeof json !== "object") return {};
    const out: { base?: string; paths?: TsConfig["paths"] } = {};
    // of several, a later one wins
    for (const e of ([] as unknown[]).concat(json.extends ?? [])) {
      const parent = other(path, e);
      if (parent) Object.assign(out, await resolve(parent, [...seen, path]));
    }
    const o = json.compilerOptions;
    if (!o || typeof o !== "object") return out;
    if (typeof o.baseUrl === "string")
      out.base = normalize(`${dirname(path)}/${o.baseUrl}`);
    if (o.paths && typeof o.paths === "object") {
      const from = out.base ?? dirname(path);
      out.paths = Object.entries(o.paths).flatMap(([pattern, targets]) => {
        const parts = pattern.split("*");
        if (parts.length > 2 || !Array.isArray(targets)) return [];
        const to = targets
          .filter(
            (t): t is string =>
              typeof t === "string" && t.split("*").length <= 2,
          )
          .map((t) => below(from, t))
          .filter((t): t is string => t !== undefined);
        return to.length === 0
          ? []
          : [
              {
                prefix: parts[0],
                suffix: parts[1] ?? "",
                exact: parts.length === 1,
                to,
              },
            ];
      });
    }
    return out;
  };

  const out = new Map<string, TsConfig>();
  // tsconfig.json comes after jsconfig.json, and wins in a folder that has both
  for (const path of files
    .filter((f) => CONFIG.test(f))
    .sort()
    .slice(0, MAX_CONFIGS)) {
    let own = await resolve(path);
    if (!own.base && !own.paths) {
      // a config that only refers to others (`files: []`, one for the app, one for the tests)
      const json = await load(path);
      const refs = Array.isArray(json?.references) ? json.references : [];
      for (const ref of refs.slice(0, MAX_CHAIN)) {
        const at = other(path, ref?.path);
        // a project of its own has its own config for the files below it
        if (!at || dirname(at) !== dirname(path)) continue;
        const theirs = await resolve(at);
        own = {
          base: own.base ?? theirs.base,
          paths: [...(own.paths ?? []), ...(theirs.paths ?? [])],
        };
      }
    }
    out.set(dirname(path), { base: own.base, paths: own.paths ?? [] });
  }
  return out;
}

/** A path below the workspace, or undefined when it leaves it. */
function below(from: string, to: string): string | undefined {
  if (to.startsWith("/") || /^[A-Za-z]:/.test(to)) return undefined;
  let depth = from ? from.split("/").length : 0;
  for (const part of to.split("/")) {
    if (part === "..") depth--;
    else if (part && part !== ".") depth++;
    if (depth < 0) return undefined;
  }
  return normalize(`${from}/${to}`);
}

/** Places a bare import can mean, the most likely first. None of them has to exist. */
export function aliasTargets(
  spec: string,
  fromPath: string,
  configs: ReadonlyMap<string, TsConfig>,
): string[] {
  let dir = dirname(fromPath);
  while (!configs.has(dir)) {
    if (!dir) return [];
    dir = dirname(dir);
  }
  const config = configs.get(dir)!;
  // an exact pattern before one with a star, of those the longest prefix
  const [match] = config.paths
    .filter((p) =>
      p.exact
        ? p.prefix === spec
        : spec.length >= p.prefix.length + p.suffix.length &&
          spec.startsWith(p.prefix) &&
          spec.endsWith(p.suffix),
    )
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length,
    );
  const star = match
    ? spec.slice(match.prefix.length, spec.length - match.suffix.length)
    : "";
  return [
    ...(match?.to ?? []).map((t) => normalize(t.replace("*", () => star))),
    ...(config.base !== undefined ? [normalize(`${config.base}/${spec}`)] : []),
  ];
}
