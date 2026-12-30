/**
 * Runs inside the sandbox, before the script. Plain JavaScript as text: it is compiled by QuickJS,
 * not by the extension's build. Checks here are for good error messages only; what a script may do is
 * decided on the other side (host.ts).
 */
export const PRELUDE = String.raw`
(function () {
  const KNOWN = ["name", "description", "parameters", "permissions", "timeoutMs",
    "apiVersion", "version", "metadata", "execute"];

  const show = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return String(v);
    try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
  };

  // JSON.stringify drops functions, turns NaN into null and says little about cycles
  function check(v, at, open) {
    const bad = (what) => { throw new TypeError("the result cannot be sent to the model: " + (at || "it") + " is " + what); };
    switch (typeof v) {
      case "number": if (!Number.isFinite(v)) bad(String(v)); return;
      case "bigint": bad("a BigInt; convert it with Number() or String()"); return;
      case "function": case "symbol": bad("a " + typeof v); return;
      case "object": break;
      default: return;
    }
    if (v === null || typeof v.toJSON === "function") return;
    if (v instanceof Map || v instanceof Set) bad("a " + v.constructor.name + "; convert it to an array or object");
    if (v instanceof Promise) bad("a promise; add await");
    if (open.includes(v)) bad("part of a circular structure");
    open.push(v);
    for (const k of Object.keys(v))
      check(v[k], Array.isArray(v) ? at + "[" + k + "]" : (at ? at + "." : "") + k, open);
    open.pop();
  }

  function encode(v, max) {
    if (v === undefined || v === null) return { kind: "none", text: "", total: 0 };
    let kind = "text", text = v;
    if (typeof v !== "string") { check(v, "", []); kind = "json"; text = JSON.stringify(v); }
    return { kind, text: text.slice(0, max), total: text.length };
  }

  function makeContext(info, host) {
    const call = (method) => (...args) => host(method, JSON.stringify(args)).then((r) => r === undefined ? undefined : JSON.parse(r));
    const log = (...parts) => host("log", JSON.stringify([parts.map(show).join(" ")])) && undefined;
    return Object.freeze({
      ...info,
      env: Object.freeze({ ...info.env }),
      log,
      readFile: call("readFile"),
      fileExists: call("fileExists"),
      listFiles: call("listFiles"),
      writeFile: call("writeFile"),
      fetch: call("fetch"),
      run: call("run"),
      callTool: call("callTool"),
      sleep: call("sleep"),
    });
  }

  return {
    describe(def) {
      if (def === null || typeof def !== "object")
        throw new TypeError("the script must have a default export: export default { name, description, parameters, execute }");
      const data = {};
      for (const k of KNOWN) if (k !== "execute" && def[k] !== undefined) data[k] = def[k];
      check(data, "", []);
      return JSON.stringify({
        ...data,
        hasExecute: typeof def.execute === "function",
        unknownKeys: Object.keys(def).filter((k) => !KNOWN.includes(k) && typeof def[k] !== "function"),
      });
    },
    console(host) {
      const log = (...parts) => { host("log", JSON.stringify([parts.map(show).join(" ")])); };
      globalThis.console = Object.freeze({ log, info: log, warn: log, error: log, debug: log });
    },
    async run(def, args, info, host, max) {
      const result = await def.execute(JSON.parse(args), makeContext(JSON.parse(info), host));
      return JSON.stringify(encode(result, max));
    },
  };
})()
`;
