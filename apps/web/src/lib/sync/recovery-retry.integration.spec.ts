import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { devices, openCurrentDevice, pendingEnrollments } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  observePost,
  replyError,
  type DeviceServer,
} from "../account/integration-support.ts";
import { RecoveryKit } from "../account/recovery-kit.ts";
import { RecoveryBrowser } from "../account/recovery.ts";
import type { ApiClient } from "../api/index.ts";
import { readShare } from "../storage/index.ts";
import { must } from "../storage/test-support.ts";
import { dispose, owner } from "./integration-support.ts";
import { beginRecovery, createKit, device } from "./recovery.integration-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer();
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

function stopBeforeB(): typeof fetch {
  let checks = 0;
  return observePost(
    "storage_check",
    (post) => {
      checks += 1;
      return checks === 2 ? Promise.resolve(replyError("check_failed", 422)) : post.send();
    },
    server.forward,
  );
}

type Attempt = Awaited<ReturnType<typeof beginRecovery>>;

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
    const attempt = await beginRecovery(server, file.file, stopBeforeB());
    const { web, kitDb, wasm, id } = attempt;
    const api = server.signed(original.key);
    try {
      const user = await partialA(attempt, api);
      await checkReadOnlyResume(attempt, api.origin);
      await interrupt(attempt);
      const reopened = await RecoveryBrowser.open(wasm, web, api.origin, true, server.forward);
      const kit = await RecoveryKit.open(wasm, kitDb, api.origin, file.file, server.forward);
      try {
        const invite = reopened.recipient();
        expect(invite.retainedUser).toBe(retained(user));
        await kit.offer(invite);
        await reopened.activate();
        const capsule = await kit.handoff();
        await reopened.stage(capsule);
        await kit.retire(capsule.head);
        expect(await reopened.complete()).toBe(true);
        const pairs = must(device(await devices(api), id)).pairs;
        expect(pairs.find((pair) => pair.pair_id === user)?.state).toBe(state);
        expect(
          pairs
            .filter((pair) => pair.state === "active")
            .map((pair) => pair.purpose)
            .toSorted(),
        ).toEqual(["signer", "user"]);
      } finally {
        kit.free();
        reopened.free();
      }
    } finally {
      web.close();
      kitDb.close();
      file.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);
