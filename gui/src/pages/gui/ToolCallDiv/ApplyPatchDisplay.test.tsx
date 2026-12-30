import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApplyPatchDisplay } from "./ApplyPatchDisplay";

let status = "done";
vi.mock("../../../redux/hooks", () => ({
  useAppSelector: () => ({ toolCallId: "a", status }),
}));

it.each(["done", "errored", "generated"])(
  "the status icon has a size: %s",
  (is) => {
    status = is;
    const { container } = render(
      <ApplyPatchDisplay toolCallId="a" summary={["a.ts (lines 5-9)"]} />,
    );
    const icon = container.querySelector("svg")!;
    // an SVG without one grows to the width of the chat
    expect(icon.getAttribute("class")).toContain("max-w-4");
    expect(icon.parentElement!.className).toContain("w-3");
    expect(screen.getByText(/affecting 1 file\./)).toBeTruthy();
  },
);
