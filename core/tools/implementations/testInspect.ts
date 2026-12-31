import type { ToolImpl } from ".";
import type { IDE } from "../..";
import { collect } from "../../git/gitInsight";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { getProjectIndex } from "../projectIndex/projectIndex";
import {
  compareRuns,
  explainFailure,
  flaky,
  follow,
  keptRuns,
  runList,
} from "../verification/runs";
import { cut } from "./database";

const changedFiles = (ide: IDE) =>
  collect(ide, {}).then(
    (c) => [...c.files.map((f) => f.file), ...c.untracked],
    () => [],
  );

export const testInspectImpl: ToolImpl = async (args, extras) => {
  const { ide } = extras;
  const what = String(args.what ?? "failure");
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const job = async (): Promise<string[]> => {
    switch (what) {
      case "runs":
        return runList();
      case "compare":
        return compareRuns(args.a && String(args.a), args.b && String(args.b));
      case "flaky":
        return flaky();
      case "error": {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text)
          throw new ContinueError(
            ContinueErrorReason.InvalidArguments,
            "`text` is missing: the error with its stack, as it was printed.",
          );
        const message =
          text
            .split("\n")
            .find(
              (l: string) =>
                /(Error|Exception|panic|error)\b.*:/.test(l) &&
                !/^\s*at\s/.test(l),
            ) ?? text.split("\n")[0];
        return [
          message.slice(0, 300),
          ...(await follow(ide, await getProjectIndex(ide), {
            message,
            stack: text,
            changed: await changedFiles(ide),
          })),
          "What is observed is from the text. The cause is not known by that: check it in the source.",
        ];
      }
      default: {
        const all = keptRuns();
        const run = args.a
          ? all.find((r) => r.id.toLowerCase() === String(args.a).toLowerCase())
          : ([...all].reverse().find((r) => r.result.status === "failed") ??
            all.at(-1));
        if (!run)
          return [
            'No test run is known in this window. Call run_tests first, or give an error that was printed: what="error", text=…',
          ];
        return [
          `Run ${run.id}${run !== all.at(-1) ? ", not the last one" : ""}`,
          ...(await explainFailure(
            ide,
            await getProjectIndex(ide),
            run.result,
            await changedFiles(ide),
            name,
          )),
        ];
      }
    }
  };
  return [
    {
      name: `Tests: ${what}`,
      description: "",
      content: cut((await job()).join("\n"), extras),
    },
  ];
};
