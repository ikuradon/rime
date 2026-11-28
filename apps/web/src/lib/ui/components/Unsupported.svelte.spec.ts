import { render, screen } from "@testing-library/svelte";
import { describe, expect, it } from "vite-plus/test";
import Unsupported from "./Unsupported.svelte";

describe("Unsupported", () => {
  it("必要な版と、使えないことを出す", () => {
    render(Unsupported);
    expect(screen.getByRole("heading").textContent).toBe("この iOS では使えません");
    expect(screen.getByRole("alert").textContent).toContain("17.4");
  });
});
