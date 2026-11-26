import { describe, expect, test } from "vite-plus/test";
import { isAllowedEndpoint } from "./endpoint.ts";

describe("isAllowedEndpoint", () => {
  test.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://jmt17.google.com/fcm/send/abc",
    "https://web.push.apple.com/QabC",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=x",
  ])("allows %s", (url) => {
    expect(isAllowedEndpoint(url)).toBe(true);
  });

  test.each([
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://evil.example/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "not a url",
  ])("rejects %s", (url) => {
    expect(isAllowedEndpoint(url)).toBe(false);
  });
});
