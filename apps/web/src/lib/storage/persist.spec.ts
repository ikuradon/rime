import { describe, expect, it } from "vite-plus/test";

import { requestPersistentStorage } from "./persist.ts";

describe("requestPersistentStorage", () => {
  it("returns the browser's answer", async () => {
    expect(await requestPersistentStorage({ persist: () => Promise.resolve(true) })).toBe(true);
    expect(await requestPersistentStorage({ persist: () => Promise.resolve(false) })).toBe(false);
  });

  it("does not ask again when storage is already persistent", async () => {
    let asked = false;
    const granted = await requestPersistentStorage({
      persisted: () => Promise.resolve(true),
      persist: () => {
        asked = true;
        return Promise.resolve(false);
      },
    });
    expect(granted).toBe(true);
    expect(asked).toBe(false);
  });

  it("is false where the API is missing or fails", async () => {
    expect(await requestPersistentStorage()).toBe(false);
    expect(await requestPersistentStorage({})).toBe(false);
    expect(
      await requestPersistentStorage({ persist: () => Promise.reject(new Error("denied")) }),
    ).toBe(false);
  });
});
