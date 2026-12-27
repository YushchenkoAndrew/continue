import { expect, test, vi } from "vitest";
import { ToolExtras } from "../..";
import { readFileRangeImpl } from "./readFileRange";

vi.mock("../../util/pathResolver", () => ({
  resolveInputPath: vi.fn(async (_: unknown, path: string) => ({
    uri: `file:///repo/${path}`,
    displayPath: path,
    isAbsolute: false,
    isWithinWorkspace: true,
  })),
}));

const FILE = Array.from({ length: 6 }, (_, i) => `line${i + 1}`).join("\n");

function extras() {
  return {
    ide: { readFile: vi.fn().mockResolvedValue(FILE) },
    config: { selectedModelByRole: { chat: { contextLength: 8192 } } },
  } as unknown as ToolExtras;
}

const read = async (startLine: number, endLine: number) =>
  (
    await readFileRangeImpl(
      { filepath: "src/test.py", startLine, endLine },
      extras(),
    )
  )[0];

test("returns the requested lines, numbered", async () => {
  const item = await read(2, 4);
  expect(item.name).toBe("test.py");
  expect(item.description).toBe("src/test.py (lines 2-4)");
  expect(item.content).toContain("2| line2\n3| line3\n4| line4\n");
  expect(item.content).not.toContain("line5");
  expect(item.uri).toEqual({ type: "file", value: "file:///repo/src/test.py" });
});

test("stops at the end of the file, and says so beyond it", async () => {
  const partial = await read(5, 100);
  expect(partial.content).toContain("5| line5\n6| line6");

  const beyond = await read(100, 105);
  expect(beyond.content).toBe(
    "[src/test.py has 6 lines; nothing in that range]",
  );
});

test.each([
  [0, 5],
  [-1, 5],
  [1, 0],
  [1, -1],
  [10, 5],
])("rejects the range %i-%i", async (startLine, endLine) => {
  await expect(read(startLine, endLine)).rejects.toThrow("Invalid range");
});
