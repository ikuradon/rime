import { expect, test } from "vite-plus/test";
import { Deadline } from "./deadline.ts";
import { checkSasOrigin } from "./sas-start.ts";

test.each([
  "https://[2001:db8::1]",
  "https://example.com:0",
  "http://localhost",
  "https://example.com.",
  "https://example.12test",
])("rejects the unsupported pairing origin %s", (origin) => {
  expect(() => {
    checkSasOrigin(origin);
  }).toThrow("invalid_request");
});

test.each(["https://rime.example", "https://rime.example:8443", "https://192.0.2.1"])(
  "allows the shared SAS and HTTP origin %s",
  (origin) => {
    expect(() => {
      checkSasOrigin(origin);
    }).not.toThrow();
  },
);

test("the comparison deadline latches across monotonic elapsed time and never extends", () => {
  let wall = 100;
  let mono = 0;
  const deadline = new Deadline(600_000, { wall: () => wall, mono: () => mono });
  deadline.shorten(300_000);
  deadline.shorten(600_000);
  wall = 50;
  mono = 299_999;
  expect(deadline.remainingMs()).toBe(1);
  mono += 1;
  expect(deadline.expired()).toBe(true);
  wall = 0;
  mono = 0;
  expect(deadline.remainingMs()).toBe(0);
});
