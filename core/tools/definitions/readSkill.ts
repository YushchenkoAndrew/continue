import type { GetTool } from "../..";
import { CapabilityManager } from "../../capabilities/manager";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/** The names stand at the beginning of every request: enough to choose from, and no more. */
const MAX_LISTED = 25;
const MAX_ABOUT = 110;

export const readSkillTool: GetTool = async (params) => {
  // a folder that cannot be read costs the skills, not all the other tools as well
  const skills = await CapabilityManager.getInstance()
    .skills(params.ide)
    .catch((e) => {
      console.error("Skills could not be read:", e);
      return [];
    });
  const listed = skills.slice(0, MAX_LISTED).map((s) => {
    const about = s.description.replace(/\s+/g, " ");
    return `- ${s.name}: ${about.length > MAX_ABOUT ? `${about.slice(0, MAX_ABOUT)}…` : about}`;
  });
  return {
    type: "function",
    displayTitle: "Read Skill",
    wouldLikeTo: "read skill {{{ skillName }}}",
    isCurrently: "reading skill {{{ skillName }}}",
    hasAlready: "read skill {{{ skillName }}}",
    readonly: true,
    isInstant: true,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name: BuiltInToolNames.ReadSkill,
      description: [
        "Read a skill: instructions for a kind of task. Read one when it fits the task, once.",
        listed.length > 0 ? `Skills:\n${listed.join("\n")}` : "No skills yet.",
        ...(skills.length > MAX_LISTED
          ? [
              `${skills.length - MAX_LISTED} more; search them with find_capabilities.`,
            ]
          : []),
      ].join("\n"),
      parameters: {
        type: "object",
        required: ["skillName"],
        properties: {
          skillName: { type: "string" },
          file: {
            type: "string",
            description: "One of the files it names, e.g. references/x.md",
          },
          refresh: {
            type: "boolean",
            description:
              "Take a version that is newer than the one of this task",
          },
        },
      },
    },
  };
};
