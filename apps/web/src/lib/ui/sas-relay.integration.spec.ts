import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import type { Runtime } from "./runtime.ts";
import { browser, stubStorage } from "./flow-support.ts";
import { joinSas, type SasUi } from "./sas-flow.ts";
import { sleep } from "./time.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(2);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function comparison() {
  const code = Promise.withResolvers<string>();
  const phases: SasView["phase"][] = [];
  const ui: SasUi = {
    onControls() {},
    onView(view) {
      phases.push(view.phase);
      if (view.phase === "waiting") code.resolve(view.sid);
    },
    sleep: (_ms, signal) => sleep(100, signal),
  };
  return { ui, code: code.promise, phases };
}

async function publishAndClose(rt: Runtime): Promise<string> {
  const control = new AbortController();
  const attempt = comparison();
  const joining = joinSas(rt, attempt.ui, undefined, control.signal);
  try {
    return await Promise.race([
      attempt.code,
      joining.then(() => {
        throw new Error("receiver ended before publication");
      }),
    ]);
  } finally {
    control.abort();
    await expect(joining).rejects.toBeInstanceOf(Error);
  }
}

test.skipIf(!available)(
  "two recent D2 mailboxes block a third attempt before any request or publishing view",
  async () => {
    let requests = 0;
    const rejectedPut = Promise.withResolvers<number>();
    const transport: typeof fetch = async (input, options) => {
      requests += 1;
      const response = await server.forward(input, options);
      if (
        options?.method === "PUT" &&
        requestUrl(input).includes("/v1/pairings/") &&
        response.status === 429
      )
        rejectedPut.resolve(response.status);
      return response;
    };
    const rt = await browser(server, transport);
    const control = new AbortController();
    try {
      await publishAndClose(rt);
      await publishAndClose(rt);
      const before = requests;
      const third = comparison();
      const joining = joinSas(rt, third.ui, undefined, control.signal);
      try {
        const reason = await Promise.race([
          joining.catch((error: unknown) => error),
          rejectedPut.promise,
        ]);
        expect(reason).toMatchObject({ reason: "mailboxes" });
        expect(requests).toBe(before);
        expect(third.phases).toEqual([]);
      } finally {
        control.abort();
        await joining.catch(() => {});
      }
    } finally {
      rt.db.close();
    }
  },
  15_000,
);
