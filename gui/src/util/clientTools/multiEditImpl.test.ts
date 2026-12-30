import { ContinueErrorReason } from "core/util/errors";
import { beforeEach, describe, expect, it, Mock, vi } from "vitest";
import { applyForEditTool } from "../../redux/thunks/handleApplyStateUpdate";
import { ClientToolExtras } from "./callClientTool";
import { multiEditImpl } from "./multiEditImpl";

vi.mock("uuid", () => ({
  v4: vi.fn(() => "test-uuid"),
}));

/** The URI of the file, or nothing when there is none. */
const uriOf = vi.hoisted(() => vi.fn());
vi.mock("core/util/workspacePath", async (original) => ({
  ...(await original<object>()),
  findInWorkspace: async (path: string, ide: unknown) => ({
    path,
    outside: false,
    uri: await uriOf(path, ide),
  }),
}));

vi.mock("../../redux/thunks/handleApplyStateUpdate", () => ({
  applyForEditTool: vi.fn(),
}));

describe("multiEditImpl GUI specific", () => {
  let mockExtras: ClientToolExtras;
  let mockUriOf: Mock;
  let mockApplyForEditTool: Mock;

  beforeEach(() => {
    vi.clearAllMocks();

    mockUriOf = uriOf;
    mockApplyForEditTool = vi.mocked(applyForEditTool);

    mockExtras = {
      getState: vi.fn(() => ({
        config: { config: { allowAnonymousTelemetry: false } },
      })) as any,
      dispatch: vi.fn() as any,
      ideMessenger: {
        ide: {
          readFile: vi.fn(),
          getWorkspaceDirs: vi.fn().mockResolvedValue(["dir1"]),
        },
        request: vi.fn(),
      } as any,
    };
  });

  describe("filepath validation", () => {
    it("should throw if filepath is missing", async () => {
      await expect(
        multiEditImpl(
          { edits: [{ old_string: "old", new_string: "new" }] },
          "id",
          mockExtras,
        ),
      ).rejects.toThrowError(
        expect.objectContaining({
          reason: ContinueErrorReason.FindAndReplaceMissingFilepath,
        }),
      );
    });

    it("should throw if file does not exist in workspace", async () => {
      mockUriOf.mockResolvedValue(null);

      await expect(
        multiEditImpl(
          {
            filepath: "nonexistent.txt",
            edits: [{ old_string: "test", new_string: "new" }],
          },
          "id",
          mockExtras,
        ),
      ).rejects.toThrowError(
        expect.objectContaining({
          reason: ContinueErrorReason.FileNotFound,
        }),
      );
    });
  });

  describe("GUI integration", () => {
    beforeEach(() => {
      mockUriOf.mockResolvedValue("file:///dir/test/file.txt");
    });

    it("should read file from IDE and dispatch edit", async () => {
      mockExtras.ideMessenger.ide.readFile = vi
        .fn()
        .mockResolvedValue("Hello world");

      await multiEditImpl(
        {
          filepath: "file.txt",
          edits: [{ old_string: "Hello", new_string: "Hi" }],
        },
        "id",
        mockExtras,
      );

      expect(mockExtras.ideMessenger.ide.readFile).toHaveBeenCalledWith(
        "file:///dir/test/file.txt",
      );
      expect(mockApplyForEditTool).toHaveBeenCalledWith({
        streamId: "test-uuid",
        toolCallId: "id",
        text: "Hi world",
        base: expect.any(String),
        filepath: "file:///dir/test/file.txt",
        isSearchAndReplace: true,
      });
    });

    it("should wrap IDE readFile errors", async () => {
      mockExtras.ideMessenger.ide.readFile = vi
        .fn()
        .mockRejectedValue(new Error("Read failed"));

      await expect(
        multiEditImpl(
          {
            filepath: "file.txt",
            edits: [{ old_string: "test", new_string: "new" }],
          },
          "id",
          mockExtras,
        ),
      ).rejects.toThrow("Read failed");
    });
  });

  describe("return value", () => {
    it("should return structure for async completion", async () => {
      mockUriOf.mockResolvedValue("file:///dir/test/file.txt");
      mockExtras.ideMessenger.ide.readFile = vi.fn().mockResolvedValue("test");

      const result = await multiEditImpl(
        {
          filepath: "file.txt",
          edits: [{ old_string: "test", new_string: "new" }],
        },
        "id",
        mockExtras,
      );

      expect(result).toEqual({
        respondImmediately: false,
        output: undefined,
      });
    });
  });
});
