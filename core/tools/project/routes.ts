/** Which addresses the source answers, read from the calls and decorators of the usual frameworks. */
import { isTestPath } from "../../util/testFile";
import type { IDE } from "../..";
import {
  calls,
  entriesOf,
  lineOf,
  literal,
  pieces,
  closing,
  withoutComments,
} from "../../database/project/text";
import { isSecurityConcern } from "../../indexing/ignore";
import { countOf, hashWord, stem } from "../projectIndex/facts";
import { fromEachFile } from "../projectIndex/derived";
import { ProjectIndex, toFileUri } from "../projectIndex/projectIndex";

export interface Route {
  method: string;
  /** With `{name}` for each part that can be anything. */
  path: string;
  file: string;
  line: number;
  handler?: string;
  framework: string;
  /** Nest: the type of the body, and names that are read from the query. */
  body?: string;
  query?: string[];
}

const METHODS = "get|post|put|patch|delete|head|options|all";
/** Tests, and what they are made of. */
export const isForTests = (path: string) =>
  isTestPath(path) || /(^|\/)(fixtures?|__mocks__)\//i.test(path);
const WORDS = [
  "get",
  "post",
  "route",
  "router",
  "controller",
  "path",
  "handler",
  "mapping",
  "httpget",
  "prefix",
].map((w) => hashWord(stem(w)));

/** `:id`, `<int:id>`, `[id]`, `{id:\d+}` are `{id}`; no slash at the end. */
export function normal(p: string): string {
  const s = `/${p}`
    .replace(/\(\?P<(\w+)>(?:[^()]|\([^()]*\))*\)/g, "{$1}")
    .replace(/<(?:\w+:)?(\w+)>/g, "{$1}")
    .replace(/\[\[?\.\.\.(\w+)\]?\]/g, "{$1}")
    .replace(/\[(\w+)\]/g, "{$1}")
    .replace(/\{\*?(\w+)[^}]*\}/g, "{$1}")
    .replace(/:(\w+)(?:\([^)]*\))?\??/g, "{$1}")
    .replace(/[\^$]/g, "")
    .replace(/\/{2,}/g, "/");
  return s.length > 1 ? s.replace(/\/$/, "") : s;
}
const join = (...p: (string | undefined)[]) =>
  normal(p.filter(Boolean).join("/"));

export function routesIn(raw: string, file: string): Route[] {
  const ext = file.slice(file.lastIndexOf(".") + 1);
  const text = withoutComments(
    raw,
    ext === "py" || ext === "rb" ? "hash" : "slash",
  );
  const out: Route[] = [];
  const add = (
    at: number,
    method: string,
    path: string,
    framework: string,
    more: Partial<Route> = {},
  ) =>
    out.push({
      method: method.toUpperCase(),
      path,
      file,
      line: lineOf(text, at),
      framework,
      ...more,
    });

  if (/^([cm]?[jt]sx?)$/.test(ext)) {
    if (/@Controller\s*\(/.test(text)) nest(text, add);
    // app/users/[id]/route.ts and pages/api/users.ts of Next
    const app = /(?:^|\/)app\/(.*?)\/?route\.[jt]sx?$/.exec(file);
    if (app)
      for (const m of text.matchAll(
        /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
      ))
        add(
          m.index!,
          m[1],
          normal(app[1].replace(/\([^)]*\)\/?/g, "")),
          "Next.js",
          { handler: m[1] },
        );
    const page = /(?:^|\/)pages\/(api\/.*?)(?:\/index)?\.[jt]s$/.exec(file);
    if (page && /export\s+default/.test(text))
      add(text.search(/export\s+default/), "ALL", normal(page[1]), "Next.js");
    if (!/@Controller\s*\(/.test(text))
      for (const c of calls(
        text,
        new RegExp(
          `\\b(\\w*(?:app|router|server|fastify|route|api|r)\\w*)\\.(${METHODS})`,
          "i",
        ),
      )) {
        const p = literal(c.args[0]?.text);
        // `cache.get("key")` has the same form: an address begins with a slash, and there is something to call
        if (p === undefined || !/^\//.test(p) || c.args.length < 2) continue;
        const last = c.args.at(-1)!.text;
        add(
          c.at,
          c.match[2] === "all" ? "ALL" : c.match[2],
          normal(p),
          "Express",
          { ...(/^[\w.]+$/.test(last) && { handler: last }) },
        );
      }
    for (const c of calls(text, /\b(?:fastify|app|server)\.(route)/)) {
      const o = entriesOf(c.args[0]);
      const p = literal(o.get("url")?.text ?? o.get("path")?.text);
      if (p)
        add(
          c.at,
          literal(o.get("method")?.text) ?? "ALL",
          normal(p),
          "Fastify",
        );
    }
  } else if (ext === "py") {
    const prefixes = new Map(
      [...text.matchAll(/(\w+)\s*=\s*(?:APIRouter|Blueprint)\(([^\n]*)/g)].map(
        (m) => [m[1], /(?:url_)?prefix\s*=\s*["']([^"']+)/.exec(m[2])?.[1]],
      ),
    );
    for (const m of text.matchAll(
      /@(\w+)\.(get|post|put|patch|delete|route|head|api_route)\(\s*["']([^"']*)["']([^\n]*)/g,
    )) {
      const name = /\n\s*(?:async\s+)?def\s+(\w+)/.exec(
        text.slice(m.index!, m.index! + 1500),
      )?.[1];
      const methods =
        m[2] === "route" || m[2] === "api_route"
          ? [
              ...(
                /methods\s*=\s*\[([^\]]*)/.exec(m[4])?.[1] ?? "'GET'"
              ).matchAll(/["'](\w+)["']/g),
            ].map((x) => x[1])
          : [m[2]];
      for (const x of methods)
        add(
          m.index!,
          x,
          join(prefixes.get(m[1]), m[3]),
          m[2] === "route" ? "Flask" : "FastAPI",
          { ...(name && { handler: name }) },
        );
    }
    if (/urlpatterns/.test(text))
      for (const m of text.matchAll(
        /\b(?:re_)?path\(\s*r?["']([^"']*)["']\s*,\s*([\w.]+)/g,
      ))
        if (m[2] !== "include")
          add(m.index!, "ALL", normal(m[1]), "Django", { handler: m[2] });
  } else if (ext === "java" || ext === "kt") {
    if (/@(Rest)?Controller\b/.test(text)) {
      const at = text.search(/\bclass\s+\w+/);
      const base = mapping(text.slice(0, at))[0]?.path;
      for (const m of mapping(text.slice(at)))
        add(at + m.at, m.method, join(base, m.path), "Spring", {
          ...(m.handler && { handler: m.handler }),
        });
    }
  } else if (ext === "cs") {
    const cls = /class\s+(\w+?)Controller\b/.exec(text);
    const base = /\[Route\(\s*"([^"]*)"/
      .exec(cls ? text.slice(0, cls.index) : "")?.[1]
      ?.replace(/\[controller\]/i, cls?.[1].toLowerCase() ?? "");
    for (const m of text.matchAll(
      /\[Http(Get|Post|Put|Patch|Delete)(?:\(\s*"([^"]*)"[^\]]*)?\)?\]/g,
    ))
      add(m.index!, m[1], join(base, m[2]), "ASP.NET", {});
    for (const m of text.matchAll(
      /\.Map(Get|Post|Put|Patch|Delete)\(\s*"([^"]+)"/g,
    ))
      add(m.index!, m[1], normal(m[2]), "ASP.NET");
  } else if (ext === "php") {
    for (const m of text.matchAll(
      /Route::(get|post|put|patch|delete|any)\(\s*["']([^"']+)["']\s*,\s*(?:\[\s*\\?([\w\\]+)::class\s*,\s*["'](\w+)["'])?/g,
    ))
      add(m.index!, m[1] === "any" ? "ALL" : m[1], normal(m[2]), "Laravel", {
        ...(m[4] && { handler: `${m[3].split("\\").at(-1)}.${m[4]}` }),
      });
  } else if (ext === "rb") {
    if (/routes\.draw/.test(text)) {
      for (const m of text.matchAll(
        /^\s*(get|post|put|patch|delete)\s+["']([^"']+)["'](?:\s*(?:,\s*to:|=>)\s*["']([\w/#]+)["'])?/gm,
      ))
        add(m.index!, m[1], normal(m[2]), "Rails", {
          ...(m[3] && { handler: m[3] }),
        });
      for (const m of text.matchAll(
        /^\s*resources\s+:(\w+)(?:.*\bonly:\s*(?:\[([^\]]*)\]|:(\w+)))?/gm,
      )) {
        const only = (m[2] ?? m[3])?.match(/\w+/g);
        for (const [a, method, p] of [
          ["index", "GET", ""],
          ["show", "GET", "/{id}"],
          ["create", "POST", ""],
          ["update", "PATCH", "/{id}"],
          ["destroy", "DELETE", "/{id}"],
        ])
          if (!only || only.includes(a))
            add(m.index!, method, `/${m[1]}${p}`, "Rails", {
              handler: `${m[1]}#${a}`,
            });
      }
    }
  } else if (ext === "go") {
    for (const m of text.matchAll(
      /\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete|HandleFunc|Handle)\(\s*"([^"]+)"\s*,\s*([\w.]+)?/g,
    )) {
      const own = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/.*)$/.exec(m[2]);
      if (!own && !m[2].startsWith("/")) continue;
      add(
        m.index!,
        own ? own[1] : /^Handle/.test(m[1]) ? "ALL" : m[1],
        normal(own ? own[2] : m[2]),
        "Go",
        { ...(m[3] && { handler: m[3] }) },
      );
    }
  }
  return out;
}

function nest(
  text: string,
  add: (
    at: number,
    method: string,
    path: string,
    framework: string,
    more?: Partial<Route>,
  ) => void,
) {
  for (const c of calls(text, /@(Controller)/)) {
    const o = c.args[0]?.text.startsWith("{")
      ? entriesOf(c.args[0])
      : undefined;
    const bases = o ? pathsOf(o.get("path")?.text) : pathsOf(c.args[0]?.text);
    const version = o && literal(o.get("version")?.text);
    const cls = /\bclass\s+(\w+)[^{]*\{/g;
    cls.lastIndex = c.close;
    const m = cls.exec(text);
    if (!m) continue;
    const end = closing(text, cls.lastIndex - 1);
    const body = text.slice(0, end < 0 ? text.length : end);
    const re = /@(Get|Post|Put|Patch|Delete|All|Head|Options|Sse)\s*\(/g;
    re.lastIndex = cls.lastIndex;
    for (let d = re.exec(body); d; d = re.exec(body)) {
      const close = closing(body, re.lastIndex - 1);
      if (close < 0) continue;
      const own = pathsOf(pieces(body, re.lastIndex, close)[0]?.text);
      // the method behind all of its decorators
      let i = close + 1;
      for (;;) {
        const more = /^\s*@[\w.]+\s*(\()?/.exec(body.slice(i));
        if (!more) break;
        const e = more[1]
          ? closing(body, i + more[0].length - 1)
          : i + more[0].length - 1;
        if (e < 0) break;
        i = e + 1;
      }
      const h =
        /^\s*(?:(?:public|private|protected|async|static)\s+)*(\w+)\s*(\()/.exec(
          body.slice(i),
        );
      const open = h ? i + h[0].length - 1 : -1;
      const args = open > 0 ? body.slice(open, closing(body, open) + 1) : "";
      const dto =
        /@Body\(\s*(?:[^()]|\([^()]*\))*\)\s*\w+\s*\??\s*:\s*(\w+)/.exec(
          args,
        )?.[1];
      const query = [...args.matchAll(/@Query\(\s*["'](\w+)["']/g)].map(
        (q) => q[1],
      );
      for (const b of bases)
        for (const p of own)
          add(
            d.index,
            d[1] === "Sse" ? "GET" : d[1],
            join(version && `v${version}`, b, p),
            "NestJS",
            {
              handler: `${m[1]}.${h?.[1] ?? "?"}`,
              ...(dto && { body: dto }),
              ...(query.length > 0 && { query }),
            },
          );
    }
  }
}
const pathsOf = (s: string | undefined): string[] => {
  if (!s) return [""];
  if (s.startsWith("["))
    return pieces(s.slice(1, -1)).flatMap((p) => literal(p.text) ?? []);
  return [literal(s) ?? `{${s.replace(/\W+/g, "_").slice(0, 40)}}`];
};
function mapping(text: string) {
  return [
    ...text.matchAll(
      /@(Get|Post|Put|Patch|Delete|Request)Mapping(?:\s*\(([^)]*)\))?/g,
    ),
  ].map((m) => ({
    at: m.index!,
    method:
      m[1] === "Request"
        ? (/RequestMethod\.(\w+)/.exec(m[2] ?? "")?.[1] ?? "ALL")
        : m[1],
    path: /["']([^"']*)["']/.exec(m[2] ?? "")?.[1] ?? "",
    handler:
      /^\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public\s+)?[\w<>?,.\s[\]]+?\s(\w+)\s*\(/.exec(
        text.slice(m.index! + m[0].length, m.index! + 600),
      )?.[1],
  }));
}

/** Of the whole project, tests left out; with the prefix that Nest or Express puts before all of them. */
export async function projectRoutes(
  ide: IDE,
  index: ProjectIndex,
): Promise<{ routes: Route[]; prefix?: string }> {
  const files = [...index.facts]
    .filter(
      ([f, x]) =>
        !isForTests(f) &&
        !isSecurityConcern(f) &&
        (WORDS.some((w) => countOf(x.words, w) > 0) ||
          /(^|\/)(route\.[jt]sx?|urls\.py|routes\.rb)$/.test(f)),
    )
    .map(([f]) => f);
  const found = await fromEachFile(ide, index, files, "routes", (text, f) =>
    text.length > 400_000
      ? { routes: [] }
      : {
          routes: routesIn(text, f),
          prefix: /\.setGlobalPrefix\(\s*["'`]([^"'`]+)/.exec(text)?.[1],
        },
  );
  const routes = [...found.values()].flatMap((x) => x.routes);
  const prefix = [...found.values()].find((x) => x.prefix)?.prefix;
  routes.sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
  return { routes, ...(prefix && { prefix }) };
}
/** The same address, whatever its parts are called. */
export const shape = (p: string) =>
  normal(p)
    .replace(/\{[^}]*\}/g, "{}")
    .toLowerCase();
export const routeLine = (r: Route) =>
  `${r.method} ${r.path} → ${r.handler ? `${r.handler}, ` : ""}${r.file}:${r.line}`;
