import { forAll } from "../running";
import type { IDE } from "../..";
import { walkDirs } from "../../indexing/walkDir";
import { coreStats } from "../../util/coreStats";
import { isWatched, workspaceCounter } from "../../util/workspaceVersion";
import { factsFrom, FileFacts } from "./facts";
import { readGraph, writeGraph } from "./graphStore";
import {
  extractImports,
  RawImport,
  resolveImport,
  SOURCE_EXTENSIONS,
} from "./imports";
import { readTsConfigs } from "./tsPaths";

export interface Edge {
  from: string; // workspace-relative path
  to: string;
  line: number; // line of the import statement in `from`
}

/** What there is to say about an index besides its content. */
export interface IndexStats {
  /** Files left out because their path says that they are generated or built. */
  excluded: number;
  /** Source files beyond the limit, which are not in the graph. */
  beyond: number;
  declarations: number;
  /** Relative imports that lead to no file. */
  unresolved: number;
  /** Files that were read for the last update, and how long it took. */
  updated: number;
  ms: number;
  /** The files were known from an earlier start of the editor. */
  restored: number;
}

export interface ProjectIndex {
  rootUri: string;
  files: string[];
  sourceFiles: string[];
  manifests: string[];
  importsOf: Map<string, Edge[]>;
  importedBy: Map<string, Edge[]>;
  externals: Map<string, string[]>; // file -> unresolved (external) specifiers
  /** Words and declarations of each source file. */
  facts: Map<string, FileFacts>;
  /**
   * Edges that go through an `index` file to the files that declare the imported names. They are
   * not in `importsOf`, which says what the statements say.
   */
  behind: Map<string, Edge[]>;
  behindBy: Map<string, Edge[]>;
  /** Relative imports that lead nowhere. */
  unresolved: { from: string; spec: string; line: number }[];
  stats: IndexStats;
  truncated: boolean;
  builtAt: number;
}

export const MAX_SOURCE_FILES = 20_000;
/**
 * How long an index is taken as it is. Only while nothing is known to have changed: a file that the
 * agent, Git or a generator has just written is looked at right away. Where the editor watches the
 * folder, "nothing is known" means that nothing has.
 */
const FRESH_MS = 5000;
const FRESH_WATCHED_MS = 60_000;
const GENERATED =
  /(^|\/)(dist|build|out|target|vendor|coverage|\.next|\.nuxt|__pycache__|generated|\.venv|venv)\/|\.min\.(js|css)$|\.d\.ts$|\.pb\.go$|_pb2\.py$|\.generated\./;

export const MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "setup.py",
  "Pipfile",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "pubspec.yaml",
  "flake.nix",
  "CMakeLists.txt",
  "Makefile",
  "Package.swift",
]);

export interface FileEntry {
  mtime: number;
  imports: RawImport[];
  facts: FileFacts;
}
const NO_FACTS: FileFacts = { words: new Uint32Array(), size: 0, declared: [] };

interface CacheState {
  perFile: Map<string, FileEntry>;
  fingerprint: string;
  statFingerprint: string;
  index: ProjectIndex;
  /** Of the workspace, when the update began. */
  version: number;
}

const caches = new Map<string, CacheState>();
/** For tests: as if the editor had been started again. */
export const forgetIndexes = () => caches.clear();
/** One update of a folder at a time; whoever asks meanwhile gets the same. */
const updating = new Map<string, Promise<ProjectIndex>>();

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h >>> 0);
}

function extOf(p: string): string {
  const b = p.split("/").pop() ?? p;
  const i = b.lastIndexOf(".");
  return i === -1 ? "" : b.slice(i + 1).toLowerCase();
}

function isManifest(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return MANIFEST_NAMES.has(base) || base.endsWith(".csproj");
}

async function inBatches<T, R>(
  items: T[],
  size: number,
  fn: (t: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

/** The index of the first workspace folder, or of the one that is named. */
export async function getProjectIndex(
  ide: IDE,
  opts: { force?: boolean; rootUri?: string } = {},
): Promise<ProjectIndex> {
  const rootUri = opts.rootUri ?? (await ide.getWorkspaceDirs())[0];
  if (!rootUri) throw new Error("No workspace folder is open.");
  const under = updating.get(rootUri);
  if (under && !opts.force) return under;
  const job = forAll(() => updateIndex(ide, rootUri, !!opts.force)).finally(
    () => updating.delete(rootUri),
  );
  updating.set(rootUri, job);
  return job;
}

const MAX_ROOTS = 8;
/**
 * One index per workspace folder. No edge leads from one folder into another: they can be different
 * repositories that have the same names.
 */
export async function getProjectIndexes(ide: IDE): Promise<ProjectIndex[]> {
  const dirs = (await ide.getWorkspaceDirs()).slice(0, MAX_ROOTS);
  if (dirs.length === 0) throw new Error("No workspace folder is open.");
  // a folder inside of another one is part of it already
  const own = dirs.filter(
    (d) =>
      !dirs.some((o) => o !== d && d.startsWith(`${o.replace(/\/$/, "")}/`)),
  );
  const out: ProjectIndex[] = [];
  for (const rootUri of own) out.push(await getProjectIndex(ide, { rootUri }));
  return out;
}

/** The folder a path belongs to: by its address, or the first that has such a file. */
export async function indexOf(
  ide: IDE,
  path: string,
): Promise<{ index: ProjectIndex; path: string; others: ProjectIndex[] }> {
  const all = await getProjectIndexes(ide);
  const has = all.filter((i) => i.files.includes(toRelative(i, path)));
  const index = has[0] ?? all[0];
  return { index, path: toRelative(index, path), others: has.slice(1) };
}

async function updateIndex(
  ide: IDE,
  rootUri: string,
  force: boolean,
): Promise<ProjectIndex> {
  const cached = caches.get(rootUri);
  const version = workspaceCounter();
  if (
    cached &&
    !force &&
    cached.version === version &&
    Date.now() - cached.index.builtAt <
      (isWatched() ? FRESH_WATCHED_MS : FRESH_MS)
  ) {
    coreStats.cache("project index", true);
    return cached.index;
  }
  coreStats.cache("project index", false);
  const began = Date.now();
  try {
    return await update(ide, rootUri, cached, version, force);
  } finally {
    coreStats.took("update of the index", Date.now() - began);
  }
}

async function update(
  ide: IDE,
  rootUri: string,
  cached: CacheState | undefined,
  version: number,
  force: boolean,
): Promise<ProjectIndex> {
  const began = Date.now();
  const walked = await walkDirs(
    ide,
    { returnRelativeUrisPaths: true, include: "files" },
    [rootUri],
  );
  const files = walked.filter((f) => !GENERATED.test(f));
  files.sort();
  const fingerprint = `${files.length}:${hash(files.join("\n"))}`;

  let sourceFiles = files.filter((f) => SOURCE_EXTENSIONS.has(extOf(f)));
  const found = sourceFiles.length;
  const truncated = found > MAX_SOURCE_FILES;
  if (truncated) {
    // keep shallow files first: they are the structural ones
    sourceFiles = [...sourceFiles]
      .sort(
        (a, b) =>
          a.split("/").length - b.split("/").length || a.localeCompare(b),
      )
      .slice(0, MAX_SOURCE_FILES)
      .sort();
  }

  const toUri = (rel: string) =>
    `${rootUri.replace(/\/$/, "")}/${rel.split("/").map(encodeURIComponent).join("/")}`;

  // mtimes: only changed files are re-read
  const stats = new Map<string, number>();
  // aliases are part of what an import means
  const statted = [
    ...sourceFiles,
    ...files.filter((f) => /(^|\/)(ts|js)config[^/]*\.json$/.test(f)),
  ];
  for (let i = 0; i < statted.length; i += 500) {
    const chunk = statted.slice(i, i + 500);
    try {
      const res = await ide.getFileStats(chunk.map(toUri));
      chunk.forEach((rel) =>
        stats.set(rel, res[toUri(rel)]?.lastModified ?? 0),
      );
    } catch {
      chunk.forEach((rel) => stats.set(rel, Date.now()));
    }
  }
  const statFingerprint = hash(
    [...stats.entries()].map(([k, v]) => `${k}@${v}`).join("|"),
  );

  if (
    cached &&
    cached.fingerprint === fingerprint &&
    cached.statFingerprint === statFingerprint &&
    !force
  ) {
    cached.index.builtAt = Date.now();
    cached.version = version;
    return cached.index;
  }

  const kept = cached ? undefined : readGraph(rootUri);
  const perFile = cached?.perFile ?? kept ?? new Map<string, FileEntry>();
  const stale = sourceFiles.filter(
    (f) => perFile.get(f)?.mtime !== stats.get(f),
  );
  await inBatches(stale, 40, async (rel) => {
    try {
      const content = await ide.readFile(toUri(rel));
      perFile.set(rel, {
        mtime: stats.get(rel) ?? 0,
        imports: extractImports(content, rel),
        facts: factsFrom(content, rel),
      });
    } catch {
      perFile.set(rel, {
        mtime: stats.get(rel) ?? 0,
        imports: [],
        // an object of its own: what is taken from a file is kept by it (derived.ts)
        facts: { ...NO_FACTS },
      });
    }
  });
  const restored = kept ? sourceFiles.length - stale.length : 0;
  const listed = new Set(sourceFiles);
  let gone = 0;
  for (const k of [...perFile.keys()])
    if (!listed.has(k)) {
      perFile.delete(k);
      gone++;
    }
  // the times of an IDE that does not tell them are made up and worth nothing later
  if (stale.length + gone > 0) writeGraph(rootUri, perFile);

  // resolution context
  const fileSet = new Set(files);
  const byBase = new Map<string, string[]>();
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const base = (f.split("/").pop() ?? f).replace(/\.[^.]+$/, "");
    (byBase.get(base) ?? byBase.set(base, []).get(base)!).push(f);
    const d = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    (byDir.get(d) ?? byDir.set(d, []).get(d)!).push(f);
  }
  let goModule: string | undefined;
  if (fileSet.has("go.mod")) {
    try {
      goModule = (await ide.readFile(toUri("go.mod"))).match(
        /^module\s+(\S+)/m,
      )?.[1];
    } catch {
      /* ignore */
    }
  }

  const tsConfigs = await readTsConfigs(files, (path) =>
    ide.readFile(toUri(path)),
  );

  const importsOf = new Map<string, Edge[]>();
  const importedBy = new Map<string, Edge[]>();
  const externals = new Map<string, string[]>();
  const unresolved: ProjectIndex["unresolved"] = [];
  /** What was imported from an `index` file, to follow it further. */
  const passed: { from: string; to: string; line: number; names: string[] }[] =
    [];
  // in the order of the files, not in that in which they happened to be read
  for (const from of sourceFiles) {
    const entry = perFile.get(from);
    if (!entry) continue;
    const seen = new Set<string>();
    for (const imp of entry.imports) {
      const to = resolveImport(imp.spec, from, fileSet, {
        goModule,
        byBase,
        byDir,
        tsConfigs,
      });
      if (!to) {
        if (
          !imp.spec.startsWith(".") &&
          !imp.spec.startsWith("mod:") &&
          !imp.spec.startsWith("use:")
        ) {
          const list =
            externals.get(from) ?? externals.set(from, []).get(from)!;
          if (!list.includes(imp.spec)) list.push(imp.spec);
        } else if (imp.spec.startsWith(".") && !GENERATED.test(imp.spec))
          unresolved.push({ from, spec: imp.spec, line: imp.line });
        continue;
      }
      if (imp.names && BARREL.test(to) && !BARREL.test(from))
        passed.push({ from, to, line: imp.line, names: imp.names });
      if (to === from || seen.has(to)) continue;
      seen.add(to);
      const edge = { from, to, line: imp.line };
      (importsOf.get(from) ?? importsOf.set(from, []).get(from)!).push(edge);
      (importedBy.get(to) ?? importedBy.set(to, []).get(to)!).push(edge);
    }
  }

  const { behind, behindBy } = followBarrels(passed, perFile, (spec, from) =>
    resolveImport(spec, from, fileSet, { byBase, byDir, tsConfigs }),
  );

  const facts = new Map(
    sourceFiles.flatMap((f) => {
      const e = perFile.get(f);
      return e ? [[f, e.facts] as const] : [];
    }),
  );
  const index: ProjectIndex = {
    rootUri,
    files,
    sourceFiles,
    manifests: files.filter(isManifest),
    importsOf,
    importedBy,
    externals,
    facts,
    behind,
    behindBy,
    unresolved,
    stats: {
      excluded: walked.length - files.length,
      beyond: found - sourceFiles.length,
      declarations: [...facts.values()].reduce(
        (n, f) => n + f.declared.length,
        0,
      ),
      unresolved: unresolved.length,
      updated: stale.length,
      ms: Date.now() - began,
      restored,
    },
    truncated,
    builtAt: Date.now(),
  };
  caches.set(rootUri, {
    perFile,
    fingerprint,
    statFingerprint,
    index,
    version,
  });
  return index;
}

const BARREL = /(^|\/)index\.[cm]?[jt]sx?$/;
const MAX_PASSES = 4;

/**
 * An `index` file only passes names on. Of what it lists, the files count that declare the names
 * that were imported; `export *` is looked through by the declarations of the files behind it.
 */
function followBarrels(
  passed: { from: string; to: string; line: number; names: string[] }[],
  perFile: Map<string, FileEntry>,
  resolve: (spec: string, from: string) => string | undefined,
): Pick<ProjectIndex, "behind" | "behindBy"> {
  /** Per index file: where each name comes from. */
  const sources = new Map<string, Map<string, string>>();
  const sourcesOf = (barrel: string, depth: number): Map<string, string> => {
    const known = sources.get(barrel);
    if (known) return known;
    const out = new Map<string, string>();
    sources.set(barrel, out); // two that pass on each other end here
    const own = perFile.get(barrel);
    for (const d of own?.facts.declared ?? [])
      if (d.exported) out.set(d.name, barrel);
    if (depth >= MAX_PASSES) return out;
    for (const imp of own?.imports ?? []) {
      const to = resolve(imp.spec, barrel);
      if (!to || to === barrel) continue;
      const there = BARREL.test(to) ? sourcesOf(to, depth + 1) : undefined;
      if (imp.names)
        for (const n of imp.names) {
          const at = there ? there.get(n) : to;
          if (at && !out.has(n)) out.set(n, at);
        }
      else if (there) {
        for (const [n, at] of there) if (!out.has(n)) out.set(n, at);
      } else
        for (const d of perFile.get(to)?.facts.declared ?? [])
          if (d.exported && !out.has(d.name)) out.set(d.name, to);
    }
    return out;
  };
  const behind = new Map<string, Edge[]>();
  const behindBy = new Map<string, Edge[]>();
  for (const p of passed) {
    const from = sourcesOf(p.to, 0);
    for (const n of p.names) {
      const to = from.get(n);
      if (!to || to === p.from || to === p.to) continue;
      const list = behind.get(p.from) ?? behind.set(p.from, []).get(p.from)!;
      if (list.some((e) => e.to === to)) continue;
      const edge = { from: p.from, to, line: p.line };
      list.push(edge);
      (behindBy.get(to) ?? behindBy.set(to, []).get(to)!).push(edge);
    }
  }
  return { behind, behindBy };
}

export function toFileUri(index: ProjectIndex, rel: string): string {
  return `${index.rootUri.replace(/\/$/, "")}/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

/** Convert user/model input (relative, absolute or URI) into a workspace-relative path. */
export function toRelative(index: ProjectIndex, input: string): string {
  let p = input.trim();
  if (p.startsWith("file://")) {
    const root = index.rootUri.replace(/\/$/, "") + "/";
    p = p.startsWith(root) ? decodeURIComponent(p.slice(root.length)) : p;
  } else if (/^(?:\/|[A-Za-z]:[\\/])/.test(p)) {
    const root = decodeURIComponent(
      index.rootUri.replace(/^file:\/\//, "").replace(/\/$/, ""),
    ).replace(/^\/(?=[A-Za-z]:)/, "");
    const at = p.replace(/\\/g, "/");
    if (at.startsWith(`${root}/`)) return at.slice(root.length + 1);
  }
  return p.replace(/^\.\//, "").replace(/\\/g, "/");
}
