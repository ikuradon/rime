/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-classes-per-file, import/max-dependencies -- 試験の環境（偽のロックと時計） */
import { opId } from "../api/index.ts";
import {
  createAccount,
  storedSource,
  type DeviceKey,
  type ReshareSource,
} from "../account/index.ts";
import { initial, type DeviceServer } from "../account/integration-support.ts";
import { freshFactory, tab, testWriter } from "../storage/test-support.ts";
import type { Connection } from "../storage/index.ts";
import type { Clocks } from "./deadline.ts";
import type { TrialEnv } from "./trial.ts";

/** An in-memory Web Locks manager shared by "tabs" of one profile. */
export class FakeLocks {
  private readonly held = new Set<string>();

  request(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<unknown>,
  ): Promise<unknown> {
    if (this.held.has(name)) {
      if (options.ifAvailable === true) return Promise.resolve(callback(null));
      return Promise.reject(new Error("fake locks only support ifAvailable"));
    }
    this.held.add(name);
    const lock = { name, mode: "exclusive" } as Lock;
    return Promise.resolve(callback(lock)).finally(() => {
      this.held.delete(name);
    });
  }

  isHeld(name: string): boolean {
    return this.held.has(name);
  }
}

export function locksOf(fake: FakeLocks): Pick<LockManager, "request"> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  return fake as unknown as Pick<LockManager, "request">;
}

export class FakeClocks implements Clocks {
  constructor(
    public wallMs = 1_700_000_000_000,
    public monoMs = 0,
  ) {}
  wall(): number {
    return this.wallMs;
  }
  mono(): number {
    return this.monoMs;
  }
  advance(ms: number): void {
    this.wallMs += ms;
    this.monoMs += ms;
  }
}

/**
 * Test polling pace. The relay allows 180 requests a minute per source and every test device
 * shares 127.0.0.1, so each test gets its own server and polls about every 120 ms.
 */
export function fastSleep(): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, 120);
  });
}

export interface Profile {
  db: Connection;
  factory: IDBFactory;
  locks: FakeLocks;
  clocks: FakeClocks;
  env(): TrialEnv;
}

export function newProfile(origin: string, clocks = new FakeClocks()): Profile {
  const factory = freshFactory();
  const db = tab(factory);
  const locks = new FakeLocks();
  return {
    db,
    factory,
    locks,
    clocks,
    env: () => ({ db, origin, locks: locksOf(locks), clocks }),
  };
}

export interface Owner {
  profile: Profile;
  key: DeviceKey;
  accountId: string;
  source: ReshareSource;
  api: ReturnType<DeviceServer["signed"]>;
}

/** An existing device D1 with an account, a user pair and a signer pair. */
export async function newOwner(server: DeviceServer, index: number): Promise<Owner> {
  const { wasm, signed } = server;
  const profile = newProfile(server.publicOrigin);
  const key = wasm.DeviceKey.generate();
  const api = signed(key);
  const accountId = await createAccount(
    testWriter(profile.db),
    api,
    key,
    opId(),
    "Owner",
    server.invite(index),
  );
  await initial(server, key, profile.db, accountId);
  const anchor = wasm.TrustAnchor.first(accountId, key.publicKey);
  const source = storedSource(wasm, profile.db, key, accountId, anchor.toBytes());
  anchor.free();
  return { profile, key, accountId, source, api };
}
