import { describe, expect, it } from "vite-plus/test";

import { APP_NAME } from "./index";

describe("APP_NAME", () => {
  it("is Rime", () => {
    expect(APP_NAME).toBe("Rime");
  });
});
