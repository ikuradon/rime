// oxlint-disable import/max-dependencies, eslint/max-lines, vitest/no-conditional-in-test -- The scenarios share one real relay and intercept specific HTTP messages.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { devices } from "../account/index.ts";
import { isRecord } from "../api/error.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { currentDevicePublicKey } from "../storage/index.ts";
import { rawGet } from "../storage/test-support.ts";
import type { Runtime } from "./runtime.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { shownSid } from "./sas-integration/integration-support.ts";
import { joinSas, offerSas, type SasControls, type SasUi } from "./sas-flow.ts";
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
  const ready = Promise.withResolvers<void>();
  const phases: SasView["phase"][] = [];
  let controls: SasControls | undefined;
  const ui: SasUi = {
    onControls(value) {
      controls = value;
    },
    onView(view) {
      phases.push(view.phase);
      if (view.code !== undefined) code.resolve(shownSid(view.code));
      if (view.phase === "comparing") ready.resolve();
    },
    sleep: (_ms, signal) => sleep(100, signal),
  };
  return {
    ui,
    code: code.promise,
    ready: ready.promise,
    phases,
    confirm: () => required(controls, "comparison controls").confirm(),
  };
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
  "two failures before PUT leave the third attempt able to publish on the real relay",
  async () => {
    const relay = await launchDeviceServer(0);
    let failClock = true;
    let puts = 0;
    const rt = await browser(relay, (input, options) => {
      const url = requestUrl(input);
      if (failClock && url.endsWith("/v1/server"))
        return Promise.reject(new Error("clock request lost before publication"));
      if (options?.method === "PUT" && url.includes("/v1/pairings/")) puts += 1;
      return relay.forward(input, options);
    });
    try {
      await expect(joinSas(rt, comparison().ui)).rejects.toMatchObject({ code: "network" });
      await expect(joinSas(rt, comparison().ui)).rejects.toMatchObject({ code: "network" });
      expect(puts).toBe(0);
      const budget = `sas:${rt.origin}:starts`;
      expect(await rawGet(rt.db, "meta", budget)).toHaveLength(2);

      failClock = false;
      await expect(publishAndClose(rt)).resolves.toMatch(/^[a-f0-9]{32}$/u);
      expect(puts).toBe(1);
      expect(await rawGet(rt.db, "meta", budget)).toHaveLength(3);
    } finally {
      rt.db.close();
      await relay.close();
    }
  },
  15_000,
);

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
        expect(await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`)).toHaveLength(2);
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

test.skipIf(!available)(
  "a PUT whose response is lost still counts toward the mailbox limit",
  async () => {
    const relay = await launchDeviceServer(0);
    const accepted = Promise.withResolvers<number>();
    const deliver = Promise.withResolvers<void>();
    const control = new AbortController();
    let dropReply = false;
    let recordedBeforeSend = false;
    let puts = 0;
    const rt = await browser(relay, async (input, options) => {
      const sid = /\/v1\/pairings\/([a-f0-9]{32})$/u.exec(requestUrl(input))?.[1];
      if (options?.method !== "PUT" || sid === undefined) return relay.forward(input, options);
      puts += 1;
      if (!dropReply) return relay.forward(input, options);
      const row = await rawGet(rt.db, "meta", `sas:${rt.origin}:sid:${sid}`);
      recordedBeforeSend = isRecord(row) && typeof row["publishingAt"] === "number";
      const response = await relay.forward(input, options);
      accepted.resolve(response.status);
      await deliver.promise;
      return response;
    });
    try {
      await publishAndClose(rt);
      dropReply = true;
      const joining = joinSas(rt, comparison().ui, undefined, control.signal);
      try {
        const status = await Promise.race([
          accepted.promise,
          joining.then(() => {
            throw new Error("receiver ended before PUT");
          }),
        ]);
        expect(status).toBe(204);
        expect(recordedBeforeSend).toBe(true);
      } finally {
        control.abort();
        await expect(joining).rejects.toBeInstanceOf(Error);
        deliver.resolve();
      }
      await expect(joinSas(rt, comparison().ui)).rejects.toMatchObject({ reason: "mailboxes" });
      expect(puts).toBe(2);
      expect(await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`)).toHaveLength(2);
    } finally {
      rt.db.close();
      await relay.close();
    }
  },
  15_000,
);

test.skipIf(!available)(
  "a real PUT 429 ends publication after one request even if the local window has passed",
  async () => {
    let puts = 0;
    const statuses: number[] = [];
    const repeated = Promise.withResolvers<string>();
    const transport: typeof fetch = async (input, options) => {
      const publishing = options?.method === "PUT" && requestUrl(input).includes("/v1/pairings/");
      if (publishing) {
        puts += 1;
        if (puts === 4) repeated.resolve("retried");
      }
      const response = await server.forward(input, options);
      if (publishing) statuses.push(response.status);
      return response;
    };
    const rt = await browser(server, transport);
    const control = new AbortController();
    try {
      await publishAndClose(rt);
      await publishAndClose(rt);
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => now() + 720_000);
      const third = comparison();
      const joining = joinSas(rt, third.ui, undefined, control.signal);
      try {
        const result = await Promise.race([
          joining.catch((error: unknown) => error),
          repeated.promise,
        ]);
        expect(result).toMatchObject({ reason: "publish-rate-limited" });
        expect(puts).toBe(3);
        expect(statuses).toEqual([204, 204, 429]);
        expect(third.phases).toEqual(["publishing", "aborted"]);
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

test.skipIf(!available)(
  "the fourth daily start is rejected before any request after the mailbox window clears",
  async () => {
    let requests = 0;
    const rt = await browser(server, (input, options) => {
      requests += 1;
      return server.forward(input, options);
    });
    try {
      server.expirePairing(await publishAndClose(rt));
      server.expirePairing(await publishAndClose(rt));
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => now() + 720_000);
      server.expirePairing(await publishAndClose(rt));
      const before = requests;
      await expect(joinSas(rt, comparison().ui)).rejects.toMatchObject({ reason: "budget" });
      expect(requests).toBe(before);
      expect(await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`)).toHaveLength(3);
    } finally {
      rt.db.close();
    }
  },
  15_000,
);

test.skipIf(!available)(
  "after the local 10 minutes neither side sends a confirmation MAC",
  async () => {
    let macs = 0;
    const transport: typeof fetch = (input, options) => {
      if (
        options?.method === "POST" &&
        requestUrl(input).includes("/v1/pairings/") &&
        options.body instanceof Uint8Array &&
        /"confirm[12]"/u.test(new TextDecoder().decode(options.body))
      )
        macs += 1;
      return server.forward(input, options);
    };
    const owner = await registerOwner(server, 0, await browser(server, transport));
    const rt = await browser(server, transport);
    const control = new AbortController();
    try {
      const second = comparison();
      const join = joinSas(rt, second.ui, undefined, control.signal);
      void join.catch(() => {});
      const first = comparison();
      const sid = await second.code;
      const offer = offerSas(owner, sid, "Late confirmation", first.ui, control.signal);
      void offer.catch(() => {});
      await Promise.all([first.ready, second.ready]);
      const now = performance.now.bind(performance);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 601_000);
      const clicks = await Promise.allSettled([first.confirm(), second.confirm()]);
      // The relay loop can close the lease before the click's async guard returns.
      expect(
        clicks.map(
          (click) =>
            click.status === "fulfilled" ||
            (click.reason instanceof DOMException && click.reason.name === "AbortError"),
        ),
      ).toEqual([true, true]);
      await expect(join).rejects.toMatchObject({ reason: "expired" });
      await expect(offer).rejects.toMatchObject({ reason: "expired" });
      expect(macs).toBe(0);
      clock.mockRestore();
      expect((await devices(owner.api)).devices).toHaveLength(1);
    } finally {
      control.abort();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

function alterOpening(entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry["message"])) return false;
  const message = entry["message"];
  if (message["kind"] !== "open1" || typeof message["value"] !== "string") return false;
  const value = message["value"];
  message["value"] = (value.startsWith("A") ? "B" : "A") + value.slice(1);
  return true;
}

test.skipIf(!available)(
  "an altered relay opening is rejected before the recipient displays emoji",
  async () => {
    let altered = 0;
    const transport: typeof fetch = async (input, options) => {
      const response = await server.forward(input, options);
      if (options?.method !== "GET" || !requestUrl(input).includes("/v1/pairings/") || !response.ok)
        return response;
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload["messages"]))
        throw new Error("expected mailbox");
      altered += payload["messages"].filter(alterOpening).length;
      return Response.json(payload);
    };
    const owner = await registerOwner(server, 1);
    const rt = await browser(server, transport);
    const control = new AbortController();
    try {
      const receiver = comparison();
      const join = joinSas(rt, receiver.ui, undefined, control.signal);
      void join.catch(() => {});
      const offer = offerSas(
        owner,
        await receiver.code,
        "Changed opening",
        comparison().ui,
        control.signal,
      );
      void offer.catch(() => {});
      await expect(join).rejects.toMatchObject({ reason: "mismatch" });
      await expect(offer).rejects.toMatchObject({ reason: "peer-cancelled" });
      expect(altered).toBeGreaterThan(0);
      expect(receiver.phases).not.toContain("comparing");
      expect((await devices(owner.api)).devices).toHaveLength(1);
    } finally {
      control.abort();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

test.skipIf(!available)(
  "an IPv6 origin creates no key, budget row or request",
  async () => {
    const transport = vi.fn<typeof fetch>(server.forward);
    const rt = { ...(await browser(server, transport)), origin: "https://[2001:db8::1]" };
    try {
      await expect(joinSas(rt, comparison().ui)).rejects.toThrow("invalid_request");
      expect(transport).not.toHaveBeenCalled();
      expect(await currentDevicePublicKey(rt.db)).toBeNull();
      expect(await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`)).toBeUndefined();
    } finally {
      rt.db.close();
    }
  },
  15_000,
);
