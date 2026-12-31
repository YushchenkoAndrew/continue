import type { ToolImpl } from ".";
import {
  configuration,
  dependency,
  environment,
  feature,
  routesText,
  untested,
} from "../project/investigate";
import { getProjectIndex } from "../projectIndex/projectIndex";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { cut } from "./database";

export const projectInspectImpl: ToolImpl = async (args, extras) => {
  const { ide } = extras;
  const what = String(args.what ?? "configuration");
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const index = await getProjectIndex(ide);
  const need = () => {
    if (!name)
      throw new ContinueError(
        ContinueErrorReason.InvalidArguments,
        `\`name\` is missing: ${what === "feature" ? "what the feature is called" : "the package"}.`,
      );
    return name;
  };
  const lines =
    what === "feature"
      ? await feature(ide, index, need())
      : what === "routes"
        ? await routesText(ide, index, name)
        : what === "environment"
          ? await environment(ide, index, name)
          : what === "dependency"
            ? await dependency(ide, index, need())
            : what === "untested"
              ? untested(index, name)
              : configuration(index);
  return [
    {
      name: `Project: ${what}${name ? ` ${name}` : ""}`,
      description: "",
      content: cut(lines.join("\n"), extras),
    },
  ];
};
