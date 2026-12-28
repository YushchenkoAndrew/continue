/** A pure transformation: no permissions, the same answer every time. */
const words = (text) =>
  text
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z\d]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
const upper = (w) => w[0].toUpperCase() + w.slice(1);

const STYLES = {
  camel: (w) => w.map((x, i) => (i ? upper(x) : x)).join(""),
  pascal: (w) => w.map(upper).join(""),
  snake: (w) => w.join("_"),
  kebab: (w) => w.join("-"),
  constant: (w) => w.join("_").toUpperCase(),
};

export default {
  name: "convert_case",
  description:
    "Convert identifiers to camel, pascal, snake, kebab or constant case",
  parameters: {
    type: "object",
    properties: {
      names: { type: "array", items: { type: "string" }, minItems: 1 },
      style: { type: "string", enum: Object.keys(STYLES) },
    },
    required: ["names", "style"],
  },

  execute({ names, style }) {
    return Object.fromEntries(names.map((n) => [n, STYLES[style](words(n))]));
  },
};
