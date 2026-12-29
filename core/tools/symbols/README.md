# Symbol index

One extraction layer behind `file_outline`, `read_symbol`, the position-based language tools
(`find_definition`, `find_references`, `get_type_definition`, `get_implementations`,
`call_hierarchy`) and `prepare_context`.

```
tool ──► SymbolIndexService.load(ide, uri, text)      snapshot = text, identified by hash
              ├─► lspProvider        IDE document symbols (tree)   ┐ both run on the same snapshot,
              └─► treeSitterProvider syntax tree → symbols (tree)  ┘ each cached by (uri, hash)
              └─► reconcile.ts       ONE index: authority + supplements, origin kept per node
         ──► resolve.ts   qualified names, overload sets, ambiguity   (file-local)
         ──► recover.ts   a name the index lacks: what the text itself says, and where the block ends
         ──► report.ts    lookup status and why (only facts that exist)
```

## Reconciliation

- **Authority** (hierarchy and ranges where the providers disagree): the syntax tree when the
  language has dedicated rules and the file parsed cleanly with nothing unmodelled; otherwise the
  language server.
- **Matching**: top-down by name, only inside matched parents; overlapping ranges, or a unique name
  on both sides. Same-named siblings pair by proximity.
- **Supplements**: a declaration only one provider reports is kept (`source` = that provider) in its
  proper place. Matched ones get `source: "both"`. Nothing is dropped.
- **Range conflicts**: the wider range wins when one contains the other (never cut a declaration
  short), else the authority's; each conflict is noted.
- **Status** is `partial` when the file has syntax errors, the authority is partial, or the other
  provider found structural declarations the authority lacks. A declaration only the non-authority
  missed is a note, not a gap.

## Callbacks

`suite("title", () => { … })`, `router.get("/x", handler)`, `RSpec.describe "x" do … end`: a function
passed to a call at statement level is a declaration, in every bundled grammar that has the shape
(`callbacks.ts`; no framework is named anywhere). It is known by what is called and by the text
arguments, so `read_symbol` accepts `title`, `suite`, `suite("title")` and the server's own
`suite("title") callback`. A callback that contains further callbacks is a scope: what it declares is
indexed below it. Locals of any other function stay out.

## Lookup status

| Status         | Meaning                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------- |
| `FOUND`        | in the index, or introduced by a line of the source                                                 |
| `NOT_FOUND`    | extraction was complete, or the name is imported, or it is not written anywhere in the file         |
| `INCONCLUSIVE` | extraction was incomplete and the text shows the name only in use; the source around it is included |
| `ERROR`        | extraction failed and the text does not settle it; the source around it is included                 |

Coverage (`COMPLETE`, `PARTIAL`, `ERROR`, `UNSUPPORTED`) is separate: incomplete coverage alone never
gives `NOT_FOUND`. When the index has no answer, `read_symbol` searches the text and calls `read_file`
on the block it finds (at most 160 lines) inside the same tool call. `NOT_FOUND` is returned as an
answer, not as a tool error.

## Snapshot and cache

- The snapshot is the exact text a tool read. The editor reports the document version and a hash of
  its text with the symbols; they are used only if the hash equals the hash of the text read, and the
  version did not change while the provider ran.
- Cache key = file URI + text hash, so cached data can never describe other text, and a slow
  computation for old text cannot replace the entry for new text.
- Syntax-tree results never expire; language-server results are reused for 2 minutes (failures for
  15 seconds), because they also depend on the server. Parse trees are freed immediately.
- Tool calls carry no cancellation signal in this codebase, so work is bounded instead: the editor
  gives the symbol provider 5 s (core waits at most 8 s), files over 3,000,000 characters are not
  parsed, and outlines are paginated.
- Positions: tree-sitter (web) reports UTF-16 code-unit indices and columns, the same unit as VS Code
  and JS strings, so no conversion is applied (checked on emoji/CJK/CRLF text). Bare CR line breaks
  (which an editor treats as line ends but tree-sitter does not) make the result `partial`.

## Language support (tree-sitter provider)

Functions passed to a call count as declarations in TypeScript, JavaScript, Python, Go, PHP, Ruby, C#
and Lua. Java and Rust have no calls outside function bodies, so there is nothing to declare there.

| Languages                                              | Coverage                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript, TSX, JavaScript                            | classes, abstract classes, interfaces, type aliases, enums (+members), functions, overload signatures, arrow/function-expression variables, objects with methods, namespaces / `declare module`, class members (methods, accessors, constructors, fields, arrow-function fields, parameter properties), member and class decorators, imports and re-exports |
| Python                                                 | classes, functions, methods, decorators, `@property`, module/class assignments, declarations under `if`/`try`, imports                                                                                                                                                                                                                                      |
| Go                                                     | types (struct/interface/alias) with fields and interface methods, funcs, methods attached to their receiver type, const/var, imports                                                                                                                                                                                                                        |
| Rust                                                   | structs, enums (+variants), traits, `impl` blocks (methods qualified as `Type.method`), fns, mods, const/static, type aliases, macros, attributes, `use`                                                                                                                                                                                                    |
| Java                                                   | classes, interfaces, enums, records, annotations types, methods, constructors, fields, imports                                                                                                                                                                                                                                                              |
| other bundled grammars (C, C++, C#, PHP, Ruby, Lua, …) | generic table of type/function declarations; always reported as **partial**                                                                                                                                                                                                                                                                                 |

Files without a bundled grammar and without a language-server answer report `unsupported`
(distinct from an empty file). Files over 3,000,000 characters are not indexed.
