import { describe, expect, it } from "vitest";

import { throwIfFileIsSecurityConcern } from "../indexing/ignore";
import { resolveInputPath } from "./pathResolver";

const ide: any = {
  getWorkspaceDirs: async () => ["file:///w"],
  fileExists: async (u: string) => u === "file:///w/src/a.ts",
};

describe("resolveInputPath", () => {
  it("accepts ./ in front of a relative path like any other tool path", async () => {
    for (const p of ["src/a.ts", "./src/a.ts", " .//./src/a.ts"]) {
      const r = await resolveInputPath(ide, p);
      expect(r, p).toMatchObject({
        uri: "file:///w/src/a.ts",
        displayPath: "src/a.ts",
      });
      expect(() => throwIfFileIsSecurityConcern(r!.displayPath)).not.toThrow();
    }
  });
});
