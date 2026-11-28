/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies -- 実サーバとの結合の試験 */
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  RecipientEnrollment,
  devices,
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
  emojiOf,
  newRecipient,
  published,
  until,
} from "./sas-support.ts";
import { testWriter } from "../storage/test-support.ts";

let fixture: DeviceServer;
beforeEach(async () => {
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  if (available) await fixture?.close();
});

test.skipIf(!available)(
  "SAS: both devices show the same seven emoji, confirm, and A/B reach active on D2",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const sid = await published(d2);
    expect(sid).toMatch(/^[0-9a-f]{32}$/u);
    const d1 = await beginD1(fixture, owner, sid);
    await bothComparing(d1, d2);
    expect(emojiOf(d1)).toBe(emojiOf(d2));
    expect(d1.last()?.emoji).toHaveLength(7);
    await d1.driver.confirm();
    expect(d1.last()?.phase).toBe("waiting-mac");
    await d2.driver.confirm();
    const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
    const offer = await offerToRecipient(
      {
        wasm: fixture.wasm,
        db: owner.profile.db,
        api: fixture.signed(owner.key),
        source: owner.source,
        trial: d1.trial,
      },
      { target: sasTarget(o1.handle as SasSource), name: "SAS phone", until: o1.enrollment },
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
    expect(identity.accountId).toBe(owner.accountId);
    expect(identity.senderKey).toBe(owner.key.publicKey);
    const list = await devices(fixture.signed(owner.key));
    expect(
      list.devices.find((device) => device.device_key === recipient.key.publicKey)?.state,
    ).toBe("active");
    if (offer.kind === "started") await offer.finish();
    await until(() => d1.last()?.phase === "verified", "verified");
    await d1.trial.close("done");
    await d2.trial.close("done");
    attempt.free();
  },
  30_000,
);
