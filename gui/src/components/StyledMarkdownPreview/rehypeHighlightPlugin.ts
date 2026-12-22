// Feel free to add more!
// See gui/node_modules/highlight.js/lib/languages for the full available list
import clojure from "highlight.js/lib/languages/clojure";
import delphi from "highlight.js/lib/languages/delphi";
import elixir from "highlight.js/lib/languages/elixir";
import julia from "highlight.js/lib/languages/julia";
import lisp from "highlight.js/lib/languages/lisp";
import matlab from "highlight.js/lib/languages/matlab";
import ocaml from "highlight.js/lib/languages/ocaml";
import powershell from "highlight.js/lib/languages/powershell";
import protobuf from "highlight.js/lib/languages/protobuf";
import verilog from "highlight.js/lib/languages/verilog";
import { common } from "lowlight";
import rehypeHighlight, { Options } from "rehype-highlight";

const highlightOptions = {
  languages: {
    ...common,
    clojure,
    delphi,
    elixir,
    julia,
    protobuf,
    verilog,
    powershell,
    ocaml,
    matlab,
    lisp,
  },
} as Options;

export function rehypeHighlightPlugin() {
  return [rehypeHighlight, highlightOptions];
}

/**
 * The same highlighter, switchable per run. A processor is built once per component and reads
 * `enabled()` each time it runs, which lets a block that is still streaming skip highlighting
 * (the cost of highlighting a growing code block on every update is the single biggest part of
 * the render cost) and get it when the block is complete.
 */
export function rehypeHighlightWhen(enabled: () => boolean) {
  return function attacher(this: any) {
    const transform = (rehypeHighlight as any).call(this, highlightOptions);
    return (tree: any, file: any) =>
      enabled() ? transform(tree, file) : undefined;
  };
}
