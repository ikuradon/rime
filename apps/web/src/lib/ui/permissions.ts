import type { Nip46Method, Permissions } from "../policy/index.ts";

/** 画面で選べるメソッド（connect・logout・ping は常に許されるか、権限の対象外）。 */
export const GRANTABLE_METHODS = [
  "get_public_key",
  "sign_event",
  "nip44_encrypt",
  "nip44_decrypt",
  "nip04_encrypt",
  "nip04_decrypt",
  "switch_relays",
] as const satisfies readonly Nip46Method[];

export const METHOD_LABELS: Record<(typeof GRANTABLE_METHODS)[number], string> = {
  get_public_key: "公開鍵を教える",
  sign_event: "イベントに署名する",
  nip44_encrypt: "暗号化する（NIP-44）",
  nip44_decrypt: "復号する（NIP-44）",
  nip04_encrypt: "暗号化する（NIP-04）",
  nip04_decrypt: "復号する（NIP-04）",
  switch_relays: "接続先の Relay を切り替える",
};

/** 署名を許す kind の既定。投稿・リアクション・プロフィールなどのよく使う範囲。 */
export const DEFAULT_KINDS: readonly { from: number; to: number }[] = [
  { from: 0, to: 1 },
  { from: 3, to: 7 },
];

const known = new Set<string>(GRANTABLE_METHODS);

function grantable(method: string): method is (typeof GRANTABLE_METHODS)[number] {
  return known.has(method);
}

const MAX_KIND = 65_535;

/** NIP-46 の `perms` 文字列（例: `sign_event:1,nip44_encrypt`）を権限の初期値にする。 */
export function parseRequestedPermissions(text: string | null): Permissions {
  const methods = new Set<Nip46Method>(["get_public_key"]);
  const kinds: { from: number; to: number }[] = [];
  let signAll = false;
  for (const raw of (text ?? "").split(",")) {
    const [method = "", argument] = raw.trim().split(":");
    if (!grantable(method)) continue;
    methods.add(method);
    if (method !== "sign_event") continue;
    if (argument === undefined || argument === "") {
      signAll = true;
      continue;
    }
    const kind = Number(argument);
    if (Number.isSafeInteger(kind) && kind >= 0 && kind <= MAX_KIND) {
      kinds.push({ from: kind, to: kind });
    }
  }
  if (methods.has("sign_event") && kinds.length === 0 && !signAll) {
    kinds.push(...DEFAULT_KINDS);
  }
  return {
    methods: [...methods],
    kinds: methods.has("sign_event") ? (signAll ? [{ from: 0, to: MAX_KIND }] : kinds) : [],
  };
}

/** `1, 3-7` のような入力を範囲の並びにする。読み取れなければ null。 */
export function parseKindRanges(text: string): { from: number; to: number }[] | null {
  const ranges: { from: number; to: number }[] = [];
  for (const raw of text.split(/[,\s、]+/u)) {
    if (raw === "") continue;
    const match = /^(\d{1,5})(?:-(\d{1,5}))?$/u.exec(raw);
    if (match === null) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (to < from || to > MAX_KIND) return null;
    ranges.push({ from, to });
  }
  return ranges;
}

export function formatKindRanges(ranges: readonly { from: number; to: number }[]): string {
  return ranges.map(({ from, to }) => (from === to ? `${from}` : `${from}-${to}`)).join(", ");
}

export function describePermissions(permissions: Permissions): string {
  const labels = permissions.methods
    .filter(grantable)
    .map((method) =>
      method === "sign_event" && permissions.kinds.length > 0
        ? `${METHOD_LABELS[method]}（kind ${formatKindRanges(permissions.kinds)}）`
        : METHOD_LABELS[method],
    );
  return labels.length === 0 ? "許可なし" : labels.join("、");
}

/** 選んだ値から権限を作る。sign_event が無いときは kind を持たない。 */
export function buildPermissions(
  methods: ReadonlySet<string>,
  kinds: readonly { from: number; to: number }[],
): Permissions {
  const selected = GRANTABLE_METHODS.filter((method) => methods.has(method));
  return { methods: selected, kinds: selected.includes("sign_event") ? kinds : [] };
}

export interface NostrConnectInfo {
  client: string;
  relays: string[];
  name: string | null;
  url: string | null;
  requested: Permissions;
}

/** 画面の確認用に nostrconnect:// の中身を読む。形が違えば null（実際の検証は署名器が行う）。 */
export function readNostrConnect(uri: string): NostrConnectInfo | null {
  try {
    if (!uri.startsWith("nostrconnect://") || uri.length > 4096) return null;
    const url = new URL(uri);
    const client = url.hostname;
    if (!/^[0-9a-f]{64}$/u.test(client)) return null;
    const relays = url.searchParams.getAll("relay");
    if (relays.length === 0 || !url.searchParams.has("secret")) return null;
    return {
      client,
      relays,
      name: url.searchParams.get("name"),
      url: url.searchParams.get("url"),
      requested: parseRequestedPermissions(url.searchParams.get("perms")),
    };
  } catch {
    return null;
  }
}
