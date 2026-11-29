import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vite-plus/test";
import Unsupported from "./Unsupported.svelte";

describe("Unsupported", () => {
  afterEach(cleanup);

  it("必要な版と、使えないことを出す", () => {
    render(Unsupported);
    expect(screen.getByRole("heading").textContent).toBe("この iOS では使えません");
    expect(screen.getByRole("alert").textContent).toContain("18.5");
  });

  it("ホーム画面に追加していないときは、版ではなく追加の案内を出す", () => {
    render(Unsupported, { reason: "install" });
    expect(screen.getByRole("heading").textContent).toBe("ホーム画面に追加してから開いてください");
    expect(screen.getByRole("alert").textContent).toContain("ホーム画面に追加");
    expect(screen.getByRole("alert").textContent).not.toContain("18.5");
  });
});
