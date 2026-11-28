/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion -- 画面が使う関数で二つのブラウザをつなぐ結合の試験 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { until } from "../pairing/sas-support.ts";
import { boot } from "./account-flow.ts";
import {
  addAfterSas,
  pollJoining,
  sasRecipient,
  startJoining,
  startSasAdding,
  startSasJoining,
} from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(2);
}, 20_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

test.skipIf(!available)(
  "the screens' functions: SAS from sid to an active second browser, with the 7 emoji equal",
  async () => {
    const owner = await registerOwner(server, 0);
    const second = await browser(server);
    const views: { d1?: SasView; d2?: SasView } = {};
    const joining = required(
      await startSasJoining(second, undefined, (view) => {
        views.d2 = view;
      }),
      "a SAS joining",
    );
    await until(() => views.d2?.phase === "waiting", "the sid to be published");
    const sid = required(views.d2, "D2's view").sid;
    const adding = await startSasAdding(owner, sid, (view) => {
      views.d1 = view;
    });
    await until(
      () => views.d1?.phase === "comparing" && views.d2?.phase === "comparing",
      "both to compare",
      20_000,
    );
    expect(views.d1?.emoji?.map((e) => e.number)).toEqual(views.d2?.emoji?.map((e) => e.number));
    await adding.driver.confirm();
    await joining.driver.confirm();
    const [o1, o2] = await Promise.all([adding.driver.result(), joining.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
    const added = await addAfterSas(owner, adding, o1, "Phone");
    const attempt = sasRecipient(second, joining, o2);
    const joined = required(await pollJoining(second, attempt), "an active second browser");
    await added.finish();
    await joining.trial.close("done");
    expect(joined.account.accountId).toBe(owner.accountId);
    expect((await devices(owner.api)).devices.filter((d) => d.state === "active")).toHaveLength(2);
    expect((await boot(second)).kind).toBe("ready");
  },
  60_000,
);

test.skipIf(!available)(
  "a second tab of the same browser cannot start a QR or a SAS while one trial is open",
  async () => {
    const rt = await browser(server);
    const first = required(await startJoining(rt), "a QR attempt");
    await expect(startSasJoining(rt, undefined, () => {})).rejects.toMatchObject({
      reason: "busy",
    });
    // switching: close the first generation, then the other mode may start
    await first.trial?.close("switch");
    const sas = required(await startSasJoining(rt, undefined, () => {}), "SAS after QR");
    await sas.trial.close("cancelled");
    sas.driver.stop();
  },
  30_000,
);
