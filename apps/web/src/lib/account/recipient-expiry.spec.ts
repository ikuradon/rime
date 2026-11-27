/* oxlint-disable typescript/no-unsafe-type-assertion -- 試験用の最小の代役（Wasm・鍵・API） */
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { ApiClient } from "../api/index.ts";
import { RecipientEnrollment } from "./recipient.ts";
import type { AccountWasm, DeviceKey } from "./wasm.ts";

// 試験用の最小の代役。招待のセッション（pairing_secret を持つ Wasm の PairingSession）の解放だけを見る。
const free = vi.fn<() => void>();
let reply: (value: never) => void = () => {};
const wasm = {
  PairingSession: { create: () => ({ free, invite: () => "rime-pair:x" }) },
} as unknown as AccountWasm;
const key = { publicKey: "k" } as unknown as DeviceKey;

function enrollment(request: ApiClient["request"] = () => Promise.reject(new Error("unused"))) {
  const api = { origin: "https://rime.example", signer: key, request } as unknown as ApiClient;
  // recovery_kit は開封の前に端末を記憶しないので、保存先は使われない。
  return new RecipientEnrollment(wasm, {} as never, api, key, "recovery_kit");
}

afterEach(() => {
  vi.restoreAllMocks();
  free.mockClear();
});

test("before the deadline expireInvite keeps the session; after it, it frees it once and the invite is closed", () => {
  const attempt = enrollment();
  attempt.expireInvite();
  expect(free).not.toHaveBeenCalled();
  expect(attempt.invite()).toBe("rime-pair:x");

  vi.spyOn(Date, "now").mockReturnValue(attempt.inviteUntil);
  attempt.expireInvite();
  attempt.expireInvite();
  expect(free).toHaveBeenCalledTimes(1);
  expect(() => attempt.invite()).toThrow("enrollment_closed");
  // 後から free() しても二重に解放しない。
  attempt.free();
  expect(free).toHaveBeenCalledTimes(1);
});

test("an opening in progress keeps its session past the deadline; it is released once the opening has ended", async () => {
  const attempt = enrollment(
    <T>() =>
      new Promise<T>((resolve) => {
        reply = resolve;
      }),
  );
  const opening = attempt.prepare();
  const outcome = opening.catch((error: unknown) => error);
  // 開封の最中に期限が来る。
  vi.spyOn(Date, "now").mockReturnValue(attempt.inviteUntil + 1);
  attempt.expireInvite();
  expect(free).not.toHaveBeenCalled();
  // 開封は同じセッションで続き、終わる（この応答は不正なので失敗で終わる）。
  reply({ enrollments: "not a list" } as never);
  expect(await outcome).toMatchObject({ code: "invalid_response" });
  attempt.expireInvite();
  expect(free).toHaveBeenCalledTimes(1);
});
