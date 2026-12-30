import { createRuleMarkdown } from "@continuedev/config-yaml";
import { ToolImpl } from ".";
import { writeAsAi } from "./aiWrite";
import { RuleWithSource } from "../..";
import { createRuleFilePath } from "../../config/markdown/utils";
import {
  getBooleanArg,
  getOptionalStringArg,
  getStringArg,
} from "../parseArgs";

export type CreateRuleBlockArgs = Pick<
  Required<RuleWithSource>,
  "rule" | "name"
> &
  Pick<RuleWithSource, "globs" | "regex" | "description" | "alwaysApply">;

export const createRuleBlockImpl: ToolImpl = async (args, extras) => {
  const name = getStringArg(args, "name");
  const rule = getStringArg(args, "rule");

  const description = getOptionalStringArg(args, "description");
  const regex = getOptionalStringArg(args, "regex");
  const globs = getOptionalStringArg(args, "globs");
  const alwaysApply = getBooleanArg(args, "alwaysApply", false);

  const fileContent = createRuleMarkdown(name, rule, {
    alwaysApply,
    description,
    globs,
    regex,
  });

  const [localContinueDir] = await extras.ide.getWorkspaceDirs();
  const ruleFilePath = createRuleFilePath(localContinueDir, name);

  const existing = (await extras.ide.fileExists(ruleFilePath))
    ? await extras.ide.readFile(ruleFilePath)
    : undefined;
  await writeAsAi(extras, ruleFilePath, fileContent, {
    description: `Create rule "${name}"`,
    base: existing,
  });
  await extras.ide.openFile(ruleFilePath);

  return [
    {
      name: "New Rule Block",
      description: description || "",
      uri: {
        type: "file",
        value: ruleFilePath,
      },
      content:
        existing === undefined
          ? "Rule created successfully"
          : "A rule of this name existed; it was replaced.",
    },
  ];
};
