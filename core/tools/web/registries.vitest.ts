import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { projectIde } from "../../database/testIde";
import { writeFiles } from "../../database/project/testProjects";
import { walkDirCache } from "../../indexing/walkDir";
import { researchImpl } from "../implementations/webResearch";
import { forgetIndexes } from "../projectIndex/projectIndex";

/** The registries are written here: no request leaves the machine. */
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reg-")));
let ide: any;
beforeAll(() => {
  writeFiles(dir, {
    "package.json": '{"dependencies":{"lodash":"^4.17.0","typeorm":"0.3.17"}}',
    "package-lock.json": JSON.stringify({
      packages: {
        "node_modules/lodash": { version: "4.17.15" },
        "node_modules/typeorm": { version: "0.3.17" },
      },
    }),
    "node_modules/typeorm/package.json":
      '{"repository":{"url":"git+https://github.com/typeorm/typeorm.git"}}',
    "tools/requirements.txt": "requests==2.0.0\n",
    "index.js": "",
  });
  forgetIndexes();
  walkDirCache.invalidate();
  ide = projectIde(dir).ide;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const asked: { url: string; body?: any }[] = [];
const ask = async (args: any, answers: Record<string, unknown>) => {
  asked.length = 0;
  const fetch = async (url: string, init: any) => {
    asked.push({
      url: String(url),
      ...(init.body && { body: JSON.parse(init.body) }),
    });
    const hit = Object.entries(answers).find(([k]) => String(url).includes(k));
    if (!hit) return new Response("no", { status: 404 });
    return typeof hit[1] === "number"
      ? new Response("x", { status: hit[1] })
      : new Response(JSON.stringify(hit[1]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
  };
  return (
    await researchImpl({ question: "q", ...args }, {
      ide,
      fetch,
      toolCallId: "r",
      config: { selectedModelByRole: { chat: { contextLength: 65536 } } },
    } as any)
  )[0];
};

describe("what the registries say", () => {
  it("how far behind a version is", async () => {
    const r = await ask(
      { kind: "versions", library: "lodash" },
      {
        "registry.npmjs.org/lodash": {
          "dist-tags": { latest: "5.1.0" },
          modified: "2026-10-01T00:00:00Z",
          versions: {
            "3.10.1": {},
            "4.17.15": { deprecated: "has holes" },
            "4.17.21": {},
            "5.0.0-rc.1": {},
            "5.1.0": {},
            "4.17.9": {},
          },
        },
      },
    );
    expect(r.content).toContain(
      "Installed lodash: 4.17.15 (exact, from package-lock.json)",
    );
    expect(r.content).toMatch(/Latest: 5\.1\.0/);
    expect(r.content).toMatch(
      /Installed: 4\.17\.15, 2 stable versions behind; the newest that should fit without changes is 4\.17\.21/,
    );
    expect(r.content).toContain("deprecated: has holes");
    expect(r.content).toContain(
      "Newest of each major version: 3.10.1, 4.17.21, 5.1.0",
    );
    expect(r.content).toContain("migration guide from 4 to 5");
    expect((r.view as any).sources[0].url).toBe(
      "https://www.npmjs.com/package/lodash",
    );
  });
  it("the advisories of the installed version", async () => {
    const vuln = {
      id: "GHSA-1",
      aliases: ["CVE-2020-8203"],
      summary: "Prototype pollution",
      published: "2020-07-15T00:00:00Z",
      database_specific: { severity: "HIGH" },
      affected: [
        {
          package: { name: "lodash" },
          ranges: [{ events: [{ introduced: "0" }, { fixed: "4.17.19" }] }],
        },
      ],
    };
    const r = await ask(
      { kind: "advisories", library: "lodash" },
      {
        "api.osv.dev": {
          vulns: [vuln, { ...vuln, id: "GHSA-2", withdrawn: "2021" }],
        },
      },
    );
    expect(asked[0].body).toEqual({
      package: { name: "lodash", ecosystem: "npm" },
      version: "4.17.15",
    });
    expect(r.content).toMatch(
      /1 advisories for lodash 4\.17\.15:\n- GHSA-1 \(CVE-2020-8203\), high, published 2020-07-15: Prototype pollution; fixed in 4\.17\.19/,
    );
    expect(r.content).toContain("https://osv.dev/vulnerability/GHSA-1");
    // the manifest that names it says what it is
    const p = await ask(
      { kind: "advisories", library: "requests" },
      { "api.osv.dev": {} },
    );
    expect(asked[0].body.package.ecosystem).toBe("PyPI");
    expect(p.content).toMatch(
      /knows no advisory for requests.*not known yet is not in it/,
    );
  });
  it("issues of its repository", async () => {
    const r = await ask(
      {
        kind: "issues",
        library: "typeorm",
        question: "Why does save() lose the relation?",
      },
      {
        "api.github.com": {
          total_count: 12,
          items: [
            {
              number: 7,
              state: "open",
              title: "save loses relation",
              created_at: "2026-01-02T00:00:00Z",
              comments: 3,
              html_url: "https://github.com/typeorm/typeorm/issues/7",
            },
          ],
        },
      },
    );
    expect(decodeURIComponent(asked[0].url)).toContain(
      "repo:typeorm/typeorm Why does save lose the",
    );
    expect(r.content).toMatch(
      /12 issues .*\n- #7 \[open\] save loses relation \(2026-01-02, 3 comments\)/,
    );
  });
  it("says that nothing was found out, and never makes it up", async () => {
    await expect(ask({ kind: "versions" }, {})).rejects.toThrow(
      /needs library/,
    );
    await expect(
      ask({ kind: "versions", library: "lodash" }, {}),
    ).rejects.toThrow(/registry\.npmjs\.org does not know it/);
    await expect(
      ask({ kind: "issues", library: "typeorm" }, { "api.github.com": 403 }),
    ).rejects.toThrow(/no more requests at the moment/);
    await expect(
      ask({ kind: "issues", library: "lodash" }, {}),
    ).rejects.toThrow(/repository of the package is not known/);
  });
});
