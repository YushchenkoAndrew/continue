import { Tool } from "../..";
import { PURPOSE } from "../approval/plan";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const webSearchTool: Tool = {
  type: "function",
  displayTitle: "Web Search",
  wouldLikeTo: "search DuckDuckGo for: {{{ query }}}",
  isCurrently: "searching DuckDuckGo for: {{{ query }}}",
  hasAlready: "searched DuckDuckGo for: {{{ query }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.WebSearch,
    description:
      "Search the web only when the project and your knowledge are not enough (unknown API/error, current versions). Short keyword queries, never code or secrets. Use domains for official docs and library for the installed version.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Short keywords or an error message",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Restrict to these sites, e.g. docs.nestjs.com",
        },
        library: {
          type: "string",
          description: "Dependency name: adds its installed version",
        },
        recency: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Only pages from this time",
        },
        limit: { type: "number", description: "Results (default 5)" },
        purpose: PURPOSE,
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "GlobeAltIcon",
};

export const fetchUrlTool: Tool = {
  type: "function",
  displayTitle: "Fetch URL",
  wouldLikeTo: "fetch {{{ url }}}",
  isCurrently: "fetching {{{ url }}}",
  hasAlready: "fetched {{{ url }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.FetchUrl,
    description:
      "Read one public page as text (http/https only, no local or private addresses). For a long page: find for the places with a term, section for one part, show=outline, code or links. Use only URLs from a search result, a page or the user.",
    parameters: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string" },
        find: { type: "string", description: "Term or option to look for" },
        section: { type: "string", description: "Heading of the part" },
        show: { type: "string", enum: ["text", "outline", "code", "links"] },
        offset: {
          type: "number",
          description: "Character offset to continue from",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "GlobeAltIcon",
};

export const researchTool: Tool = {
  type: "function",
  displayTitle: "Research",
  wouldLikeTo: "research on the web: {{{ question }}}",
  isCurrently: "researching on the web: {{{ question }}}",
  hasAlready: "researched on the web: {{{ question }}}",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.Research,
    description:
      "Answer a question that needs several web sources: searches, prefers the makers' own pages, reads a few and returns the passages with source ids and dates. One call, at most a minute. For a single fact use web_search or fetch_url. With kind and library it asks the registries directly: versions (newest, how far behind the installed one is), advisories (known security problems of the installed version), issues (of the repository).",
    parameters: {
      type: "object",
      required: ["question"],
      properties: {
        question: { type: "string" },
        kind: {
          type: "string",
          enum: ["web", "versions", "advisories", "issues"],
        },
        queries: {
          type: "array",
          items: { type: "string" },
          description:
            "1-4 short searches, one for each part of the question; never code or secrets. Not needed with kind",
        },
        claims: {
          type: "array",
          items: { type: "string" },
          description: "Statements to look for in the pages",
        },
        library: {
          type: "string",
          description: "Dependency name: adds its installed version",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Restrict to these sites",
        },
        recency: {
          type: "string",
          enum: ["day", "week", "month", "year"],
        },
        pages: { type: "number", description: "Pages to read (default 3)" },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "GlobeAltIcon",
};
