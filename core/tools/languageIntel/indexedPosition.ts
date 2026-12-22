import type { IDE } from "../..";
import { symbolIndex } from "../symbols/SymbolIndexService";
import {
  PositionArgs,
  ResolvedPosition,
  resolvePositionWith,
} from "./position";

/** Position for a symbol name / line / column, using the reconciled symbol index (core only). */
export function resolvePosition(
  ide: IDE,
  uri: string,
  content: string,
  args: PositionArgs,
): Promise<ResolvedPosition> {
  return resolvePositionWith(
    async (text) => (await symbolIndex.load(ide, uri, text)).index,
    content,
    args,
  );
}
