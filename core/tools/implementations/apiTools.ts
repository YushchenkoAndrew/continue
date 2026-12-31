import type { ToolImpl } from ".";
import type { ContextItem, IDE } from "../..";
import { isPrivate } from "../../datasets/show";
import {
  indexOf,
  getProjectIndex,
  toFileUri,
} from "../projectIndex/projectIndex";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { maskSecrets } from "../approval/plan";
import type { PlanDraft } from "../approval/registry";
import { BuiltInToolNames } from "../builtIn";
import { redactSecretText } from "../memory/memoryStore";
import {
  callersOf,
  compareSpecs,
  compareWithSource,
  endpointList,
  endpointText,
  findEndpoint,
  findSpecs,
  parseSpec,
  Spec,
  specOverview,
} from "../project/openapi";
import { routesText } from "../project/investigate";
import { bodyOf, stoppable, withTimeout } from "../web/pages";
import { cut } from "./database";

const wrong = (m: string) =>
  new ContinueError(ContinueErrorReason.InvalidArguments, m);
const item = (name: string, content: string): ContextItem => ({
  name,
  description: "",
  content,
});
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

async function specOf(ide: IDE, given: string): Promise<Spec> {
  if (given) {
    const { index, path } = await indexOf(ide, given);
    if (!index.files.includes(path))
      throw wrong(`There is no ${given} in the workspace.`);
    return parseSpec(await ide.readFile(toFileUri(index, path)), path);
  }
  const index = await getProjectIndex(ide);
  const all = await findSpecs(ide, index);
  if (all.length === 0)
    throw wrong(
      'No OpenAPI or Swagger file was found. Many frameworks make it while they run: then it can be saved from there. what="routes" lists what the source answers.',
    );
  if (all.length > 1)
    throw wrong(
      `There are several: ${all.slice(0, 12).join(", ")}. Name one with spec.`,
    );
  return parseSpec(await ide.readFile(toFileUri(index, all[0])), all[0]);
}

export const apiInspectImpl: ToolImpl = async (args, extras) => {
  const { ide } = extras;
  const what = String(args.what ?? "overview");
  const search = text(args.search);
  const job = async (): Promise<string[]> => {
    if (what === "routes")
      return routesText(ide, await getProjectIndex(ide), search);
    if (what === "callers") {
      if (!text(args.endpoint))
        throw wrong("`endpoint` is missing, for example /users/{id}.");
      return callersOf(ide, await getProjectIndex(ide), text(args.endpoint));
    }
    const spec = await specOf(ide, text(args.spec));
    switch (what) {
      case "endpoints":
        return endpointList(spec, search);
      case "endpoint":
        if (!text(args.endpoint))
          throw wrong("`endpoint` is missing, for example GET /users/{id}.");
        return endpointText(
          spec,
          findEndpoint(spec, undefined, text(args.endpoint)),
        );
      case "compare":
        return compareWithSource(ide, await getProjectIndex(ide), spec, search);
      case "compare_versions":
        if (!text(args.with))
          throw wrong("`with` is missing: the file with the other version.");
        return compareSpecs(spec, await specOf(ide, text(args.with)));
      default:
        return specOverview(spec);
    }
  };
  try {
    return [item(`API: ${what}`, cut((await job()).join("\n"), extras))];
  } catch (e) {
    throw e instanceof ContinueError ? e : wrong((e as Error).message);
  }
};

// ------------------------------------------------------------------ one request, approved each time

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const MAX_BODY = 200_000;
const SECRET_HEADER = /authorization|cookie|token|key|secret|password/i;

/** What will be sent, and nothing that is put in without being shown. */
export async function planApiRequest(args: any): Promise<PlanDraft> {
  let url: URL;
  try {
    url = new URL(text(args.url));
  } catch {
    throw wrong(
      "`url` is needed as a whole address: http://localhost:3000/users",
    );
  }
  if (!/^https?:$/.test(url.protocol)) throw wrong("Only http and https.");
  if (url.username || url.password)
    throw wrong(
      "The address has a login in it. Leave it out; the user can send such a request himself.",
    );
  // of cloud machines: it gives out their credentials to whoever asks
  if (/^(169\.254\.|\[?fe80:|\[?fd00:ec2|metadata\.)/i.test(url.hostname))
    throw wrong("This address belongs to the machine itself and is not asked.");
  const method = text(args.method).toUpperCase() || "GET";
  if (!METHODS.includes(method))
    throw wrong(`\`method\` is one of ${METHODS.join(", ")}.`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(
    args.headers && typeof args.headers === "object" ? args.headers : {},
  )) {
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(k) || /[\r\n]/.test(String(v)))
      throw wrong(`The header ${JSON.stringify(k)} cannot be sent.`);
    if (/^\$\{?\w+\}?$|^Bearer \$/.test(String(v)))
      throw wrong(
        `${k} names a variable. Values of variables are not put in: secrets are not sent from here by themselves.`,
      );
    headers[k] = String(v);
  }
  let body: string | undefined;
  if (args.body !== undefined && args.body !== null && args.body !== "") {
    if (method === "GET" || method === "HEAD")
      throw wrong(`${method} has no body.`);
    const text =
      typeof args.body === "string"
        ? args.body
        : String(JSON.stringify(args.body));
    if (text.length > MAX_BODY) throw wrong("The body is too large.");
    body = text;
    if (!Object.keys(headers).some((h) => /^content-type$/i.test(h)))
      headers["Content-Type"] = /^\s*[[{]/.test(text)
        ? "application/json"
        : "text/plain";
  }
  const local = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(url.hostname);
  const reads = ["GET", "HEAD", "OPTIONS"].includes(method);
  let asJson = body;
  try {
    // sent as it is; on the card its secrets are covered like those of the headers
    if (body)
      asJson = JSON.stringify(
        withoutPrivateFields(JSON.parse(body), "•••"),
        null,
        2,
      );
  } catch {
    // it is shown as it is
  }
  return {
    tool: BuiltInToolNames.ApiRequest,
    kind: "request",
    title: `Send a ${method} request`,
    approve: "Send",
    run: {
      by: "request",
      method,
      url: url.toString(),
      headers,
      ...(body !== undefined && { body }),
    },
    shown: {
      request: {
        method,
        url: maskSecrets(url.toString()).text,
        headers: Object.entries(headers).map(([k, v]) => ({
          name: k,
          value: SECRET_HEADER.test(k) ? "•••" : v,
        })),
        ...(asJson !== undefined && { body: maskSecrets(asJson).text }),
        local,
      },
      effects: [
        reads
          ? `A ${method} should only read, but the server decides what it does.`
          : `${method} can change data on the server.`,
      ],
      effectsKnown: false,
      notes: local ? [] : [`It leaves this computer and goes to ${url.host}.`],
    },
  };
}

export const apiRequestImpl: ToolImpl = async (_args, extras) => {
  const run = extras.plan?.run;
  if (run?.by !== "request")
    throw new Error("Not run: the user has to approve this first.");
  const began = Date.now();
  return stoppable(extras.toolCallId, async (signal) => {
    const { resp, body } = await withTimeout(20_000, signal, async (s) => {
      const resp: Response = await (extras.fetch as any)(run.url, {
        method: run.method,
        headers: { ...run.headers },
        ...(run.body !== undefined && { body: run.body }),
        redirect: "manual",
        signal: s,
      }).catch((e: unknown) => {
        if (s.aborted) throw e;
        const why = String(
          (e as any)?.cause?.code ??
            (e as any)?.code ??
            (e as Error)?.message ??
            e,
        ).slice(0, 120);
        throw new ContinueError(
          ContinueErrorReason.CommandExecutionFailed,
          `${new URL(run.url).host} did not answer (${why}). ${/ECONNREFUSED/.test(why) ? "Nothing listens there: is the server running?" : ""}`.trim(),
        );
      });
      return {
        resp,
        body:
          run.method === "HEAD" ? { text: "", cut: false } : await bodyOf(resp),
      };
    });
    const type = resp.headers.get("content-type") ?? "";
    let shown = body.text;
    if (/json/.test(type) || /^\s*[[{]/.test(shown)) {
      try {
        shown = JSON.stringify(
          withoutPrivateFields(JSON.parse(shown)),
          null,
          1,
        );
      } catch {
        // not whole, or no JSON
      }
    }
    const to = resp.headers.get("location");
    return [
      item(
        `${run.method} ${new URL(run.url).pathname}: ${resp.status}`,
        cut(
          [
            `${run.method} ${maskSecrets(run.url).text}`,
            `Answer: ${resp.status} ${resp.statusText}, ${Date.now() - began} ms${type ? `, ${type}` : ""}, ${body.text.length.toLocaleString("en")} characters${body.cut ? " (cut)" : ""}`,
            ...(to ? [`It leads on to ${to}, which was not followed.`] : []),
            "",
            redactSecretText(shown),
          ].join("\n"),
          extras,
        ),
      ),
    ];
  });
};
/** Tokens and passwords in an answer are not for the model. */
function withoutPrivateFields(
  v: unknown,
  mask = "[hidden]",
  depth = 0,
): unknown {
  if (depth > 12 || !v || typeof v !== "object") return v;
  if (Array.isArray(v))
    return v.map((x) => withoutPrivateFields(x, mask, depth + 1));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k,
      (isPrivate(k) || /^(access|refresh|id)_?token$/i.test(k)) &&
      x !== null &&
      typeof x !== "object"
        ? mask
        : withoutPrivateFields(x, mask, depth + 1),
    ]),
  );
}
