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
         ──► report.ts    why a symbol was not found (only facts that exist)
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
