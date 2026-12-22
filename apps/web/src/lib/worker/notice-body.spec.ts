import { expect, test } from "vite-plus/test";
import { displayFor } from "../signer/shared-proposal.ts";
import { signRule } from "../signer/sign-rules.ts";
import { NOTICE_ASK } from "./notice.ts";
import { sharedNoticeBody } from "./notice-body.ts";

const client = "11".repeat(32);
const id = "22".repeat(32);
const recipient = "33".repeat(32);

function display(kind: number, tags: string[][], content = "") {
  const event = { pubkey: client, kind, tags, created_at: 123, content };
  const rule = signRule(event, 123, client, []);
  if (rule.mode === "deny" || rule.mode === "wait") throw new Error("expected valid request");
  return displayFor(client, client, { method: "sign_event", id, event }, id, rule.detail);
}

function http(url: string) {
  return display(27235, [
    ["u", url],
    ["method", "GET"],
  ]);
}

test("L26 notification keeps origin and exact path through 64 scalars, with query redacted", () => {
  const first = http("https://api.example:7443/a?token=canary");
  expect(first.summary).toContain("https://api.example:7443/a?token=canary");
  expect(sharedNoticeBody(true, "approval", client, first)).toContain(
    "GET https://api.example:7443/a?…",
  );
  expect(sharedNoticeBody(true, "approval", client, first)).not.toMatch(/token|canary/u);
  expect(sharedNoticeBody(true, "automatic", client, http("https://api.example/b?"))).toContain(
    "GET https://api.example/b?…",
  );
  const path64 = "/" + "a".repeat(63);
  expect(
    sharedNoticeBody(true, "approval", client, http("https://api.example" + path64)),
  ).toContain(path64);
  const shortened = "/" + "a".repeat(31) + "…" + "b".repeat(31);
  expect(
    sharedNoticeBody(
      true,
      "approval",
      client,
      http("https://api.example/" + "a".repeat(32) + "b".repeat(32)),
    ),
  ).toContain(shortened);
  expect(sharedNoticeBody(false, "approval", client, first)).toBe(NOTICE_ASK);
  expect(sharedNoticeBody(false, "automatic", client, first)).toBe("要求を自動処理しました");
});

test("Zap details retain full millisats and a short recipient; arbitrary request data never appears", () => {
  const zap = display(
    9734,
    [
      ["p", recipient],
      ["amount", "90071992547409931234"],
    ],
    "private body",
  );
  const shown = sharedNoticeBody(true, "approval", client, zap);
  expect(shown).toContain("90071992547409931234 msat · 相手 33333333…333333");
  expect(shown).not.toMatch(/private body|3333333333333333/u);
  expect(sharedNoticeBody(true, "approval", client, display(9734, [["p", recipient]]))).toContain(
    "金額の申告なし",
  );
  const crypto = displayFor(client, client, {
    id,
    method: "nip44_encrypt",
    peer: recipient,
    plaintext: "private message",
  });
  expect(sharedNoticeBody(true, "approval", client, crypto)).toBe(
    "11111111…111111 · 暗号化の承認が必要です",
  );
  const auth = display(22242, [
    ["relay", "wss://example.org"],
    ["challenge", "secret-c"],
  ]);
  expect(sharedNoticeBody(true, "approval", client, auth)).toBe(
    "11111111…111111 · 署名の承認が必要です",
  );
});

test("v3 notification sanitizes app metadata and visibly marks it unverified", () => {
  const result = sharedNoticeBody(true, "approval", client, {
    ...display(9734, [
      ["p", recipient],
      ["amount", "10"],
    ]),
    appName: "untrusted string",
    clientMetadata: { name: "A\n\u202EPP", host: "EXAMPLE.com" },
  });
  expect(result).toContain(
    "未検証のアプリ 『APP』 · 11111111…111111（未検証のサイト example.com）",
  );
  expect(result).toContain("10 msat · 相手 33333333…333333");
  expect(result).not.toMatch(/untrusted|\n|\u202E/u);
});
