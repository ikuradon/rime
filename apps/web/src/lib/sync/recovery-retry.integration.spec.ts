import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { devices, openCurrentDevice, pendingEnrollments } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  observePost,
  replyError,
  type DeviceServer,
} from "../account/integration-support.ts";
import { RecoveryKit } from "../account/recovery-kit.ts";
import { RecoveryInProgress, withRecoveryLock } from "../account/recovery-lock.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import { readShare } from "../storage/index.ts";
import { freshFactory, must, tab } from "../storage/test-support.ts";
import { dispose, owner } from "./integration-support.ts";
import { beginRecovery, createKit, device } from "./recovery.integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer();
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

function stopBeforeB(pause: () => Promise<void>): typeof fetch {
  let checks = 0;
  return observePost(
    "storage_check",
    async (post) => {
      checks += 1;
      if (checks !== 2) return post.send();
      await pause();
      return replyError("check_failed", 422);
    },
    server.forward,
  );
}

type Attempt = Awaited<ReturnType<typeof beginRecovery>>;
type ApiClient = ReturnType<DeviceServer["signed"]>;

function withLock<T>(work: () => Promise<T>): Promise<T> {
  return withRecoveryLock(navigator.locks, work);
}

async function partialA(attempt: Attempt, api: ApiClient): Promise<string> {
  try {
    await expect(attempt.browser.activate()).rejects.toMatchObject({ code: "check_failed" });
    const partial = must(device(await devices(api), attempt.id));
    const user = must(partial.pairs.find((pair) => pair.purpose === "user"));
    expect(partial.state).toBe("enrolling");
    expect(user.state).toBe("active");
    expect(await readShare(attempt.web, user.pair_id)).toBeInstanceOf(Uint8Array);
    await expect(attempt.kit.handoff()).rejects.toMatchObject({ code: "conflict" });
    return user.pair_id;
  } finally {
    attempt.browser.free();
    attempt.kit.free();
  }
}

async function expireB(attempt: Attempt) {
  const key = await openCurrentDevice(attempt.wasm, attempt.web);
  try {
    const api = server.signed(key);
    const pending = await pendingEnrollments(api);
    const b = must(pending.enrollments.find((entry) => entry.purpose === "signer"));
    server.expireRecoveryEnrollment(b.enrollment_id, api.now() - 1);
  } finally {
    key.free();
  }
}

async function checkReadOnlyResume(attempt: Attempt, origin: string) {
  const key = await openCurrentDevice(attempt.wasm, attempt.web);
  const api = server.signed(key);
  const readonly = await RecoveryBrowser.open(
    attempt.wasm,
    attempt.web,
    origin,
    false,
    server.forward,
  );
  try {
    const before = await pendingEnrollments(api);
    expect(before.enrollments.some((entry) => entry.purpose === "signer")).toBe(true);
    await expect(readonly.completeIfRevoked()).rejects.toMatchObject({ code: "forbidden" });
    expect(await pendingEnrollments(api)).toEqual(before);
  } finally {
    readonly.free();
    key.free();
  }
}

async function contendedPartial(
  file: Uint8Array,
  api: ApiClient,
  firstTab: ReturnType<typeof tab>,
  secondTab: ReturnType<typeof tab>,
) {
  const entered = Promise.withResolvers<Attempt>();
  const ended = Promise.withResolvers<void>();
  const pause = Promise.withResolvers<void>();
  const first = withLock(async () => {
    const stop = stopBeforeB(async () => {
      pause.resolve();
      await ended.promise;
    });
    const attempt = await beginRecovery(server, file, stop, firstTab);
    entered.resolve(attempt);
    return partialA(attempt, api);
  });
  try {
    await Promise.race([pause.promise, first]);
    const attempt = await entered.promise;
    await checkOtherTab(attempt, secondTab, api.origin);
    ended.resolve();
    return { attempt, user: await first };
  } finally {
    ended.resolve();
    await first;
  }
}

async function checkOtherTab(attempt: Attempt, secondTab: ReturnType<typeof tab>, origin: string) {
  const { wasm } = attempt;
  const key = await openCurrentDevice(wasm, secondTab);
  try {
    const api = server.signed(key);
    const before = await pendingEnrollments(api);
    expect(before.enrollments.some((entry) => entry.purpose === "signer")).toBe(true);
    const competing = () => RecoveryBrowser.open(wasm, secondTab, origin, true, server.forward);
    await expect(withLock(competing)).rejects.toBeInstanceOf(RecoveryInProgress);
    expect(await pendingEnrollments(api)).toEqual(before);
  } finally {
    key.free();
  }
}

test.skipIf(!available).each([
  {
    name: "resumes before expiration with the original A and a fresh B",
    index: 0,
    interrupt: () => Promise.resolve(),
    retained: (user: string) => user,
    state: "active",
  },
  {
    name: "cancels the expired partial A and starts both pairs again",
    index: 1,
    interrupt: expireB,
    retained: () => null,
    state: "revoked",
  },
])(
  "$name",
  async ({ index, interrupt, retained, state }) => {
    const original = await owner(server, index);
    const file = await createKit(server, original);
    const factory = freshFactory();
    const firstTab = tab(factory);
    const secondTab = tab(factory);
    const api = server.signed(original.key);
    try {
      const { attempt, user } = await contendedPartial(file.file, api, firstTab, secondTab);
      try {
        await checkReadOnlyResume(attempt, api.origin);
        await interrupt(attempt);
        firstTab.close();
        await withLock(() => resume(attempt, file.file, retained(user), secondTab));
        const { id } = attempt;
        const pairs = must(device(await devices(api), id)).pairs;
        expect(pairs.find((pair) => pair.pair_id === user)?.state).toBe(state);
        expect(
          pairs
            .filter((pair) => pair.state === "active")
            .map((pair) => pair.purpose)
            .toSorted(),
        ).toEqual(["signer", "user"]);
      } finally {
        attempt.kitDb.close();
      }
    } finally {
      firstTab.close();
      secondTab.close();
      file.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);

async function resume(
  { wasm, kitDb }: Attempt,
  file: Uint8Array,
  retainedUser: string | null,
  web: ReturnType<typeof tab>,
) {
  const { publicOrigin, forward } = server;
  const kit = await RecoveryKit.open(wasm, kitDb, publicOrigin, file, forward);
  try {
    const reopened = await RecoveryBrowser.open(wasm, web, publicOrigin, true, forward);
    try {
      const invite = reopened.recipient();
      expect(invite.retainedUser).toBe(retainedUser);
      await kit.offer(invite);
      await reopened.activate();
      const capsule = await kit.handoff();
      await reopened.stage(capsule);
      await kit.retire(capsule.head);
      expect(await reopened.complete()).toBe(true);
    } finally {
      reopened.free();
    }
  } finally {
    kit.free();
  }
}
