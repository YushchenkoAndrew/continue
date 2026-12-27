import { ILLM } from "core";
import { ConfigHandler } from "core/config/ConfigHandler";
import {
  ModelActivity,
  formatModelStatus,
  onModelActivity,
} from "core/llm/modelActivity";
import { onServerTimings } from "core/llm/serverTimings";
import { routerModelStatus } from "core/llm/unloadModel";
import * as vscode from "vscode";

const SHOW_INFO = "continue.showModelInfo";

/**
 * A status bar item for the chat model. It follows the requests Continue makes anyway; the only
 * thing it asks a local llama.cpp router is the model's state, once when the selected model
 * changes and again when the item is clicked.
 */
export function registerModelStatus(
  configHandler: ConfigHandler,
): vscode.Disposable {
  const item = vscode.window.createStatusBarItem(
    "continue.modelStatus",
    vscode.StatusBarAlignment.Right,
    -1,
  );
  item.name = "Continue model";
  item.command = SHOW_INFO;

  let models: ILLM[] = [];
  let selected: ILLM | undefined;
  let last: ModelActivity | undefined;
  let routerState: string | undefined;
  const speed = new Map<string, number>();

  const current = (): { model: string; apiBase?: string } | undefined =>
    last ?? selected;
  const configured = () => {
    const now = current();
    if (!now) return undefined;
    const same = (m: ILLM | undefined) =>
      !!m && m.model === now.model && m.apiBase === now.apiBase;
    return same(selected) ? selected : (models.find(same) ?? undefined);
  };
  const name = () => configured()?.title ?? current()?.model ?? "";

  const render = () => {
    const now = current();
    if (!now) {
      item.hide();
      return;
    }
    const { text, detail } = formatModelStatus({
      name: name(),
      phase: last?.phase,
      tokensPerSecond: speed.get(now.model),
    });
    item.text = text;
    item.tooltip = [
      detail,
      !last && routerState ? `Server: ${routerState}` : undefined,
      "Click for model information",
    ]
      .filter(Boolean)
      .join("\n");
    item.backgroundColor =
      last?.phase === "error"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : undefined;
    item.show();
  };

  const select = async (chat: ILLM | undefined) => {
    const changed =
      chat?.model !== selected?.model || chat?.apiBase !== selected?.apiBase;
    selected = chat;
    if (changed) {
      last = undefined;
      routerState = undefined;
    }
    render();
    if (changed && chat) {
      const state = await routerModelStatus(chat);
      if (selected === chat) {
        routerState = state;
        render();
      }
    }
  };

  const showInfo = async () => {
    const now = current();
    if (!now) return;
    const llm = configured();
    const state = await routerModelStatus(now);
    const rate = speed.get(now.model);
    const rows: [string, string | undefined][] = [
      ["Model", now.model],
      ["Provider", llm?.providerName],
      ["Server", now.apiBase],
      ["State on the router", state],
      ["Context length", llm?.contextLength?.toLocaleString("en-US")],
      ["Last request", last?.phase],
      ["Speed", rate !== undefined ? `${rate.toFixed(1)} tok/s` : undefined],
      ["Error", last?.error?.slice(0, 500)],
    ];
    const picks = rows
      .filter((r): r is [string, string] => !!r[1])
      .map(([label, description]) => ({ label, description }));
    const picked = await vscode.window.showQuickPick(picks, {
      title: name(),
      placeHolder: "Select a line to copy it",
    });
    if (picked) {
      await vscode.env.clipboard.writeText(picked.description);
    }
  };

  const offActivity = onModelActivity((activity) => {
    last = activity;
    render();
  });
  const offTimings = onServerTimings((t) => {
    if (t.source !== "chat" || t.tokensPerSecond === undefined) return;
    speed.set(t.model, t.tokensPerSecond);
    render();
  });
  // ConfigHandler keeps its listeners for the life of the extension
  configHandler.onConfigUpdate(({ config }) => {
    if (!config) return;
    models = config.modelsByRole.chat;
    void select(config.selectedModelByRole.chat ?? undefined);
  });
  void configHandler.loadConfig().then(({ config }) => {
    if (!config || selected) return;
    models = config.modelsByRole.chat;
    void select(config.selectedModelByRole.chat ?? undefined);
  });

  return vscode.Disposable.from(
    item,
    vscode.commands.registerCommand(SHOW_INFO, showInfo),
    new vscode.Disposable(() => {
      offActivity();
      offTimings();
    }),
  );
}
