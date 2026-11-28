/* oxlint-disable eslint/no-promise-executor-return, typescript/no-unsafe-type-assertion, import/max-dependencies -- 試験の環境（二つの端末を一つのプロセスでつなぐ） */
import type { SasDriver } from "./sas-driver.ts";
import { type SasView } from "./sas-driver.ts";
import { joinSourceSas, startRecipientSas } from "./sas-start.ts";
import { Trial } from "./trial.ts";
import type { DeviceKey, PairingPin } from "../account/index.ts";
import type { DeviceServer } from "../account/integration-support.ts";
import { fastSleep, newProfile, type Owner, type Profile } from "./integration-support.ts";

export async function until(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    // oxlint-disable-next-line eslint/no-await-in-loop
    await new Promise<void>((done) => {
      setTimeout(done, 5);
    });
  }
}

export interface Side {
  trial: Trial;
  driver: SasDriver;
  views: SasView[];
  last(): SasView | undefined;
}

function sideOf(trial: Trial, driver: SasDriver, views: SasView[]): Side {
  return { trial, driver, views, last: () => views.at(-1) };
}

export interface Recipient {
  profile: Profile;
  key: DeviceKey;
}

export function newRecipient(server: DeviceServer): Recipient {
  return {
    profile: newProfile(server.publicOrigin),
    key: server.wasm.DeviceKey.generate(),
  };
}

type Fetcher = typeof fetch | undefined;

export async function beginD2(
  server: DeviceServer,
  recipient: Recipient,
  fetcher?: Fetcher,
  pin?: PairingPin,
): Promise<Side> {
  const { profile, key } = recipient;
  const views: SasView[] = [];
  const trial = await Trial.acquire(profile.env(), "d2", key.publicKey);
  const driver = await startRecipientSas({
    wasm: server.wasm,
    api: server.signed(key, fetcher),
    key,
    trial,
    clocks: profile.clocks,
    sleep: fastSleep,
    ...(pin === undefined ? {} : { pin }),
    onView: (view) => {
      views.push(view);
    },
  });
  driver.start();
  return sideOf(trial, driver, views);
}

export async function beginD1(
  server: DeviceServer,
  owner: Owner,
  sid: string,
  fetcher?: Fetcher,
): Promise<Side> {
  const views: SasView[] = [];
  const trial = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
  const driver = await joinSourceSas(
    {
      wasm: server.wasm,
      api: server.signed(owner.key, fetcher),
      key: owner.key,
      trial,
      clocks: owner.profile.clocks,
      sleep: fastSleep,
      onView: (view) => {
        views.push(view);
      },
    },
    sid,
    owner.accountId,
  );
  driver.start();
  return sideOf(trial, driver, views);
}

export function sidOf(d2: Side): string {
  const sid = d2.views[0]?.sid;
  if (sid === undefined) throw new Error("no sid");
  return sid;
}

/** Waits until D2's commitment is on the relay (so D1 can join). */
export async function published(d2: Side): Promise<string> {
  await until(() => d2.views.some((view) => view.phase === "waiting"), "D2 to publish");
  return sidOf(d2);
}

export async function bothComparing(d1: Side, d2: Side): Promise<void> {
  await until(
    () => d1.last()?.phase === "comparing" && d2.last()?.phase === "comparing",
    "both devices to show the emoji",
  );
}

export function emojiOf(side: Side): string {
  return (
    side
      .last()
      ?.emoji?.map((item) => `${item.number}`)
      .join(",") ?? ""
  );
}

export interface Seen {
  method: string;
  path: string;
  body: string | null;
  authorization: string | null;
}

export interface Tap {
  fetcher: typeof fetch;
  seen: Seen[];
}

/** A fetch that records every request and lets a test replace or fail some of them. */
export function tap(
  handler?: (request: Seen, send: () => Promise<Response>) => Promise<Response | null> | null,
): Tap {
  const seen: Seen[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    const request: Seen = {
      method: init?.method ?? "GET",
      path: new URL(url).pathname,
      body,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    seen.push(request);
    const replaced = await handler?.(request, () => fetch(input, init));
    return replaced ?? fetch(input, init);
  };
  return { fetcher, seen };
}

export function posted(seen: readonly Seen[], kind: string): Seen[] {
  return seen.filter(
    (request) =>
      request.method !== "GET" &&
      request.path.startsWith("/v1/pairings/") &&
      request.body?.includes(`"kind":"${kind}"`) === true,
  );
}

export function enrollmentStarts(seen: readonly Seen[]): Seen[] {
  return seen.filter((request) => request.method === "POST" && request.path === "/v1/enrollments");
}

/** Both users say "same"; resolves with both verified outcomes. */
export async function verifiedPair(d1: Side, d2: Side) {
  await bothComparing(d1, d2);
  await d1.driver.confirm();
  await d2.driver.confirm();
  const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
  if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
  return { o1, o2 };
}
