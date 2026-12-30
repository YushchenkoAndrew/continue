import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";

/**
 * Stands between the editor and the server and passes everything on as it is. Of each chat request it
 * writes one line: times, counts, names of tools, paths of files. No text of a prompt or an answer.
 */
export async function startRecorder(origin, file) {
  const target = new URL(origin);
  const lib = target.protocol === "https:" ? https : http;
  const write = (line) => fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  const server = http.createServer((q, r) => {
    const parts = [];
    q.on("data", (d) => parts.push(d));
    q.on("end", () => {
      const body = Buffer.concat(parts);
      const at = Date.now();
      const chat = q.method === "POST" && /\/chat\/completions$/.test(q.url);
      const seen = chat ? request(body) : undefined;
      const answer = reader();
      const pass = lib.request(
        new URL(q.url, target),
        { method: q.method, headers: { ...q.headers, host: target.host } },
        (back) => {
          r.writeHead(back.statusCode, back.headers);
          back.on("data", (d) => {
            if (chat) answer.add(d);
            r.write(d);
          });
          back.on("end", () => {
            r.end();
            if (chat)
              write({
                kind: "chat",
                at,
                end: Date.now(),
                ...seen,
                ...answer.done(at),
                status: back.statusCode,
              });
            else if (q.url.startsWith("/props"))
              write({ kind: "props", at, status: back.statusCode });
          });
          back.on("error", () => r.destroy());
        },
      );
      pass.on("error", (e) => {
        write({ kind: "error", at, path: q.url.split("?")[0], error: e.code });
        if (!r.headersSent) r.writeHead(502);
        r.end();
      });
      // the user pressed stop: the server has to hear of it
      r.on("close", () => {
        if (!r.writableEnded) {
          pass.destroy();
          if (chat)
            write({
              kind: "chat",
              at,
              end: Date.now(),
              ...seen,
              ...answer.done(at),
              stopped: true,
            });
        }
      });
      pass.end(body);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: server.address().port,
    stop: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections?.();
      }),
  };
}

/** Of a call: its tool, the file it is about, and a mark to recognise the same call again. */
export function callOf(c) {
  let args = {};
  try {
    args = JSON.parse(c.function?.arguments || "{}");
  } catch {
    // cut off
  }
  const files = [args.filepath, args.path, ...[].concat(args.files ?? [])]
    .filter((f) => typeof f === "string")
    .concat(
      typeof args.patch === "string"
        ? [...args.patch.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)].map(
            (m) => m[1].trim(),
          )
        : [],
    );
  let mark = 5381;
  for (const ch of `${c.function?.name}${c.function?.arguments}`)
    mark = ((mark << 5) + mark + ch.charCodeAt(0)) | 0;
  return { id: c.id, tool: c.function?.name, files, mark };
}

function request(body) {
  try {
    const b = JSON.parse(body.toString("utf8"));
    const text = (m) =>
      typeof m.content === "string"
        ? m.content
        : JSON.stringify(m.content ?? "");
    const calls = b.messages.flatMap((m) => m.tool_calls ?? []).map(callOf);
    return {
      model: b.model,
      parallel: b.parallel_tool_calls,
      thinkingBudget: b.thinking_budget_tokens,
      tools: b.tools?.length ?? 0,
      messages: b.messages.length,
      calls,
      // of test runs only how they ended
      tests: b.messages
        .filter((m) => m.role === "tool")
        .flatMap((m) => {
          const t = text(m);
          const run =
            /^.* → (PASSED|FAILED \([^)]*\)|TIMED OUT|NO TESTS FOUND|OUTCOME UNCLEAR|CANCELLED)/m.exec(
              t,
            );
          return run
            ? [
                {
                  id: m.tool_call_id,
                  outcome: run[1],
                  counts: /^Tests: .*$/m.exec(t)?.[0],
                },
              ]
            : [];
        }),
    };
  } catch {
    return {};
  }
}

/** Follows a streamed answer; a character or a line can be split between two pieces. */
function reader() {
  const decoder = new TextDecoder();
  let rest = "";
  let first;
  let firstCall;
  let usage;
  let timings;
  let finish;
  const calls = new Map();
  const line = (l) => {
    if (!l.startsWith("data:")) return;
    let c;
    try {
      c = JSON.parse(l.slice(5));
    } catch {
      return; // [DONE]
    }
    usage = c.usage ?? usage;
    timings = c.timings ?? timings;
    const choice = c.choices?.[0];
    finish = choice?.finish_reason ?? finish;
    const d = choice?.delta;
    if (d && (d.content || d.reasoning_content || d.tool_calls))
      first ??= Date.now();
    for (const t of d?.tool_calls ?? []) {
      firstCall ??= Date.now();
      const has = calls.get(t.index ?? 0) ?? {
        function: { name: "", arguments: "" },
      };
      has.id = t.id ?? has.id;
      has.function.name += t.function?.name ?? "";
      has.function.arguments += t.function?.arguments ?? "";
      calls.set(t.index ?? 0, has);
    }
  };
  return {
    add(d) {
      rest += decoder.decode(d, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop();
      lines.forEach(line);
    },
    done(at) {
      line(rest);
      return {
        firstToken: first && first - at,
        firstCall: firstCall && firstCall - at,
        finish,
        asked: [...calls.values()].map(callOf),
        prompt: usage?.prompt_tokens,
        cached: usage?.prompt_tokens_details?.cached_tokens ?? timings?.cache_n,
        written: usage?.completion_tokens,
        ...(timings
          ? { promptMs: timings.prompt_ms, writeMs: timings.predicted_ms }
          : {}),
      };
    },
  };
}
