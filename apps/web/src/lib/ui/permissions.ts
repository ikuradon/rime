import { parseUri } from "../signer/outbound.ts";
import { parsePermissionClaims } from "../signer/templates.ts";
import { metaFromParams, type ClientMeta } from "./client-meta.ts";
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

/** 付与の初期値は最小。公開鍵を教えること（connect の承認に含めてよい）だけ。 */
export const MINIMAL_PERMISSIONS: Permissions = { methods: ["get_public_key"], kinds: [] };

const known = new Set<string>(GRANTABLE_METHODS);

function grantable(method: string): method is (typeof GRANTABLE_METHODS)[number] {
  return known.has(method);
}

const MAX_KIND = 65_535;

/**
 * NIP-46 の `perms` 文字列（例: `sign_event:1,nip44_encrypt`）を「求めている内容」として読む。
 * 表示だけに使い、付与の初期値にはしない。読めない kind から署名の範囲を補わない。
 */
export function parseRequestedPermissions(text: string | null): Permissions {
  const methods = new Set<Nip46Method>();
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

/** 要求の表示。クライアントが何も申告していなければ、その旨を出す（既定の許可とは別）。 */
export function describeRequested(permissions: Permissions): string {
  return permissions.methods.length === 0 ? "申告なし" : describePermissions(permissions);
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
  /** 申告値は無害化済み。画像は読まない。常に「未検証」と一緒に出す（5.5）。 */
  meta: ClientMeta;
  requested: Permissions;
}

/** 画面の確認用に nostrconnect:// の中身を読む。検査は署名器の `parseUri` と同じ。形が違えば null。 */
export function readNostrConnect(uri: string): NostrConnectInfo | null {
  try {
    if (uri.length > 4096) return null;
    const { client, relays } = parseUri(uri);
    const url = new URL(uri);
    const claims = parsePermissionClaims(url.searchParams.get("perms"));
    return {
      client,
      relays,
      meta: metaFromParams(url.searchParams),
      requested: {
        methods: [
          ...(claims.signKinds.length === 0 ? [] : (["sign_event"] as const)),
          ...claims.crypto,
        ],
        kinds: claims.signKinds.map((kind) => ({ from: kind, to: kind })),
      },
    };
  } catch {
    return null;
  }
}
