/** OpenAPI 3 and Swagger 2: what is in a description, one endpoint of it, two versions, and the source against it. */
import * as path from "node:path";

import { parse as parseYaml } from "yaml";

import type { IDE } from "../..";
import { lineOf, withoutComments } from "../../database/project/text";
import { typeFields } from "../../database/project/scan";
import { isSecurityConcern } from "../../indexing/ignore";
import { countOf, hashWord, wordsIn } from "../projectIndex/facts";
import { ProjectIndex, toFileUri } from "../projectIndex/projectIndex";
import { normal, projectRoutes, routeLine, shape, isForTests } from "./routes";

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
export interface Spec {
  file: string;
  doc: any;
  /** Part of the address that comes before all paths. */
  base: string;
}
export interface Endpoint {
  method: string;
  path: string;
  op: any;
  /** Of the path: they count for all of its operations. */
  shared: any[];
}

const NAME =
  /(^|\/)[\w.-]*(openapi|swagger|api-docs|api-spec)[\w.-]*\.(ya?ml|json)$/i;
export async function findSpecs(
  ide: IDE,
  index: ProjectIndex,
): Promise<string[]> {
  const named = index.files.filter((f) => NAME.test(f));
  if (named.length > 0) return named.sort((a, b) => a.length - b.length);
  // by what is in it, among the few that can be one
  const maybe = index.files
    .filter((f) =>
      /(^|\/)[\w.-]*(api|spec|contract|schema)[\w.-]*\.(ya?ml|json)$/i.test(f),
    )
    .slice(0, 60);
  const texts = await Promise.all(
    maybe.map((f) =>
      isSecurityConcern(f)
        ? ""
        : ide.readFile(toFileUri(index, f)).catch(() => ""),
    ),
  );
  return maybe.filter((_, i) =>
    /^\s*\{?\s*["']?(openapi|swagger)["']?\s*:/m.test(texts[i].slice(0, 2000)),
  );
}

export function parseSpec(text: string, file: string): Spec {
  let doc: any;
  try {
    doc = file.endsWith(".json")
      ? JSON.parse(text)
      : parseYaml(text, { maxAliasCount: 200 });
  } catch (e) {
    throw new Error(
      `${file} cannot be read: ${(e as Error).message.split("\n")[0]}`,
    );
  }
  if (
    !doc ||
    typeof doc !== "object" ||
    !(doc.openapi || doc.swagger) ||
    !doc.paths
  )
    throw new Error(
      `${file} is no OpenAPI or Swagger description: it has no paths or does not say its version.`,
    );
  const server = String(doc.servers?.[0]?.url ?? "");
  const base =
    doc.basePath ?? server.replace(/^\w+:\/\/[^/]+/, "").replace(/\/$/, "");
  return { file, doc, base: base === "/" ? "" : base };
}

export function endpoints(spec: Spec): Endpoint[] {
  return Object.entries<any>(spec.doc.paths).flatMap(([p, item]) =>
    METHODS.filter((m) => item?.[m]).map((m) => ({
      method: m.toUpperCase(),
      path: p,
      op: item[m],
      shared: item.parameters ?? [],
    })),
  );
}
const cut = (s: unknown, n = 100) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n)} …` : t;
};

export function deref(spec: Spec, x: any, seen: string[] = []): any {
  if (typeof x?.$ref !== "string") return x;
  if (!x.$ref.startsWith("#/") || seen.includes(x.$ref))
    return { $name: x.$ref };
  const at = x.$ref
    .slice(2)
    .split("/")
    .reduce(
      (o: any, k: string) =>
        o?.[decodeURIComponent(k).replace(/~1/g, "/").replace(/~0/g, "~")],
      spec.doc,
    );
  const v = deref(spec, at, [...seen, x.$ref]);
  return v && typeof v === "object"
    ? { ...v, $name: x.$ref.split("/").at(-1) }
    : v;
}
/** The fields of an object, those of `allOf` with them. */
export function fieldsOf(
  spec: Spec,
  schema: any,
  depth = 0,
): Map<string, { type: string; required: boolean }> {
  const s = deref(spec, schema);
  const out = new Map<string, { type: string; required: boolean }>();
  if (!s || depth > 6) return out;
  for (const part of s.allOf ?? [])
    fieldsOf(spec, part, depth + 1).forEach((v, k) => out.set(k, v));
  const must = new Set<string>(s.required ?? []);
  for (const [k, v] of Object.entries<any>(s.properties ?? {}))
    out.set(k, { type: typeOf(spec, v), required: must.has(k) });
  must.forEach(
    (k) => out.has(k) && out.set(k, { ...out.get(k)!, required: true }),
  );
  return out;
}
export function typeOf(spec: Spec, schema: any): string {
  const s = deref(spec, schema);
  if (!s) return "any";
  if (s.enum)
    return s.enum
      .slice(0, 8)
      .map((e: unknown) => JSON.stringify(e))
      .join(" | ");
  const one = s.oneOf ?? s.anyOf;
  if (one) return one.map((x: any) => typeOf(spec, x)).join(" | ");
  const t = Array.isArray(s.type) ? s.type.join(" | ") : s.type;
  if (t === "array") return `${typeOf(spec, s.items)}[]`;
  if (s.$name && (t === "object" || s.properties || s.allOf || !t))
    return String(s.$name);
  return `${t ?? (s.properties ? "object" : "any")}${s.format ? ` (${s.format})` : ""}${s.nullable ? " | null" : ""}`;
}
/** Swagger 2 has the body among the parameters. */
function bodyOf(
  spec: Spec,
  e: Endpoint,
): { schema: any; required: boolean; kind: string } | undefined {
  const b = deref(spec, e.op.requestBody);
  if (b?.content) {
    const [kind, c] = Object.entries<any>(b.content)[0] ?? [];
    return kind
      ? { schema: c.schema, required: !!b.required, kind }
      : undefined;
  }
  const p = [...e.shared, ...(e.op.parameters ?? [])]
    .map((x) => deref(spec, x))
    .find((x) => x?.in === "body");
  return (
    p && { schema: p.schema, required: !!p.required, kind: "application/json" }
  );
}
const parameters = (spec: Spec, e: Endpoint) => {
  const by = new Map<string, any>();
  for (const x of [...e.shared, ...(e.op.parameters ?? [])]) {
    const p = deref(spec, x);
    if (p && p.in !== "body") by.set(`${p.in} ${p.name}`, p);
  }
  return [...by.values()];
};

export function specOverview(spec: Spec): string[] {
  const all = endpoints(spec);
  const by = new Map<string, number>();
  for (const e of all)
    for (const t of e.op.tags ?? ["without a tag"])
      by.set(t, (by.get(t) ?? 0) + 1);
  const { doc } = spec;
  const schemas = Object.keys(doc.components?.schemas ?? doc.definitions ?? {});
  const auth = Object.entries<any>(
    doc.components?.securitySchemes ?? doc.securityDefinitions ?? {},
  );
  return [
    `${spec.file}: ${cut(doc.info?.title ?? "without a title")} ${doc.info?.version ?? ""}, ${doc.openapi ? `OpenAPI ${doc.openapi}` : `Swagger ${doc.swagger}`}`,
    `${all.length} endpoints, ${schemas.length} schemas${spec.base ? `, all under ${spec.base}` : ""}`,
    `By tag: ${[...by]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([t, n]) => `${t} (${n})`)
      .join(", ")}`,
    ...(schemas.length > 0
      ? [
          `Schemas: ${schemas.slice(0, 40).join(", ")}${schemas.length > 40 ? " …" : ""}`,
        ]
      : []),
    ...(auth.length > 0
      ? [
          `Access: ${auth.map(([n, a]) => `${n} (${a.type}${a.scheme ? `, ${a.scheme}` : ""}${a.in ? `, in ${a.in}` : ""})`).join(", ")}`,
        ]
      : []),
    ...all
      .filter((e) => e.op.deprecated)
      .slice(0, 10)
      .map((e) => `Deprecated: ${e.method} ${e.path}`),
  ];
}
export function endpointList(spec: Spec, search: string): string[] {
  const q = search.toLowerCase();
  const all = endpoints(spec);
  const list = q
    ? all.filter((e) =>
        `${e.method} ${e.path} ${e.op.operationId ?? ""} ${e.op.summary ?? ""} ${(e.op.tags ?? []).join(" ")}`
          .toLowerCase()
          .includes(q),
      )
    : all;
  return [
    `${list.length} of ${all.length} endpoints of ${spec.file}`,
    ...list
      .slice(0, 80)
      .map(
        (e) =>
          `  ${e.method} ${e.path}${e.op.operationId ? ` (${e.op.operationId})` : ""}${e.op.summary ? `: ${cut(e.op.summary, 80)}` : ""}${e.op.deprecated ? " [deprecated]" : ""}`,
      ),
    ...(list.length > 80
      ? [`  and ${list.length - 80} more; narrow it with search`]
      : []),
  ];
}

export function findEndpoint(
  spec: Spec,
  method: string | undefined,
  given: string,
): Endpoint {
  const all = endpoints(spec);
  const own = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/i.exec(
    given.trim(),
  );
  const m = (own?.[1] ?? method)?.toUpperCase();
  const p = own?.[2] ?? given.trim();
  const want = shape(p);
  let found = all.filter(
    (e) =>
      (shape(e.path) === want ||
        shape(spec.base + e.path) === want ||
        e.op.operationId === p) &&
      (!m || e.method === m),
  );
  // a real address: /users/12 is /users/{id}
  if (found.length === 0)
    found = all.filter(
      (e) =>
        (!m || e.method === m) &&
        new RegExp(
          `^${shape(e.path)
            .replace(/[.*+?^$()|[\]\\]/g, "\\$&")
            .replace(/\{\}/g, "[^/]+")}$`,
        ).test(normal(p.replace(spec.base, "")).toLowerCase()),
    );
  if (found.length === 1) return found[0];
  if (found.length > 1)
    throw new Error(
      `${p} has several: ${found.map((e) => `${e.method} ${e.path}`).join(", ")}. Say which one with method.`,
    );
  const words = wordsIn(p);
  const near = all
    .filter((e) => wordsIn(e.path).some((w) => words.includes(w)))
    .slice(0, 8);
  throw new Error(
    `${spec.file} has no ${m ? `${m} ` : ""}${p}.${near.length > 0 ? ` Similar: ${near.map((e) => `${e.method} ${e.path}`).join(", ")}.` : ""}`,
  );
}
export function endpointText(spec: Spec, e: Endpoint): string[] {
  const body = bodyOf(spec, e);
  const show = (schema: any, indent = "  "): string[] => {
    const f = [...fieldsOf(spec, schema)];
    return f.length > 0
      ? f
          .slice(0, 40)
          .map(([k, v]) => `${indent}${k}${v.required ? "" : "?"}: ${v.type}`)
      : [`${indent}${typeOf(spec, schema)}`];
  };
  const security = e.op.security ?? spec.doc.security;
  return [
    `${e.method} ${spec.base}${e.path}${e.op.operationId ? ` (${e.op.operationId})` : ""}${e.op.deprecated ? " [deprecated]" : ""}`,
    ...(e.op.summary || e.op.description
      ? [cut(e.op.summary ?? e.op.description, 300)]
      : []),
    ...(security
      ? [
          `Access: ${security.length === 0 || security.some((s: any) => Object.keys(s).length === 0) ? "open" : security.map((s: any) => Object.keys(s).join(" and ")).join(" or ")}`,
        ]
      : []),
    ...(parameters(spec, e).length > 0
      ? [
          "Parameters:",
          ...parameters(spec, e).map(
            (p) =>
              `  ${p.name}${p.required ? "" : "?"} (${p.in}): ${typeOf(spec, p.schema ?? p)}${p.description ? ` — ${cut(p.description, 80)}` : ""}`,
          ),
        ]
      : []),
    ...(body
      ? [
          `Body (${body.kind}${body.required ? "" : ", optional"}): ${typeOf(spec, body.schema)}`,
          ...show(body.schema),
        ]
      : []),
    "Answers:",
    ...Object.entries<any>(e.op.responses ?? {}).flatMap(([code, r]) => {
      const x = deref(spec, r);
      const schema = x?.content
        ? Object.values<any>(x.content)[0]?.schema
        : x?.schema;
      return [
        `  ${code}${x?.description ? `: ${cut(x.description, 80)}` : ""}${schema ? `, ${typeOf(spec, schema)}` : ""}`,
        ...(schema && /^2/.test(code)
          ? show(deref(spec, schema)?.items ?? schema, "    ")
          : []),
      ];
    }),
  ];
}

/** Two versions of a description: what a client of the first one would notice in the second. */
export function compareSpecs(a: Spec, b: Spec): string[] {
  const key = (s: Spec, e: Endpoint) => `${e.method} ${shape(s.base + e.path)}`;
  const [ea, eb] = [
    new Map(endpoints(a).map((e) => [key(a, e), e])),
    new Map(endpoints(b).map((e) => [key(b, e), e])),
  ];
  const breaking: string[] = [];
  const other: string[] = [];
  for (const [k, e] of ea) {
    const f = eb.get(k);
    const name = `${e.method} ${e.path}`;
    if (!f) {
      breaking.push(`${name} is gone`);
      continue;
    }
    const [pa, pb] = [parameters(a, e), parameters(b, f)];
    for (const p of pb) {
      const was = pa.find((x) => x.name === p.name && x.in === p.in);
      if (!was && p.in !== "path")
        (p.required ? breaking : other).push(
          `${name}: new ${p.required ? "required " : ""}parameter ${p.name}`,
        );
      else if (was && !was.required && p.required)
        breaking.push(`${name}: parameter ${p.name} is required now`);
      else if (was && typeOf(a, was.schema ?? was) !== typeOf(b, p.schema ?? p))
        breaking.push(
          `${name}: parameter ${p.name} was ${typeOf(a, was.schema ?? was)}, is ${typeOf(b, p.schema ?? p)}`,
        );
    }
    for (const p of pa)
      if (
        p.in !== "path" &&
        !pb.some((x) => x.name === p.name && x.in === p.in)
      )
        other.push(`${name}: parameter ${p.name} is gone`);
    const [ba, bb] = [bodyOf(a, e), bodyOf(b, f)];
    const [fa, fb] = [
      ba ? fieldsOf(a, ba.schema) : new Map(),
      bb ? fieldsOf(b, bb.schema) : new Map(),
    ];
    for (const [n, v] of fb) {
      const was = fa.get(n);
      if (!was)
        (v.required ? breaking : other).push(
          `${name}: new ${v.required ? "required " : ""}field ${n} in the body`,
        );
      else if (!was.required && v.required)
        breaking.push(`${name}: ${n} in the body is required now`);
      else if (was.type !== v.type)
        breaking.push(
          `${name}: ${n} in the body was ${was.type}, is ${v.type}`,
        );
    }
    for (const n of fa.keys())
      if (!fb.has(n)) other.push(`${name}: field ${n} of the body is gone`);
    const answer = (s: Spec, x: Endpoint) => {
      const r = deref(s, x.op.responses?.["200"] ?? x.op.responses?.["201"]);
      const schema = r?.content
        ? Object.values<any>(r.content)[0]?.schema
        : r?.schema;
      return fieldsOf(s, deref(s, schema)?.items ?? schema);
    };
    const [ra, rb] = [answer(a, e), answer(b, f)];
    for (const [n, v] of ra) {
      const is = rb.get(n);
      if (!is) breaking.push(`${name}: the answer has no ${n} any more`);
      else if (is.type !== v.type)
        breaking.push(
          `${name}: ${n} in the answer was ${v.type}, is ${is.type}`,
        );
    }
    for (const n of rb.keys())
      if (!ra.has(n)) other.push(`${name}: the answer has ${n} as well`);
  }
  for (const [k, e] of eb)
    if (!ea.has(k)) other.push(`${e.method} ${e.path} is new`);
  return [
    `${a.file} (${a.doc.info?.version ?? "?"}) and ${b.file} (${b.doc.info?.version ?? "?"}): ${ea.size} and ${eb.size} endpoints`,
    ...(breaking.length > 0
      ? [
          `Would break a client of the first (${breaking.length}):`,
          ...breaking.slice(0, 50).map((x) => `  - ${x}`),
        ]
      : ["Nothing that would break a client of the first was found."]),
    ...(other.length > 0
      ? [
          `Other differences (${other.length}):`,
          ...other.slice(0, 40).map((x) => `  - ${x}`),
        ]
      : []),
  ];
}

/** The description against the routes of the source, and the body against its type. */
export async function compareWithSource(
  ide: IDE,
  index: ProjectIndex,
  spec: Spec,
  search: string,
): Promise<string[]> {
  const { routes, prefix } = await projectRoutes(ide, index);
  if (routes.length === 0)
    return [
      "No route was found in the source, so there is nothing to compare with.",
    ];
  // the prefix is in the description, in the address of its server, or in neither
  const forms = (p: string) =>
    new Set([shape(p), ...(prefix ? [shape(`${prefix}/${p}`)] : [])]);
  const all = endpoints(spec).filter(
    (e) =>
      !search ||
      `${e.method} ${e.path}`.toLowerCase().includes(search.toLowerCase()),
  );
  const used = new Set<(typeof routes)[number]>();
  const missing: string[] = [];
  const bodies: string[] = [];
  let same = 0;
  for (const e of all) {
    const want = new Set([shape(e.path), shape(spec.base + e.path)]);
    const r = routes.find(
      (x) =>
        (x.method === e.method || x.method === "ALL") &&
        [...forms(x.path)].some((f) => want.has(f)),
    );
    if (!r) {
      const other = routes.filter((x) =>
        [...forms(x.path)].some((f) => want.has(f)),
      );
      missing.push(
        `${e.method} ${e.path}${other.length > 0 ? `: the source has only ${other.map((o) => o.method).join(", ")} for it (${other[0].file}:${other[0].line})` : ""}`,
      );
      continue;
    }
    same++;
    used.add(r);
    const body = bodyOf(spec, e);
    if (r.body && body) {
      const [file, own] = await typeNamed(ide, index, r.body);
      const f = fieldsOf(spec, body.schema);
      if (own.length > 0 && f.size > 0) {
        const extra = own.filter((x) => !f.has(x));
        const gone = [...f].filter(([k]) => !own.includes(k));
        if (extra.length > 0 || gone.length > 0)
          bodies.push(
            `${e.method} ${e.path}: ${gone.length > 0 ? `${gone.map(([k, v]) => `${k}${v.required ? " (required)" : ""}`).join(", ")} only in the description` : ""}${gone.length > 0 && extra.length > 0 ? "; " : ""}${extra.length > 0 ? `${extra.join(", ")} only in ${r.body}` : ""} (${file})`,
          );
      }
    } else if (body && r.framework === "NestJS" && !r.body)
      bodies.push(
        `${e.method} ${e.path}: described with a body, and ${r.handler} takes none (${r.file}:${r.line})`,
      );
    const query = parameters(spec, e)
      .filter((p) => p.in === "query")
      .map((p) => p.name);
    if (r.query)
      for (const q of r.query)
        if (!query.includes(q))
          bodies.push(
            `${e.method} ${e.path}: ${r.handler} reads ${q} from the query, which is not described (${r.file}:${r.line})`,
          );
  }
  const extra = routes.filter(
    (r) =>
      !used.has(r) &&
      (!search ||
        `${r.method} ${r.path}`.toLowerCase().includes(search.toLowerCase())),
  );
  return [
    `${spec.file} against ${routes.length} routes of the source${prefix ? ` (under /${prefix.replace(/^\//, "")})` : ""}: ${same} of ${all.length} endpoints have one`,
    ...(missing.length > 0
      ? [
          `Described, but not found in the source (${missing.length}):`,
          ...missing.slice(0, 40).map((m) => `  - ${m}`),
        ]
      : []),
    ...(extra.length > 0
      ? [
          `In the source, but not described (${extra.length}):`,
          ...extra.slice(0, 40).map((r) => `  - ${routeLine(r)}`),
        ]
      : []),
    ...(bodies.length > 0
      ? [
          `Other parameters or fields (${bodies.length}):`,
          ...bodies.slice(0, 40).map((b) => `  - ${b}`),
        ]
      : []),
    ...(missing.length + extra.length + bodies.length === 0
      ? ["No difference was found."]
      : []),
    "Compared are methods, addresses, names of fields and query parameters. Types, answers and routes that are made while the program runs are not.",
  ];
}
async function typeNamed(
  ide: IDE,
  index: ProjectIndex,
  name: string,
): Promise<[string, string[]]> {
  for (const [f, x] of index.facts) {
    const d = x.declared.find((y) => y.name === name);
    if (!d || isForTests(f)) continue;
    const text = withoutComments(
      await ide.readFile(toFileUri(index, f)).catch(() => ""),
      "slash",
    );
    // what it takes over from another one is not looked at, so nothing is said about it
    if (new RegExp(`class\\s+${name}\\b[^{]*\\bextends\\b`).test(text))
      return [f, []];
    return [`${f}:${d.line}`, typeFields(text, name, f)];
  }
  return ["", []];
}

/** Code that asks for an address: its fixed parts next to each other in a text. */
export async function callersOf(
  ide: IDE,
  index: ProjectIndex,
  given: string,
): Promise<string[]> {
  const p = normal(
    given
      .replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, "")
      .replace(/^\w+:\/\/[^/]+/, ""),
  );
  const parts = p.split("/").filter(Boolean);
  const fixed = parts.filter((x) => !x.startsWith("{"));
  if (fixed.length === 0) return ["The address has no fixed part to look for."];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `["'\`/]${parts.map((x) => (x.startsWith("{") ? "(?:\\$\\{[^}]+\\}|[:{<\\[]?[\\w-]+[}>\\]]?|[\"'`]\\s*\\+[^+\"'`]+(?:\\+\\s*[\"'`])?)" : esc(x))).join("/")}(?=["'\`?/#]|$)`,
    "gm",
  );
  const words = [...new Set(fixed.flatMap(wordsIn))].map(hashWord);
  const files = [...index.facts]
    .filter(
      ([f, x]) =>
        !isSecurityConcern(f) && words.every((w) => countOf(x.words, w) > 0),
    )
    .map(([f]) => f);
  const { routes } = await projectRoutes(ide, index);
  const own = new Set(
    routes
      .filter((r) => shape(r.path) === shape(p))
      .map((r) => `${r.file}:${r.line}`),
  );
  const out: string[] = [];
  for (const f of files.slice(0, 400)) {
    const text = await ide.readFile(toFileUri(index, f)).catch(() => "");
    for (const m of text.matchAll(re)) {
      const line = lineOf(text, m.index!);
      if (own.has(`${f}:${line}`)) continue;
      // `/users/{id}/orders` is not a use of `/users/{id}`
      if (
        /^\/[\w$]/.test(
          text.slice(m.index! + m[0].length, m.index! + m[0].length + 2),
        )
      )
        continue;
      out.push(
        `${f}:${line}${isForTests(f) ? " (test)" : ""}: ${text.split("\n")[line - 1].trim().slice(0, 140)}`,
      );
    }
  }
  const list = [...new Set(out)];
  return list.length === 0
    ? [
        `Nothing in the source asks for ${p} in this form. An address that is put together from pieces is not found by this.`,
      ]
    : [
        `${list.length} places name ${p}:`,
        ...list.slice(0, 40).map((l) => `  ${l}`),
        ...(list.length > 40 ? [`  and ${list.length - 40} more`] : []),
      ];
}
export const baseName = (f: string) => path.posix.basename(f);
