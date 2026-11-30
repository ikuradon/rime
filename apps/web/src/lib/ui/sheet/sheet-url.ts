/**
 * シートの URL（docs/ui-sheets.md 3.1）。シートはページの問い合わせ `sheet=<種類>` と、対象を持つシートだけの
 * 引数（`d=`・`c=` など）で表す。ページのほかの問い合わせとハッシュはそのまま残す。秘密やそれに近い入力は入れない
 * （引数は、種類ごとに決めた名前と形だけを読む）。
 */

export interface SheetKind {
  /** 対象の引数の名前と形（例: `{ d: /^[0-9a-f]{16}$/u }`）。 */
  params?: Readonly<Record<string, RegExp>>;
}

export type SheetKinds = Readonly<Record<string, SheetKind>>;

export interface SheetTarget {
  kind: string;
  params: Readonly<Record<string, string>>;
}

/** 定義していない種類・引数・形のシートを URL に書こうとした（3.1 の「入れないもの」を守る）。 */
export class SheetUrlError extends Error {
  constructor() {
    super("sheet target is not defined for this page");
    this.name = "SheetUrlError";
  }
}

/** 種類が表にあり、引数がその種類の名前と形にちょうど合う。 */
export function validTarget(kinds: SheetKinds, target: SheetTarget): boolean {
  const spec = Object.hasOwn(kinds, target.kind) ? kinds[target.kind] : undefined;
  if (spec === undefined) return false;
  const shapes = spec.params ?? {};
  const names = Object.keys(target.params);
  return (
    names.length === Object.keys(shapes).length &&
    names.every((name) => {
      const shape = Object.hasOwn(shapes, name) ? shapes[name] : undefined;
      const value = target.params[name];
      return shape !== undefined && value !== undefined && shape.test(value);
    })
  );
}

/** `null`: `sheet=` が無い。`"invalid"`: このページで開けない種類、または引数の形が違う。 */
export function sheetFromUrl(url: URL, kinds: SheetKinds): SheetTarget | "invalid" | null {
  const kind = url.searchParams.get("sheet");
  if (kind === null) return null;
  const spec = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  if (spec === undefined || url.searchParams.getAll("sheet").length !== 1) return "invalid";
  const params: Record<string, string> = {};
  for (const [name, shape] of Object.entries(spec.params ?? {})) {
    const values = url.searchParams.getAll(name);
    const [value] = values;
    if (values.length !== 1 || value === undefined || !shape.test(value)) return "invalid";
    params[name] = value;
  }
  return { kind, params };
}

/** `sheet=` と、どの種類の引数も外した URL。 */
export function withoutSheet(url: URL, kinds: SheetKinds): URL {
  const next = new URL(url);
  next.searchParams.delete("sheet");
  for (const spec of Object.values(kinds)) {
    for (const name of Object.keys(spec.params ?? {})) next.searchParams.delete(name);
  }
  return next;
}

/** 書く前に `validTarget` で確かめ、合わなければ `SheetUrlError`（URL にも履歴にも書かない）。 */
export function withSheet(url: URL, kinds: SheetKinds, target: SheetTarget): URL {
  if (!validTarget(kinds, target)) throw new SheetUrlError();
  const next = withoutSheet(url, kinds);
  next.searchParams.set("sheet", target.kind);
  for (const [name, value] of Object.entries(target.params)) next.searchParams.set(name, value);
  return next;
}

export function sameTarget(a: SheetTarget, b: SheetTarget): boolean {
  const keys = Object.keys(a.params);
  return (
    a.kind === b.kind &&
    keys.length === Object.keys(b.params).length &&
    keys.every((key) => a.params[key] === b.params[key])
  );
}
