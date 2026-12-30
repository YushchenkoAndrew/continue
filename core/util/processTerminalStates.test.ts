import { ChildProcess, spawn } from "child_process";
import {
  clearAllBackgroundProcesses,
  getAllBackgroundedProcessIds,
  getAllRunningProcessIds,
  getRunningProcess,
  isProcessBackgrounded,
  isProcessRunning,
  killAllRunningTerminalProcesses,
  killMultipleTerminalProcesses,
  killTerminalProcess,
  markProcessAsBackgrounded,
  markProcessAsRunning,
  removeBackgroundedProcess,
  removeRunningProcess,
  updateProcessOutput,
} from "./processTerminalStates";

// Mock ChildProcess
const createMockProcess = (
  pid: number = 123,
  killed: boolean = false,
): jest.Mocked<ChildProcess> => {
  const mockProcess = {
    pid,
    killed,
    kill: jest.fn(),
  } as unknown as jest.Mocked<ChildProcess>;

  // Make kill() update the killed property
  mockProcess.kill.mockImplementation(() => {
    (mockProcess as any).killed = true;
    return true;
  });

  return mockProcess;
};

/** What is ended here is real: a made-up id would belong to some other process. */
const realProcess = (command: string) =>
  spawn("sh", ["-c", command], { detached: true });
const endOf = (child: ChildProcess) =>
  new Promise((r) => child.once("exit", (_code, signal) => r(signal)));
const groupIsThere = (child: ChildProcess) => {
  try {
    return process.kill(-child.pid!, 0);
  } catch {
    return false;
  }
};

describe("processTerminalStates", () => {
  beforeEach(() => {
    // Clear all running processes
    const runningIds = getAllRunningProcessIds();
    runningIds.forEach((id) => removeRunningProcess(id));

    // Clear all backgrounded processes
    const backgroundedIds = getAllBackgroundedProcessIds();
    backgroundedIds.forEach((id) => removeBackgroundedProcess(id));

    // Clear all timers
    jest.clearAllTimers();
  });

  test("should mark a process as backgrounded", () => {
    const toolCallId = "test-123";
    markProcessAsBackgrounded(toolCallId);
    expect(isProcessBackgrounded(toolCallId)).toBe(true);
  });

  test("should correctly identify non-backgrounded processes", () => {
    const toolCallId = "test-123";
    const anotherToolCallId = "test-456";

    markProcessAsBackgrounded(toolCallId);

    expect(isProcessBackgrounded(toolCallId)).toBe(true);
    expect(isProcessBackgrounded(anotherToolCallId)).toBe(false);
  });

  test("should remove a process from backgrounded state", () => {
    const toolCallId = "test-123";

    markProcessAsBackgrounded(toolCallId);
    expect(isProcessBackgrounded(toolCallId)).toBe(true);

    removeBackgroundedProcess(toolCallId);
    expect(isProcessBackgrounded(toolCallId)).toBe(false);
  });

  test("should handle removing non-existent processes", () => {
    const toolCallId = "test-123";

    // Should not throw an error
    removeBackgroundedProcess(toolCallId);
    expect(isProcessBackgrounded(toolCallId)).toBe(false);
  });

  test("should handle multiple processes", () => {
    const toolCallId1 = "test-123";
    const toolCallId2 = "test-456";
    const toolCallId3 = "test-789";

    markProcessAsBackgrounded(toolCallId1);
    markProcessAsBackgrounded(toolCallId2);

    expect(isProcessBackgrounded(toolCallId1)).toBe(true);
    expect(isProcessBackgrounded(toolCallId2)).toBe(true);
    expect(isProcessBackgrounded(toolCallId3)).toBe(false);

    removeBackgroundedProcess(toolCallId1);

    expect(isProcessBackgrounded(toolCallId1)).toBe(false);
    expect(isProcessBackgrounded(toolCallId2)).toBe(true);
  });

  describe("foreground process functions", () => {
    test("should mark a process as running", () => {
      const toolCallId = "test-123";
      const mockProcess = createMockProcess();
      const mockCallback = jest.fn();
      const initialOutput = "initial output";

      markProcessAsRunning(
        toolCallId,
        mockProcess,
        mockCallback,
        initialOutput,
      );

      expect(isProcessRunning(toolCallId)).toBe(true);
      expect(getRunningProcess(toolCallId)).toBe(mockProcess);
    });

    test("should handle process without callback or initial output", () => {
      const toolCallId = "test-123";
      const mockProcess = createMockProcess();

      markProcessAsRunning(toolCallId, mockProcess);

      expect(isProcessRunning(toolCallId)).toBe(true);
      expect(getRunningProcess(toolCallId)).toBe(mockProcess);
    });

    test("should correctly identify non-running processes", () => {
      const toolCallId = "test-123";
      const anotherToolCallId = "test-456";
      const mockProcess = createMockProcess();

      markProcessAsRunning(toolCallId, mockProcess);

      expect(isProcessRunning(toolCallId)).toBe(true);
      expect(isProcessRunning(anotherToolCallId)).toBe(false);
    });

    test("should update process output", () => {
      const toolCallId = "test-123";
      const mockProcess = createMockProcess();
      const initialOutput = "initial";
      const updatedOutput = "updated output";

      markProcessAsRunning(toolCallId, mockProcess, undefined, initialOutput);
      updateProcessOutput(toolCallId, updatedOutput);

      // We can't directly test the output value, but we can ensure the function doesn't throw
      expect(() =>
        updateProcessOutput(toolCallId, updatedOutput),
      ).not.toThrow();
    });

    test("should handle updating output for non-existent process", () => {
      const toolCallId = "non-existent";

      expect(() =>
        updateProcessOutput(toolCallId, "some output"),
      ).not.toThrow();
    });

    test("should remove a process from running state", () => {
      const toolCallId = "test-123";
      const mockProcess = createMockProcess();

      markProcessAsRunning(toolCallId, mockProcess);
      expect(isProcessRunning(toolCallId)).toBe(true);

      removeRunningProcess(toolCallId);
      expect(isProcessRunning(toolCallId)).toBe(false);
      expect(getRunningProcess(toolCallId)).toBeUndefined();
    });

    test("should handle removing non-existent running processes", () => {
      const toolCallId = "test-123";

      expect(() => removeRunningProcess(toolCallId)).not.toThrow();
      expect(isProcessRunning(toolCallId)).toBe(false);
    });

    test("should return undefined for non-existent running process", () => {
      const toolCallId = "non-existent";

      expect(getRunningProcess(toolCallId)).toBeUndefined();
    });
  });

  describe("terminal command cancellation", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    test("should cancel a running terminal command, with what it has started", async () => {
      jest.useRealTimers();
      const child = realProcess("sleep 60 & sleep 60");
      const ended = endOf(child);
      markProcessAsRunning("test-123", child);
      expect(isProcessRunning("test-123")).toBe(true);

      await killTerminalProcess("test-123");

      expect(isProcessRunning("test-123")).toBe(false);
      expect(await ended).toBe("SIGTERM");
      for (let i = 0; i < 40 && groupIsThere(child); i++)
        await new Promise((r) => setTimeout(r, 50));
      expect(groupIsThere(child)).toBe(false);
    });

    test("should handle cancelling non-existent process", async () => {
      const toolCallId = "non-existent";

      await expect(killTerminalProcess(toolCallId)).resolves.not.toThrow();
    });

    test("should send SIGKILL after 5 seconds to what does not end", async () => {
      jest.useRealTimers();
      const child = realProcess(
        "trap '' TERM; echo up; while :; do sleep 1; done",
      );
      const ended = endOf(child);
      await new Promise((r) => child.stdout!.once("data", r));
      markProcessAsRunning("test-123", child);

      const began = Date.now();
      await killTerminalProcess("test-123");

      expect(await ended).toBe("SIGKILL");
      expect(Date.now() - began).toBeGreaterThan(4500);
    }, 15_000);
  });

  describe("utility functions", () => {
    test("should get all running process IDs", () => {
      const toolCallId1 = "test-123";
      const toolCallId2 = "test-456";
      const mockProcess1 = createMockProcess(123);
      const mockProcess2 = createMockProcess(456);

      markProcessAsRunning(toolCallId1, mockProcess1);
      markProcessAsRunning(toolCallId2, mockProcess2);

      const runningIds = getAllRunningProcessIds();
      expect(runningIds).toContain(toolCallId1);
      expect(runningIds).toContain(toolCallId2);
      expect(runningIds).toHaveLength(2);
    });

    test("should get all backgrounded process IDs", () => {
      const toolCallId1 = "test-123";
      const toolCallId2 = "test-456";

      markProcessAsBackgrounded(toolCallId1);
      markProcessAsBackgrounded(toolCallId2);

      const backgroundedIds = getAllBackgroundedProcessIds();
      expect(backgroundedIds).toContain(toolCallId1);
      expect(backgroundedIds).toContain(toolCallId2);
      expect(backgroundedIds).toHaveLength(2);
    });

    test("should return empty arrays when no processes", () => {
      expect(getAllRunningProcessIds()).toEqual([]);
      expect(getAllBackgroundedProcessIds()).toEqual([]);
    });

    test("should cancel multiple terminal commands", async () => {
      const toolCallId1 = "test-123";
      const toolCallId2 = "test-456";
      const process1 = realProcess("sleep 60");
      const process2 = realProcess("sleep 60");

      const ended = Promise.all([process1, process2].map(endOf));
      markProcessAsRunning(toolCallId1, process1);
      markProcessAsRunning(toolCallId2, process2);

      await killMultipleTerminalProcesses([toolCallId1, toolCallId2]);

      expect(await ended).toEqual(["SIGTERM", "SIGTERM"]);
      expect(isProcessRunning(toolCallId1)).toBe(false);
      expect(isProcessRunning(toolCallId2)).toBe(false);
    });

    test("should cancel all running terminal commands", async () => {
      const toolCallId1 = "test-123";
      const toolCallId2 = "test-456";
      const process1 = realProcess("sleep 60");
      const process2 = realProcess("sleep 60");

      const ended = Promise.all([process1, process2].map(endOf));
      markProcessAsRunning(toolCallId1, process1);
      markProcessAsRunning(toolCallId2, process2);

      const cancelledIds = await killAllRunningTerminalProcesses();

      expect(cancelledIds).toContain(toolCallId1);
      expect(cancelledIds).toContain(toolCallId2);
      expect(cancelledIds).toHaveLength(2);
      expect(await ended).toEqual(["SIGTERM", "SIGTERM"]);
      expect(isProcessRunning(toolCallId1)).toBe(false);
      expect(isProcessRunning(toolCallId2)).toBe(false);
    });

    test("should return empty array when no running commands to cancel", async () => {
      const cancelledIds = await killAllRunningTerminalProcesses();
      expect(cancelledIds).toEqual([]);
    });

    test("should clear all background processes", () => {
      const toolCallId1 = "test-123";
      const toolCallId2 = "test-456";

      markProcessAsBackgrounded(toolCallId1);
      markProcessAsBackgrounded(toolCallId2);

      expect(getAllBackgroundedProcessIds()).toHaveLength(2);

      clearAllBackgroundProcesses();

      expect(getAllBackgroundedProcessIds()).toEqual([]);
      expect(isProcessBackgrounded(toolCallId1)).toBe(false);
      expect(isProcessBackgrounded(toolCallId2)).toBe(false);
    });
  });
});
