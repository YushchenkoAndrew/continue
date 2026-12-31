/**
 * Keeps what was read from the source files of a workspace folder, so that after a restart only the
 * files are read that changed. In `~/.continue/index/graph`, readable by the user only: paths, names
 * that are declared or imported, and hashes of words. No source text.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getIndexFolderPath } from "../../util/paths";
import type { FileEntry } from "./projectIndex";

/** A file of another version is read again from the sources, not converted. */
const VERSION = 1;
const MAX_FOLDERS = 12;
const WAIT_MS = 2000;

const folder = () => path.join(getIndexFolderPath(), "graph");
const fileOf = (rootUri: string) =>
  path.join(
    folder(),
    `${createHash("sha256").update(rootUri).digest("hex").slice(0, 20)}.json`,
  );

type Row = [
  file: string,
  mtime: number,
  imports: [string, number, string[]?][],
  words: string,
  size: number,
  declared: [string, number, 0 | 1][],
  mark?: "generated" | "deprecated",
];

const pending = new Map<string, ReturnType<typeof setTimeout>>();

/** A little later and once: several files are usually saved together. */
export function writeGraph(
  rootUri: string,
  perFile: ReadonlyMap<string, FileEntry>,
): void {
  clearTimeout(pending.get(rootUri));
  const timer = setTimeout(() => {
    pending.delete(rootUri);
    try {
      flush(rootUri, perFile);
    } catch (e) {
      console.warn("The project graph was not saved:", e);
    }
  }, WAIT_MS);
  timer.unref?.();
  pending.set(rootUri, timer);
}

/** For tests, and where the process is about to end. */
export function flush(
  rootUri: string,
  perFile: ReadonlyMap<string, FileEntry>,
): void {
  const rows: Row[] = [];
  for (const [f, { mtime, imports, facts }] of perFile) {
    // without a time nobody can tell later whether the file has changed
    if (!(mtime > 0)) continue;
    const { buffer, byteOffset, byteLength } = facts.words;
    const row: Row = [
      f,
      mtime,
      imports.map((i) =>
        i.names ? [i.spec, i.line, i.names] : [i.spec, i.line],
      ),
      Buffer.from(buffer, byteOffset, byteLength).toString("base64"),
      facts.size,
      facts.declared.map((d) => [d.name, d.line, d.exported ? 1 : 0]),
    ];
    if (facts.mark) row.push(facts.mark);
    rows.push(row);
  }
  const file = fileOf(rootUri);
  fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ v: VERSION, rootUri, rows }), {
    mode: 0o600,
  });
  fs.renameSync(temp, file);
  tidy();
}

export function readGraph(rootUri: string): Map<string, FileEntry> | undefined {
  const file = fileOf(rootUri);
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j.v !== VERSION || j.rootUri !== rootUri) return undefined;
    fs.utimesSync(file, new Date(), new Date());
    return new Map(
      (j.rows as Row[]).map(
        ([f, mtime, imports, words, size, declared, mark]) => {
          const bytes = Uint8Array.from(Buffer.from(words, "base64"));
          return [
            f,
            {
              mtime,
              imports: imports.map(([spec, line, names]) => ({
                spec,
                line,
                ...(names && { names }),
              })),
              facts: {
                words: new Uint32Array(bytes.buffer),
                size,
                declared: declared.map(([name, line, e]) => ({
                  name,
                  line,
                  exported: e === 1,
                })),
                ...(mark && { mark }),
              },
            },
          ];
        },
      ),
    );
  } catch {
    return undefined; // not there, or damaged: everything is read again
  }
}

/** Folders that were not opened for longest go first. */
function tidy() {
  const files = fs
    .readdirSync(folder())
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(folder(), f))
    .map((f) => ({ f, at: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { f } of files.slice(MAX_FOLDERS)) fs.rmSync(f, { force: true });
}
