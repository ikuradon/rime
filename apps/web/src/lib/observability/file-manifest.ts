// ページのスタックに残してよいファイル名の一覧（ビルドが生成する `/rime-obs-files.json`）。
// 一覧はビルドで確定した自アプリの JS の成果物のファイル名だけで、実行時に集めた URL（Resource Timing など）
// からは作らない。読めない・空・形が不正なら空の集合（fail-closed: すべてのフレームが固定の `page` になる）。

export const FILE_MANIFEST_PATH = "/rime-obs-files.json";
const MAX_BYTES = 262_144;
const MAX_FILES = 4096;
const TIMEOUT_MS = 3000;
const FILE_NAME = /^[A-Za-z0-9._-]{1,128}\.js$/u;
const EMPTY: ReadonlySet<string> = new Set();

/** 一覧の本文を読む。`{"v":1,"files":["…js", …]}` の形でなければ空。 */
export function parseFileManifest(text: string): ReadonlySet<string> {
  if (text.length > MAX_BYTES) return EMPTY;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return EMPTY;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return EMPTY;
  if (!("v" in value) || value.v !== 1 || !("files" in value) || !Array.isArray(value.files))
    return EMPTY;
  const files: unknown[] = value.files;
  if (files.length === 0 || files.length > MAX_FILES) return EMPTY;
  const names = new Set<string>();
  for (const name of files) {
    // 一つでも形が合わなければ、一覧全体を信用しない。
    if (typeof name !== "string" || !FILE_NAME.test(name)) return EMPTY;
    names.add(name);
  }
  return names;
}

/** 同一オリジンから一覧を取る。失敗はすべて空。Cookie は送らず、HTTP キャッシュも使わず、リダイレクトは追わない。 */
export async function loadFileManifest(
  fetchFn: typeof fetch = fetch,
): Promise<ReadonlySet<string>> {
  try {
    const response = await fetchFn(FILE_MANIFEST_PATH, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.ok ? parseFileManifest(await response.text()) : EMPTY;
  } catch {
    return EMPTY;
  }
}
