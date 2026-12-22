import crypto from "crypto";
import fs from "fs";
import path from "path";

/**
 * What the local metrics log (~/.continue/dev_data) may say about files.
 *
 * Even the content-free ("noCode") form of an event names the file it is about: autocomplete,
 * edit interaction and edit outcome events carry `filepath`. An absolute path discloses the user
 * name, the directory layout and project names, so by default it is not written.
 *
 *   CONTINUE_DEV_DATA_PATHS=off    (default) paths are reduced to their extension: "*.ts"
 *   CONTINUE_DEV_DATA_PATHS=hash   a stable, salted hash plus extension: "9c1f0a2be4d1.ts". The same
 *                                  file always gets the same value, so events can be correlated
 *                                  without revealing the path. The salt is random, per machine,
 *                                  and stays in dev_data/.path_salt (mode 0600).
 *   CONTINUE_DEV_DATA_PATHS=full   paths as they are (explicit opt-in)
 *
 * With CONTINUE_DEV_DATA_LOG=full (also an explicit opt-in) nothing is changed.
 */
export type PathMode = "off" | "hash" | "full";

export function readPathMode(
  env: Record<string, string | undefined> = process.env,
): PathMode {
  const m = (env.CONTINUE_DEV_DATA_PATHS ?? "").trim().toLowerCase();
  return m === "hash" || m === "full" ? m : "off";
}

/** Fields that hold a path, a URI of a file or a repository name. */
const PATH_KEYS = new Set([
  "filepath",
  "filePath",
  "fileUri",
  "fileURI",
  "workspaceDirUri",
  "workspaceDirURI",
  "path",
  "gitRepo",
]);

// "/x/y", "C:\x", "\\server\share", "file:///x", "~/x": something that names a place on disk.
// Single-line only, so text and code never match.
const LOOKS_LIKE_PATH =
  /^(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|~[\\/]|\/[^/\s][^\n]*\/)[^\n]*$/;

function extensionOf(value: string): string {
  const base = value.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const m = /(\.[A-Za-z0-9]{1,8})$/.exec(base);
  return m ? m[1] : "";
}

export interface SanitizeOptions {
  paths: PathMode;
  /** Returns the salt for `hash` mode. Only called when it is needed. */
  salt: () => string;
}

function transformPath(value: string, opts: SanitizeOptions): string {
  const ext = extensionOf(value);
  if (opts.paths === "hash") {
    const h = crypto
      .createHash("sha256")
      .update(opts.salt())
      .update("\0")
      .update(value)
      .digest("hex")
      .slice(0, 12);
    return h + ext;
  }
  return "*" + ext;
}

function walk(value: unknown, key: string, opts: SanitizeOptions): unknown {
  if (typeof value === "string") {
    if (PATH_KEYS.has(key)) {
      // a repository name is not a path, but it names the project: drop it in "off" mode
      return key === "gitRepo" && opts.paths === "off"
        ? ""
        : transformPath(value, opts);
    }
    return LOOKS_LIKE_PATH.test(value) ? transformPath(value, opts) : value;
  }
  if (Array.isArray(value)) {
    // a list under a path key (filepaths) is a list of paths
    return value.map((v) => walk(v, key, opts));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v, k, opts);
    return out;
  }
  return value;
}

/**
 * Copy of a parsed event that is safe for the local metrics log: paths reduced or hashed as
 * configured, and the user token (`userId`, a stable identifier that has no use in a local file)
 * blanked. Values that merely look like absolute paths are treated the same, so a field that is
 * added to an event later cannot leak one by accident.
 */
export function sanitizeForLocalLog(
  data: Record<string, any>,
  opts: SanitizeOptions,
): Record<string, any> {
  const out = walk(data, "", opts) as Record<string, any>;
  if ("userId" in out) out.userId = "";
  return out;
}

/** Salt for hashed paths: random, created once, kept next to the logs. Never throws. */
export function makeSaltProvider(dir: () => string): () => string {
  let cached: string | undefined;
  return () => {
    if (cached) return cached;
    try {
      const file = path.join(dir(), ".path_salt");
      try {
        cached = fs.readFileSync(file, "utf8").trim();
      } catch {
        cached = undefined;
      }
      if (!cached) {
        cached = crypto.randomBytes(16).toString("hex");
        fs.writeFileSync(file, cached, { mode: 0o600 });
      }
    } catch {
      // read-only disk: correlation then works within this process only
      cached ??= crypto.randomBytes(16).toString("hex");
    }
    return cached;
  };
}
