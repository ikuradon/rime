import { expect, test } from "vite-plus/test";
import { alwaysConfirm, scopedOrConditional } from "../signer/sign-rules.ts";
import {
  canonicalPermissionClaims,
  expandTemplate,
  knownKinds,
  templates,
  type PermissionTemplate,
} from "../signer/templates.ts";
import { confirmView, templateCards } from "./confirm-view.ts";
import { alwaysConfirmKinds, kindLabel, KIND_NAMES, TEMPLATE_ORDER } from "./kinds.ts";

const ids: readonly PermissionTemplate[] = ["minimal", "basic", "broad"];
const claims: (string | null)[] = [
  null,
  "",
  "get_public_key",
  "sign_event:1,sign_event:7",
  "sign_event:1,sign_event:20,sign_event:30023",
  "sign_event:3,sign_event:22242",
  "sign_event:999999,sign_event:1",
  "sign_event,nip44_decrypt",
  "garbage",
  `sign_event:1,${"x,".repeat(70)}sign_event:7`,
];

test("the template cards list exactly what the signer grants for that request", () => {
  // 確認画面に届くのは申告の正規形。付与は元の申告から展開する。両方が同じ kind になる。
  const shown = claims.flatMap((raw) =>
    templateCards(canonicalPermissionClaims(raw)).map((card) => ({
      kinds: card.kinds,
      granted: expandTemplate(card.id, raw).signKinds,
    })),
  );
  expect(shown).toHaveLength(claims.length * ids.length);
  expect(shown.map(({ kinds }) => kinds)).toEqual(shown.map(({ granted }) => granted));
});

test("the card text names each granted kind with its number", () => {
  const basic =
    "追加する自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト、コメント（kind 1、6、7、16、1111）";
  const broad =
    "追加する自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト、画像、動画、短い動画、ファイル情報、コメント、長文記事（kind 1、6、7、16、20、21、22、1063、1111、30023）";
  expect(templateCards(null).map((card) => card.grants)).toEqual([
    "追加する自動署名: なし",
    basic,
    broad,
  ]);
  expect(templateCards("sign_event:7,sign_event:3").map((card) => card.grants)).toEqual([
    "追加する自動署名: なし",
    "追加する自動署名: リアクション（kind 7）",
    "追加する自動署名: リアクション（kind 7）",
  ]);
});

test("the whole card text is built from the real grant: narrow, empty and wide requests", () => {
  const narrow = templateCards("sign_event:1,sign_event:7,nip44_decrypt");
  expect(narrow.map((card) => [card.summary, card.grants])).toEqual([
    [
      "まずは様子を見たいとき。このテンプレートでは、自動署名の許可を追加しません。",
      "追加する自動署名: なし",
    ],
    [
      "申告された操作のうち、このテンプレートで、次の自動署名の許可を追加します。",
      "追加する自動署名: ノート（投稿）、リアクション（kind 1、7）",
    ],
    [
      "申告された操作のうち、このテンプレートで、次の自動署名の許可を追加します。",
      "追加する自動署名: ノート（投稿）、リアクション（kind 1、7）",
    ],
  ]);
});

test("crypto-only, empty and wide requests: the card says only what the template adds", () => {
  // 暗号だけの申告: どのカードも「署名はなし」で、自動で署名すると言わない。
  const cryptoOnly = templateCards("nip44_decrypt,nip04_encrypt");
  expect(cryptoOnly.map((card) => card.grants)).toEqual([
    "追加する自動署名: なし",
    "追加する自動署名: なし",
    "追加する自動署名: なし",
  ]);
  expect(cryptoOnly[1]?.summary).toBe(
    "この申告には、このテンプレートで追加できる自動署名の許可がありません。",
  );
  expect(cryptoOnly[2]?.summary).toBe(cryptoOnly[1]?.summary);
  expect(cryptoOnly.flatMap((card) => card.kinds)).toEqual([]);
  // 毎回確認の kind だけの申告も空集合。
  expect(templateCards("sign_event:3,sign_event:22242").flatMap((card) => card.kinds)).toEqual([]);
  // 広い申告: 広めは申告の kind のうち広めの範囲を、基本は基本の範囲を言う。
  const wide = templateCards(
    "sign_event:1,sign_event:6,sign_event:7,sign_event:16,sign_event:20,sign_event:30023",
  );
  expect(wide[1]?.grants).toBe(
    "追加する自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト（kind 1、6、7、16）",
  );
  expect(wide[2]?.grants).toBe(
    "追加する自動署名: ノート（投稿）、リポスト、リアクション、汎用リポスト、画像、長文記事（kind 1、6、7、16、20、30023）",
  );
  // 申告なしは、テンプレート全体。説明に「申告された操作のうち」とは言わない。
  expect(templateCards(null)[1]?.summary).toBe(
    "このテンプレートで、次の自動署名の許可を追加します。",
  );
  // どの説明にも、付与と無関係な静的な例示（リポスト・画像など）は入らない。
  const narrow = templateCards("sign_event:1,sign_event:7,nip44_decrypt");
  const prose = [...narrow, ...cryptoOnly, ...wide].map((card) => card.summary).join("");
  expect(prose).not.toMatch(/リポスト|コメント|画像|動画|ファイル情報|長文/u);
  // 毎回の確認は言い切らない（テンプレートの外に、条件付きの自動処理がある）。範囲は「このテンプレートで追加する自動署名の許可」。
  const everything = [...narrow, ...cryptoOnly, ...wide, ...templateCards(null)]
    .map((card) => `${card.summary}${card.grants}`)
    .join("");
  expect(everything).not.toMatch(/署名のたびに確認|ほかは|毎回確認|すべて確認/u);
  expect(templateCards(null).map((card) => card.summary)).toEqual([
    "まずは様子を見たいとき。このテンプレートでは、自動署名の許可を追加しません。",
    "このテンプレートで、次の自動署名の許可を追加します。",
    "このテンプレートで、次の自動署名の許可を追加します。",
  ]);
});

test("the three templates are shown in the order minimal, basic, broad with minimal recommended", () => {
  expect(TEMPLATE_ORDER).toEqual(ids);
  expect([...TEMPLATE_ORDER].toSorted()).toEqual(Object.keys(templates).toSorted());
  const cards = templateCards(null);
  expect(cards.map((card) => card.label)).toEqual(["最小", "基本", "広め"]);
  expect(cards.map((card) => card.recommended)).toEqual([true, false, false]);
});

test("no template can auto-sign an always-confirm, scoped or reserved kind, and every kind is named", () => {
  const granted = ids.flatMap((id) => templates[id].slice());
  expect(granted.filter((kind) => alwaysConfirm.has(kind))).toEqual([]);
  expect(granted.filter((kind) => scopedOrConditional.has(kind))).toEqual([]);
  expect(granted).not.toContain(24133);
  expect(granted.filter((kind) => KIND_NAMES[kind] === undefined)).toEqual([]);
  expect(alwaysConfirmKinds().filter((kind) => !knownKinds.has(kind))).toEqual([]);
  expect(alwaysConfirmKinds()).toEqual([...alwaysConfirm].toSorted((a, b) => a - b));
});

test("the kinds named in the connect screen's always-confirm sentence are always confirmed", () => {
  // プロフィール 0・フォロー 3・削除 5・Relay 一覧 10002・ウォレット 17375/7375/7376
  expect([0, 3, 5, 10002, 17375, 7375, 7376].filter((kind) => !alwaysConfirm.has(kind))).toEqual(
    [],
  );
});

test("unknown kinds are labelled as unregistered", () => {
  expect(kindLabel(7)).toBe("リアクション · kind 7");
  expect(kindLabel(12345)).toBe("未登録の種類 (kind 12345)");
});

const peer = "ab".repeat(32);

test("connect and signing confirmations get their own title and chips", () => {
  expect(confirmView({ appName: "a", method: "connect" }).title).toBe(
    "アプリがつなぐことを求めています",
  );
  const first = confirmView({
    appName: "a",
    method: "sign_event",
    eventKind: 7,
    summary: "kind 7",
  });
  expect(first).toMatchObject({
    title: "署名してよいですか？",
    alwaysConfirm: false,
    burst: false,
  });
  expect(first.chips).toEqual([{ text: "リアクション · kind 7", tone: "vio" }]);
  expect(first.warning).toBeUndefined();
  const always = confirmView({
    appName: "a",
    method: "sign_event",
    eventKind: 3,
    summary: "kind 3",
  });
  expect(always.alwaysConfirm).toBe(true);
  const burst = confirmView({
    appName: "a",
    method: "sign_event",
    eventKind: 1,
    summary: "kind 1 · 短時間に同じ種類の署名が続いています",
  });
  expect(burst.burst).toBe(true);
});

test("encryption and decryption confirmations carry the right warning", () => {
  const other = confirmView({ appName: "a", method: "nip44_encrypt", peer, recipient: "other" });
  expect(other.warning).toBe("other");
  expect(other.title).toBe("他の人宛ての DM を暗号化します");
  expect(other.chips.map((chip) => chip.text)).toEqual(["DM の暗号化（NIP-44）", "他人宛て"]);
  const decrypt = confirmView({ appName: "a", method: "nip44_decrypt", peer, recipient: "self" });
  expect(decrypt.warning).toBe("self-decrypt");
  expect(decrypt.chips.map((chip) => chip.text)).toEqual(["復号（NIP-44）", "自分宛て"]);
  const self = confirmView({ appName: "a", method: "nip04_encrypt", peer, recipient: "self" });
  expect(self.warning).toBeUndefined();
});
