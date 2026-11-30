// @vitest-environment jsdom
/* oxlint-disable vitest/no-conditional-in-test -- Use identical assertions for startup and subsequent events. */
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { confirmUrl } from "./confirm-contract.ts";
import { confirmationFragment, confirmationFromFragment } from "./confirm-fragment.ts";
import { listenForNotificationLanding } from "./notification-landing.ts";

const origin = location.origin;
const account = "a".repeat(64);
const job = "b".repeat(64);
const confirm = confirmUrl(account, job, 2000);
const hash = `#approve&account=${account}&job=${job}&deadline=2000`;
const start = () => {
  history.replaceState({}, "", "/");
};

afterEach(() => {
  start();
  vi.unstubAllGlobals();
});

it("encodes only validated confirmation IDs and the deadline after the fragment delimiter", () => {
  const url = confirmationFragment(confirm + "&secret=private&name=App#anything", origin);
  expect(url?.href).toBe(origin + "/" + hash);
  expect(confirmationFragment("//evil.example" + confirm, origin)).toBeNull();
  expect(confirmationFragment(confirm.replace(job, job + "%E2%80%8B"), origin)).toBeNull();
  expect(
    confirmationFromFragment(new URL(origin + "/?" + hash.replace("#", "secret=yes#")), origin),
  ).toBeNull();
  expect(confirmationFromFragment(new URL("https://evil.example/" + hash), origin)).toBeNull();
});

it.each(["load", "hashchange", "pageshow"])(
  "consumes the approval fragment once on %s",
  (source) => {
    start();
    const navigate = vi.fn<(target: URL) => void>(() => {
      expect(location.hash).toBe("");
      expect(history.state).toEqual({ kit: 1 });
    });
    if (source === "load") history.replaceState({ kit: 1 }, "", "/" + hash);
    const stop = listenForNotificationLanding(window, navigate);
    try {
      if (source !== "load") {
        history.replaceState({ kit: 1 }, "", "/" + hash);
        window.dispatchEvent(new Event(source));
      }
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("hashchange"));
      expect(navigate).toHaveBeenCalledExactlyOnceWith(new URL(confirm, origin));
    } finally {
      stop();
    }
  },
);

it.each([
  ["/", hash.replace(job, job + "%E2%80%8B")],
  ["/settings", hash],
  ["/", hash.replace("deadline=2000", "deadline=NaN")],
  ["/", hash + "%EF%BB%BF"],
])("clears a rejected notification fragment on %s without navigating", (path, anchor) => {
  history.replaceState({}, "", path + anchor);
  const navigate = vi.fn<(target: URL) => void>();
  const stop = listenForNotificationLanding(window, navigate);
  stop();
  expect(location.hash).toBe("");
  expect(navigate).not.toHaveBeenCalled();
});

it.each(["load", "hashchange"] as const)("reports the V6a landing source on %s", (source) => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  const id = crypto.randomUUID();
  if (source === "load") history.replaceState({}, "", "/#probe=" + id);
  const navigate = vi.fn<(target: URL) => void>();
  const report = vi.fn<(id: string, source: "load" | "hashchange") => void>();
  const stop = listenForNotificationLanding(window, navigate, report);
  try {
    if (source === "hashchange") {
      history.replaceState({}, "", "/#probe=" + id);
      window.dispatchEvent(new Event("hashchange"));
    }
    expect(report).toHaveBeenCalledExactlyOnceWith(id, source);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(new URL("/diagnostics?tap=1", origin));
    expect(location.hash).toBe("");
  } finally {
    stop();
  }
});

it("distinguishes a restored approval anchor from hashchange without copying its values", () => {
  const navigate = vi.fn<(target: URL) => void>();
  const local = vi.fn<WorkerDiagnostics["local"]>();
  const stop = listenForNotificationLanding(window, navigate, undefined, { local });
  try {
    history.replaceState({}, "", "/" + hash + "&secret=private");
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("hashchange"));
    expect(local).toHaveBeenCalledExactlyOnceWith("approval-anchor-accepted", {
      source: "pageshow",
      route: "home",
      job,
    });
    expect(location.hash).toBe("");
    expect(navigate).toHaveBeenCalledExactlyOnceWith(new URL(confirm, origin));
  } finally {
    stop();
  }
});
