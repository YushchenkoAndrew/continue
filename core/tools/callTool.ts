import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { ContextItem, McpUiState, Tool, ToolCall, ToolExtras } from "..";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { ContinueError, ContinueErrorReason } from "../util/errors";
import { canParseUrl } from "../util/url";
import { BuiltInToolNames } from "./builtIn";
import { runReadScriptImpl } from "./script/readScript";
import { CustomToolManager, customToolPath } from "./custom/manager";

import { codebaseToolImpl } from "./implementations/codebaseTool";
import { createNewFileImpl } from "./implementations/createNewFile";
import { createRuleBlockImpl } from "./implementations/createRuleBlock";
import { fetchUrlContentImpl } from "./implementations/fetchUrlContent";
import { fileGlobSearchImpl } from "./implementations/globSearch";
import { grepSearchImpl } from "./implementations/grepSearch";
import { lsToolImpl } from "./implementations/lsTool";
import { readCurrentlyOpenFileImpl } from "./implementations/readCurrentlyOpenFile";
import { readFileImpl } from "./implementations/readFile";
import { dependencyGraphImpl } from "./implementations/dependencyGraph";
import { fileOutlineImpl, readSymbolImpl } from "./implementations/fileOutline";
import {
  findDefinitionImpl,
  findReferencesImpl,
  getCallHierarchyImpl,
  getHoverInfoImpl,
  getImplementationsImpl,
  getTypeDefinitionImpl,
} from "./implementations/languageIntel";
import { updatePlanImpl } from "./implementations/plan";
import { prepareContextImpl } from "./implementations/prepareContext";
import { projectMapImpl } from "./implementations/projectMap";
import {
  getProjectMemoryImpl,
  getTaskStateImpl,
  saveTaskStateImpl,
  updateProjectMemoryImpl,
} from "./implementations/projectMemory";
import {
  findTestsImpl,
  runChecksImpl,
  runTestsImpl,
} from "./implementations/verification";
import { fetchUrlImpl, webSearchImpl } from "./implementations/webResearch";

import { readFileRangeImpl } from "./implementations/readFileRange";
import {
  changeCapabilityImpl,
  draftCapabilityImpl,
  findCapabilitiesImpl,
  runWorkflowImpl,
} from "./implementations/capabilities";
import { readSkillImpl } from "./implementations/readSkill";
import { requestRuleImpl } from "./implementations/requestRule";
import { runTerminalCommandImpl } from "./implementations/runTerminalCommand";
import {
  gitBlameImpl,
  gitBranchesImpl,
  gitChangedFilesImpl,
  gitDiffImpl,
  gitFileHistoryImpl,
  gitLogImpl,
  gitSearchCommitsImpl,
  gitShowImpl,
  gitStatusImpl,
} from "./implementations/git";
import { viewDiffImpl } from "./implementations/viewDiff";
import { viewRepoMapImpl } from "./implementations/viewRepoMap";
import { viewSubdirectoryImpl } from "./implementations/viewSubdirectory";
import { coerceArgsToSchema, parseToolCallArgs } from "./parseArgs";
import { noteFacts } from "./callFacts";
import { checkArgs, ignoredNote } from "./toolArgs";

async function callHttpTool(
  url: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  const response = await extras.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      arguments: args,
    }),
    signal: signalOf(extras) as any,
  });

  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `Failed to call tool at ${url} (${response.status}):\n${text}`,
    );
  let output: unknown;
  try {
    output = JSON.parse(text)?.output;
  } catch {
    // said below
  }
  if (!Array.isArray(output))
    throw new Error(
      `The tool at ${url} answered, but not with { "output": [...] }.`,
    );
  return output;
}

/** Calls to a server that are not answered yet, to give them up when the user stops. */
const waiting = new Map<string, AbortController>();

/** The user stopped: the server is told where it can be, and its answer is not waited for. */
export function cancelRemoteCall(toolCallId: string): boolean {
  const call = waiting.get(toolCallId);
  call?.abort(new Error("cancelled by the user"));
  return !!call;
}

const signalOf = (extras: ToolExtras) =>
  extras.toolCallId ? waiting.get(extras.toolCallId)?.signal : undefined;

export function encodeMCPToolUri(mcpId: string, toolName: string): string {
  return `mcp://${encodeURIComponent(mcpId)}/${encodeURIComponent(toolName)}`;
}

export function decodeMCPToolUri(uri: string): [string, string] | null {
  const url = new URL(uri);
  if (url.protocol !== "mcp:") {
    return null;
  }
  return [
    decodeURIComponent(url.hostname),
    decodeURIComponent(url.pathname).slice(1), // to remove leading '/'
  ];
}

async function callRemote(uri: string, args: any, extras: ToolExtras) {
  const id = extras.toolCallId;
  if (!id) return callToolFromUri(uri, args, extras);
  const abort = new AbortController();
  waiting.set(id, abort);
  try {
    return await callToolFromUri(uri, args, extras);
  } catch (e) {
    if (abort.signal.aborted)
      throw new ContinueError(
        ContinueErrorReason.Cancelled,
        "Cancelled by the user. The server may have carried it out all the same.",
      );
    if (e instanceof McpError && e.code === ErrorCode.RequestTimeout) {
      noteFacts(id, { timedOut: true });
      throw new ContinueError(
        ContinueErrorReason.TimedOut,
        `The MCP server has not answered in time.${extras.tool.readonly ? "" : " It may have carried the call out all the same: look at what is there before you repeat it."}`,
      );
    }
    throw e;
  } finally {
    waiting.delete(id);
  }
}

/** What an MCP server sent, as text for the model. What cannot be shown is named, not left out. */
export function mcpItems(
  response: { content?: unknown; structuredContent?: unknown },
  extras: Pick<ToolExtras, "tool">,
): ContextItem[] {
  const item = (content: string, description = "Tool output"): ContextItem => ({
    name: extras.tool.displayTitle,
    description,
    content,
    icon: extras.tool.faviconUrl,
  });
  const notShown = (what: string) =>
    item(
      `[The tool also returned ${what}, which cannot be shown here.]`,
      "Not shown",
    );
  const items = (Array.isArray(response.content) ? response.content : []).map(
    (c: any) => {
      if (c?.type === "text") return item(String(c.text ?? ""));
      if (c?.type === "resource" && typeof c.resource?.text === "string")
        return item(c.resource.text);
      if (c?.type === "resource")
        return notShown(
          `a file that is not text${c.resource?.uri ? ` (${c.resource.uri})` : ""}`,
        );
      if (c?.type === "resource_link")
        return item(
          `${c.name ?? "Resource"}: ${c.uri}${c.description ? `\n${c.description}` : ""}`,
        );
      return notShown(`content of the type "${c?.type}"`);
    },
  );
  if (items.length === 0 && response.structuredContent !== undefined)
    items.push(item(JSON.stringify(response.structuredContent)));
  if (items.length === 0)
    items.push(item("The tool finished and returned nothing."));
  return items;
}

async function callToolFromUri(
  uri: string,
  args: any,
  extras: ToolExtras,
): Promise<{
  contextItems: ContextItem[];
  mcpUiState?: McpUiState;
}> {
  const parseable = canParseUrl(uri);
  if (!parseable) {
    throw new Error(`Invalid URI: ${uri}`);
  }
  const parsedUri = new URL(uri);

  switch (parsedUri?.protocol) {
    case "http:":
    case "https:":
      return {
        contextItems: await callHttpTool(uri, args, extras),
      };
    case "mcp:":
      const decoded = decodeMCPToolUri(uri);
      if (!decoded) {
        throw new Error(`Invalid MCP tool URI: ${uri}`);
      }
      const [mcpId, toolName] = decoded;
      const client = MCPManagerSingleton.getInstance().getConnection(mcpId);

      if (!client) {
        throw new Error("MCP connection not found");
      }
      const coercedArgs = coerceArgsToSchema(
        args,
        extras.tool?.function?.parameters,
      );
      const response = await client.client.callTool(
        {
          name: toolName,
          arguments: coercedArgs,
        },
        CallToolResultSchema,
        { timeout: client.options.timeout, signal: signalOf(extras) },
      );

      const contextItems = mcpItems(response as { content?: unknown }, extras);
      if (response.isError === true)
        throw new Error(
          contextItems.map((i) => i.content).join("\n") ||
            "The MCP server says the call failed, without a reason.",
        );

      let mcpUiState: McpUiState | undefined = undefined;
      const uiResourceUri =
        extras.tool?.mcpMeta?.ui?.resourceUri ||
        extras.tool?.mcpMeta?.["ui/resourceUri"];
      if (uiResourceUri) {
        try {
          const resource = await client.getResource(uiResourceUri);
          // only single content supported for UI for now
          if (resource.contents?.length) {
            for (const c of resource.contents) {
              if ("text" in c && typeof c.text === "string") {
                mcpUiState = {
                  content: c,
                };
              }
            }
          }

          if (!mcpUiState) {
            console.error(
              "Invalid MCP UI resource content",
              JSON.stringify(resource),
            );
          }
        } catch (e) {
          console.error("Error fetching MCP UI resource", e);
        }
      }

      return { contextItems, mcpUiState };
    case "custom:":
      return {
        contextItems: await CustomToolManager.getInstance().run(
          customToolPath(uri),
          args,
          extras,
          (tool, builtInArgs, builtInExtras) =>
            callBuiltInTool(tool.function.name, builtInArgs, builtInExtras),
        ),
      };
    default:
      throw new Error(`Unsupported protocol: ${parsedUri?.protocol}`);
  }
}

export async function callBuiltInTool(
  functionName: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  switch (functionName) {
    case BuiltInToolNames.ReadFile:
      return await readFileImpl(args, extras);
    case BuiltInToolNames.ReadFileRange:
      return await readFileRangeImpl(args, extras);
    case BuiltInToolNames.CreateNewFile:
      return await createNewFileImpl(args, extras);
    case BuiltInToolNames.GrepSearch:
      return await grepSearchImpl(args, extras);
    case BuiltInToolNames.FileGlobSearch:
      return await fileGlobSearchImpl(args, extras);
    case BuiltInToolNames.RunTerminalCommand:
      return await runTerminalCommandImpl(args, extras);
    case BuiltInToolNames.SearchWeb: // older sessions: same as web_search
      return await webSearchImpl(args, extras);
    case BuiltInToolNames.FetchUrlContent:
      return await fetchUrlContentImpl(args, extras);
    case BuiltInToolNames.ViewDiff:
      return await viewDiffImpl(args, extras);
    case BuiltInToolNames.LSTool:
      return await lsToolImpl(args, extras);
    case BuiltInToolNames.ReadCurrentlyOpenFile:
      return await readCurrentlyOpenFileImpl(args, extras);
    case BuiltInToolNames.CreateRuleBlock:
      return await createRuleBlockImpl(args, extras);
    case BuiltInToolNames.RequestRule:
      return await requestRuleImpl(args, extras);
    case BuiltInToolNames.CodebaseTool:
      return await codebaseToolImpl(args, extras);
    case BuiltInToolNames.ReadSkill:
      return await readSkillImpl(args, extras);
    case BuiltInToolNames.RunReadScript:
      return await runReadScriptImpl(args, extras, (tool, given, own) =>
        callBuiltInTool(tool.function.name, given, own),
      );
    case BuiltInToolNames.FindCapabilities:
      return await findCapabilitiesImpl(args, extras);
    case BuiltInToolNames.DraftCapability:
      return await draftCapabilityImpl(args, extras);
    case BuiltInToolNames.ChangeCapability:
      return await changeCapabilityImpl(args, extras);
    case BuiltInToolNames.RunWorkflow:
      return await runWorkflowImpl(args, extras);
    case BuiltInToolNames.ViewRepoMap:
      return await viewRepoMapImpl(args, extras);
    case BuiltInToolNames.ViewSubdirectory:
      return await viewSubdirectoryImpl(args, extras);
    case BuiltInToolNames.FileOutline:
      return await fileOutlineImpl(args, extras);
    case BuiltInToolNames.ReadSymbol:
      return await readSymbolImpl(args, extras);
    case BuiltInToolNames.FindDefinition:
      return await findDefinitionImpl(args, extras);
    case BuiltInToolNames.FindReferences:
      return await findReferencesImpl(args, extras);
    case BuiltInToolNames.GetTypeDefinition:
      return await getTypeDefinitionImpl(args, extras);
    case BuiltInToolNames.GetImplementations:
      return await getImplementationsImpl(args, extras);
    case BuiltInToolNames.GetHoverInfo:
      return await getHoverInfoImpl(args, extras);
    case BuiltInToolNames.GetCallHierarchy:
      return await getCallHierarchyImpl(args, extras);
    case BuiltInToolNames.ProjectMap:
      return await projectMapImpl(args, extras);
    case BuiltInToolNames.DependencyGraph:
      return await dependencyGraphImpl(args, extras);
    case BuiltInToolNames.PrepareContext:
      return await prepareContextImpl(args, extras);
    case BuiltInToolNames.WebSearch:
      return await webSearchImpl(args, extras);
    case BuiltInToolNames.FetchUrl:
      return await fetchUrlImpl(args, extras);
    case BuiltInToolNames.FindTests:
      return await findTestsImpl(args, extras);
    case BuiltInToolNames.RunTests:
      return await runTestsImpl(args, extras);
    case BuiltInToolNames.RunChecks:
      return await runChecksImpl(args, extras);
    case BuiltInToolNames.GetProjectMemory:
      return await getProjectMemoryImpl(args, extras);
    case BuiltInToolNames.UpdateProjectMemory:
      return await updateProjectMemoryImpl(args, extras);
    case BuiltInToolNames.SaveTaskState:
      return await saveTaskStateImpl(args, extras);
    case BuiltInToolNames.GetTaskState:
      return await getTaskStateImpl(args, extras);
    case BuiltInToolNames.UpdatePlan:
      return await updatePlanImpl(args, extras);
    case BuiltInToolNames.GitStatus:
      return await gitStatusImpl(args, extras);
    case BuiltInToolNames.GitBranches:
      return await gitBranchesImpl(args, extras);
    case BuiltInToolNames.GitLog:
      return await gitLogImpl(args, extras);
    case BuiltInToolNames.GitShow:
      return await gitShowImpl(args, extras);
    case BuiltInToolNames.GitDiff:
      return await gitDiffImpl(args, extras);
    case BuiltInToolNames.GitFileHistory:
      return await gitFileHistoryImpl(args, extras);
    case BuiltInToolNames.GitBlame:
      return await gitBlameImpl(args, extras);
    case BuiltInToolNames.GitChangedFiles:
      return await gitChangedFilesImpl(args, extras);
    case BuiltInToolNames.GitSearchCommits:
      return await gitSearchCommitsImpl(args, extras);
    default:
      throw new Error(`Tool "${functionName}" not found`);
  }
}

// Handles calls for core/non-client tools
// Returns an error context item if the tool call fails
// Note: Edit tool is handled on client
export async function callTool(
  tool: Tool,
  toolCall: ToolCall,
  extras: ToolExtras,
): Promise<{
  contextItems: ContextItem[];
  errorMessage: string | undefined;
  errorReason?: ContinueErrorReason;
  mcpUiState?: McpUiState;
}> {
  try {
    const { args, ignored } = checkArgs(tool, parseToolCallArgs(toolCall));
    const { contextItems, mcpUiState } = tool.uri
      ? await callRemote(tool.uri, args, extras)
      : {
          contextItems: await callBuiltInTool(tool.function.name, args, extras),
        };
    if (ignored.length > 0)
      contextItems.push({
        name: "Note",
        description: "Ignored arguments",
        content: ignoredNote(tool.function.name, ignored),
      });
    if (tool.faviconUrl) {
      contextItems.forEach((item) => {
        item.icon = tool.faviconUrl;
      });
    }

    return {
      contextItems,
      errorMessage: undefined,
      mcpUiState,
    };
  } catch (e) {
    let errorMessage = `${e}`;
    let errorReason: ContinueErrorReason | undefined;

    if (e instanceof ContinueError) {
      errorMessage = e.message;
      errorReason = e.reason;
    } else if (e instanceof Error) {
      errorMessage = e.message;
    }

    return {
      contextItems: [],
      errorMessage,
      errorReason,
    };
  }
}
