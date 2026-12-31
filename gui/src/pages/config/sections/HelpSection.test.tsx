import { fireEvent, screen, waitFor } from "@testing-library/react";
import { perf } from "core/util/perfTrace";
import { toolHealth } from "core/util/toolHealth";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../util/test/render";
import { HelpSection } from "./HelpSection";

it("the performance report opens as a file, and has nothing of what the work was about", async () => {
  toolHealth.asked("s", "c1", "read_file", true);
  toolHealth.ran("s", "c1");
  toolHealth.ended("s", "c1", "done");
  perf.begin("s");
  perf.stage("s", "ttft", 1200);
  perf.end("s");
  const { ideMessenger } = await renderWithProviders(<HelpSection />);
  const request = vi.spyOn(ideMessenger, "request");
  request.mockImplementation(
    async (type: any) =>
      ({
        status: "success",
        done: true,
        content:
          type === "diagnostics/core"
            ? {
                minutes: 5,
                memory: { resident: 400, heap: 120, outside: 9 },
                jobs: {},
                caches: { "project index": { hits: 9, misses: 1 } },
                stops: [],
              }
            : undefined,
      }) as any,
  );
  fireEvent.click(screen.getByText("Performance report"));
  await waitFor(() =>
    expect(request.mock.calls.map(([t]) => t)).toEqual([
      "diagnostics/core",
      "showVirtualFile",
    ]),
  );
  const file: any = request.mock.calls[1][1];
  expect(file.name).toBe("continue-performance.md");
  expect(file.content).toMatch(/\| read_file \| 1 \|/);
  expect(file.content).toContain("| project index | 9 | 1 | 90% |");
  expect(file.content).toContain("1.20 s");
});
