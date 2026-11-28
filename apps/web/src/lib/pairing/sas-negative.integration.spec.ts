/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- 実サーバとの結合の試験。負の試験を一つずつ並べる */
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  RecipientEnrollment,
  sasTarget,
  type SasRecipient,
  type SasSource,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { offerToRecipient } from "./offer.ts";
import { newOwner } from "./integration-support.ts";
import {
  beginD1,
  beginD2,
  bothComparing,
  enrollmentStarts,
  newRecipient,
  posted,
  published,
  tap,
  until,
} from "./sas-support.ts";
import { COMPARISON_MS } from "./deadline.ts";
import { testWriter } from "../storage/test-support.ts";

let fixture: DeviceServer;
beforeEach(async () => {
  next = 0;
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  if (available) await fixture?.close();
});

let next = 0;
const owner = () => newOwner(fixture, next++);

function flipFirstChar(value: string): string {
  return (value.startsWith("A") ? "B" : "A") + value.slice(1);
}

/** Rewrites the relay's GET answer. */
function rewriteMessages(edit: (messages: Record<string, unknown>[]) => void): typeof fetch {
  return tap(async (request, send) => {
    const response = await send();
    if (request.method !== "GET" || !request.path.endsWith("/messages")) return response;
    const json = (await response.json()) as { messages: Record<string, unknown>[] };
    edit(json.messages);
    return Response.json(json, { status: response.status });
  }).fetcher;
}

test.skipIf(!available)(
  "a changed opening is a mismatch: both sides end, nothing is reused",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const sid = await published(d2);
    const d1Tap = tap();
    const d1 = await beginD1(
      fixture,
      d1Owner,
      sid,
      rewriteMessages((messages) => {
        for (const entry of messages) {
          const message = entry["message"] as { kind: string; value: string };
          if (message.kind === "open2") message.value = flipFirstChar(message.value);
        }
      }),
    );
    void d1Tap;
    const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
    expect(o1).toEqual({ ok: false, reason: "mismatch" });
    expect(o2).toEqual({ ok: false, reason: "peer-cancelled" });
    expect(d1.last()?.emoji).toBeUndefined();
    // after the abort the same driver does nothing more, even if asked to confirm
    await d1.driver.confirm();
    expect(d1.last()?.phase).toBe("aborted");
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
);

test.skipIf(!available)("a message out of order closes the attempt", async () => {
  const d1Owner = await owner();
  const recipient = newRecipient(fixture);
  const injected = {
    role: "d1",
    message: { kind: "open1", value: "A".repeat(243) + "Q" },
  };
  // 182 bytes -> 243 base64url characters (the last one carries only two bits)
  const d2 = await beginD2(
    fixture,
    recipient,
    rewriteMessages((messages) => {
      messages.unshift(injected);
    }),
  );
  const sid = await published(d2);
  const o2 = await d2.driver.result();
  expect(o2).toEqual({ ok: false, reason: "mismatch" });
  expect(sid).toMatch(/^[0-9a-f]{32}$/u);
  void d1Owner;
  await d2.trial.close("done");
});

test.skipIf(!available)(
  "one side never auto-confirms; saying 'different' ends both attempts",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tap();
    const d2 = await beginD2(fixture, recipient);
    const sid = await published(d2);
    const d1 = await beginD1(fixture, d1Owner, sid, d1Tap.fetcher);
    await bothComparing(d1, d2);
    await d1.driver.confirm();
    // D1's MAC is on the relay but D2 has not said anything: D2 stays comparing, unverified
    await until(() => posted(d1Tap.seen, "confirm1").length > 0, "D1's confirmation");
    await new Promise<void>((done) => {
      setTimeout(done, 100);
    });
    expect(d2.last()?.phase).toBe("comparing");
    d2.driver.reject();
    expect(await d2.driver.result()).toEqual({ ok: false, reason: "cancelled" });
    expect(await d1.driver.result()).toEqual({ ok: false, reason: "peer-cancelled" });
    expect(enrollmentStarts(d1Tap.seen)).toHaveLength(0);
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
);

test.skipIf(!available)(
  "a confirmation whose reply was lost is re-sent with the same bytes and a new nonce",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    let lost = false;
    const d2Tap = tap((request, send) => {
      if (lost || posted([request], "confirm2").length !== 1) return Promise.resolve(null);
      lost = true;
      return send().then(() => {
        throw new TypeError("reply lost after commit");
      });
    });
    const d2 = await beginD2(fixture, recipient, d2Tap.fetcher);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    await bothComparing(d1, d2);
    await d1.driver.confirm();
    await d2.driver.confirm();
    const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
    expect(o1.ok && o2.ok).toBe(true);
    await until(() => posted(d2Tap.seen, "confirm2").length >= 2, "the re-send");
    const sent = posted(d2Tap.seen, "confirm2");
    expect(sent[0]?.body).toBe(sent[1]?.body);
    expect(sent[0]?.authorization).not.toBe(sent[1]?.authorization);
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
);

test.skipIf(!available)(
  "one-way cut: D2's confirmation never arrives, so D1 starts nothing and times out",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tap();
    const d2 = await beginD2(
      fixture,
      recipient,
      tap((request) =>
        posted([request], "confirm2").length === 1 ? Promise.reject(new TypeError("cut")) : null,
      ).fetcher,
    );
    const d1 = await beginD1(fixture, d1Owner, await published(d2), d1Tap.fetcher);
    await bothComparing(d1, d2);
    await d1.driver.confirm();
    await d2.driver.confirm();
    // D2 holds both approvals and verifies; D1 holds only its own
    const o2 = await d2.driver.result();
    expect(o2.ok).toBe(true);
    expect(d1.last()?.phase).toBe("waiting-mac");
    owner_clock(d1Owner).advance(COMPARISON_MS + 1000);
    expect(await d1.driver.result()).toEqual({ ok: false, reason: "expired" });
    expect(enrollmentStarts(d1Tap.seen)).toHaveLength(0);
    // D2 has nothing to open: D1 never registered anything
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key),
      recipient.key,
      (o2 as { handle: SasRecipient }).handle,
      { until: o2.ok ? o2.enrollment : { expired: () => true } },
    );
    // The server does not know K2 yet: the same "still waiting" answer the page treats as not ready.
    await expect(attempt.prepare()).rejects.toMatchObject({ code: "unauthorized" });
    attempt.free();
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
  20_000,
);

function owner_clock(value: Awaited<ReturnType<typeof owner>>) {
  return value.profile.clocks;
}

test.skipIf(!available)(
  "a confirmation just before the 10 minutes succeeds and opening may follow after 10 minutes",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    await bothComparing(d1, d2);
    for (const clocks of [owner_clock(d1Owner), recipient.profile.clocks]) {
      clocks.advance(COMPARISON_MS - 1000);
    }
    await d1.driver.confirm();
    await d2.driver.confirm();
    const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify just before the limit");
    // past the comparison limit, inside the 15 minutes after each device's own finish
    for (const clocks of [owner_clock(d1Owner), recipient.profile.clocks]) clocks.advance(5000);
    const offer = await offerToRecipient(
      {
        wasm: fixture.wasm,
        db: d1Owner.profile.db,
        api: fixture.signed(d1Owner.key),
        source: d1Owner.source,
        trial: d1.trial,
      },
      { target: sasTarget(o1.handle as SasSource), name: "Late", until: o1.enrollment },
    );
    expect(offer.kind).toBe("started");
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key),
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    const identity = await attempt.finishBrowser();
    expect(identity.accountId).toBe(d1Owner.accountId);
    attempt.free();
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
  20_000,
);

test.skipIf(!available)(
  "a confirmation after the 10 minutes is refused, and nothing is issued",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tap();
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2), d1Tap.fetcher);
    await bothComparing(d1, d2);
    owner_clock(d1Owner).advance(COMPARISON_MS + 1);
    await d1.driver.confirm();
    expect(d1.last()).toMatchObject({ phase: "aborted", reason: "expired" });
    expect(posted(d1Tap.seen, "confirm1")).toHaveLength(0);
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
);
