/**
 * The part of JSON Schema that tool parameters may use. It is what llama.cpp and the other local
 * servers turn into a grammar reliably; anything else is reported instead of silently ignored.
 */

type Schema = Record<string, any>;

const TYPES = [
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
];
const KEYWORDS = new Set([
  "type",
  "description",
  "title",
  "default",
  "examples",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
]);
const MAX_DEPTH = 6;

/** What is wrong with a parameter schema, each with the place it is at. */
export function schemaProblems(schema: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(schema)) return ["parameters must be a JSON Schema object"];
  if (schema.type !== "object")
    problems.push('parameters.type must be "object"');
  visit(schema, "parameters", 0);
  return problems;

  function visit(s: unknown, at: string, depth: number) {
    if (!isObject(s)) {
      problems.push(`${at} must be an object`);
      return;
    }
    if (depth > MAX_DEPTH) {
      problems.push(`${at} is nested too deeply (${MAX_DEPTH} levels at most)`);
      return;
    }
    for (const key of Object.keys(s))
      if (!KEYWORDS.has(key))
        problems.push(`${at}.${key} is not supported in tool parameters`);
    if (s.type === undefined && s.enum === undefined && s.const === undefined)
      problems.push(`${at} needs a type`);
    else if (s.type !== undefined && !TYPES.includes(s.type))
      problems.push(
        `${at}.type is ${JSON.stringify(s.type)}; use one of ${TYPES.join(", ")}`,
      );
    if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.length))
      problems.push(`${at}.enum must be a list with at least one value`);
    if (s.pattern !== undefined) {
      try {
        new RegExp(s.pattern);
      } catch {
        problems.push(`${at}.pattern is not a valid regular expression`);
      }
    }
    if (s.properties !== undefined) {
      if (!isObject(s.properties))
        problems.push(`${at}.properties must be an object`);
      else
        for (const [name, p] of Object.entries(s.properties))
          visit(p, `${at}.properties.${name}`, depth + 1);
    }
    if (s.required !== undefined) {
      if (!Array.isArray(s.required))
        problems.push(`${at}.required must be a list of property names`);
      else
        for (const name of s.required)
          if (!isObject(s.properties) || !(name in s.properties))
            problems.push(
              `${at}.required names "${name}", which is not in properties`,
            );
    }
    if (s.type === "array" && s.items === undefined)
      problems.push(`${at}.items is missing: say what the list contains`);
    if (s.items !== undefined) visit(s.items, `${at}.items`, depth + 1);
    if (isObject(s.additionalProperties))
      visit(s.additionalProperties, `${at}.additionalProperties`, depth + 1);
  }
}

const isObject = (v: unknown): v is Schema =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const typeOf = (v: unknown) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v;

/**
 * Checks the arguments of a call and fills in defaults. Models write `"5"` for 5 and `"true"` for
 * true; that is corrected where the schema leaves no doubt, everything else is a problem.
 */
export function checkArguments(
  schema: Schema,
  args: unknown,
): { args: Record<string, unknown>; problems: string[] } {
  const problems: string[] = [];
  const value = check(schema, args ?? {}, "");
  return { args: isObject(value) ? value : {}, problems };

  function check(s: Schema, given: unknown, at: string): unknown {
    const where = at || "arguments";
    const v = convert(s.type, given);
    const bad = (text: string) => {
      problems.push(`${where} ${text}`);
      return v;
    };
    const type = typeOf(v);
    if (s.type) {
      const ok =
        s.type === "integer" ? Number.isInteger(v) : type === (s.type as any);
      if (!ok) return bad(`must be of type ${s.type}, not ${type}`);
    }
    const same = (x: unknown) => JSON.stringify(x) === JSON.stringify(v);
    if (s.enum && !s.enum.some(same))
      return bad(
        `must be one of ${s.enum.map((x: unknown) => JSON.stringify(x)).join(", ")}`,
      );
    if (s.const !== undefined && !same(s.const))
      return bad(`must be ${JSON.stringify(s.const)}`);
    if (typeof v === "string") {
      if (s.minLength !== undefined && v.length < s.minLength)
        bad(`must have at least ${s.minLength} characters`);
      if (s.maxLength !== undefined && v.length > s.maxLength)
        bad(`must have at most ${s.maxLength} characters`);
      if (s.pattern && !new RegExp(s.pattern).test(v))
        bad(`must match ${s.pattern}`);
    }
    if (typeof v === "number") {
      if (s.minimum !== undefined && v < s.minimum)
        bad(`must be at least ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum)
        bad(`must be at most ${s.maximum}`);
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems)
        bad(`must have at least ${s.minItems} entries`);
      if (s.maxItems !== undefined && v.length > s.maxItems)
        bad(`must have at most ${s.maxItems} entries`);
      return s.items ? v.map((x, i) => check(s.items, x, `${where}[${i}]`)) : v;
    }
    if (isObject(v)) {
      const out: Record<string, unknown> = {};
      const path = (name: string) => (at ? `${at}.${name}` : name);
      for (const [name, x] of Object.entries(v)) {
        const p = s.properties?.[name];
        // a model that has nothing to say about an optional argument often sends null
        if (x === null && p?.type !== "null" && !s.required?.includes(name))
          continue;
        if (p) out[name] = check(p, x, path(name));
        else if (isObject(s.additionalProperties))
          out[name] = check(s.additionalProperties, x, path(name));
        else if (s.additionalProperties === true) out[name] = x;
        else
          problems.push(
            `${path(name)} is not a parameter; known are ${Object.keys(s.properties ?? {}).join(", ") || "none"}`,
          );
      }
      for (const [name, p] of Object.entries<Schema>(s.properties ?? {}))
        if (out[name] === undefined && p?.default !== undefined)
          out[name] = p.default;
      for (const name of s.required ?? [])
        if (out[name] === undefined && !(name in v))
          problems.push(`${path(name)} is required`);
      return out;
    }
    return v;
  }
}

function convert(type: string | undefined, v: unknown): unknown {
  if (typeof v !== "string") {
    return type === "string" && (typeof v === "number" || isObject(v))
      ? typeof v === "number"
        ? String(v)
        : JSON.stringify(v)
      : v;
  }
  const t = v.trim();
  if ((type === "number" || type === "integer") && /^-?\d+(\.\d+)?$/.test(t))
    return Number(t);
  if (type === "boolean" && /^(true|false)$/i.test(t))
    return t.toLowerCase() === "true";
  if ((type === "array" || type === "object") && /^[[{]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return v;
    }
  }
  return v;
}
