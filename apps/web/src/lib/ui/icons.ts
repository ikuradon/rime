/** 画面で使うアイコン（24x24 の線画）。要素の並びとして持ち、HTML 文字列は使わない。外部の画像・フォントも使わない。 */
export interface Shape {
  tag: "path" | "rect" | "circle";
  attrs: Record<string, string>;
}

function shapes(...list: Shape[]): readonly Shape[] {
  return list;
}

export const ICONS = {
  home: shapes({
    tag: "path",
    attrs: { d: "M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" },
  }),
  apps: shapes(
    { tag: "rect", attrs: { x: "4", y: "4", width: "6.5", height: "6.5", rx: "2" } },
    { tag: "rect", attrs: { x: "13.5", y: "4", width: "6.5", height: "6.5", rx: "2" } },
    { tag: "rect", attrs: { x: "4", y: "13.5", width: "6.5", height: "6.5", rx: "2" } },
    { tag: "rect", attrs: { x: "13.5", y: "13.5", width: "6.5", height: "6.5", rx: "2" } },
  ),
  clock: shapes(
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M12 7v5l3 2" } },
  ),
  phone: shapes(
    { tag: "rect", attrs: { x: "7", y: "2.5", width: "10", height: "19", rx: "2.5" } },
    { tag: "path", attrs: { d: "M11 18h2" } },
  ),
  gear: shapes(
    { tag: "path", attrs: { d: "M4 7h9M17 7h3M4 17h3M11 17h9" } },
    { tag: "circle", attrs: { cx: "15", cy: "7", r: "2" } },
    { tag: "circle", attrs: { cx: "9", cy: "17", r: "2" } },
  ),
  bell: shapes(
    { tag: "path", attrs: { d: "M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z" } },
    { tag: "path", attrs: { d: "M10 21h4" } },
  ),
  warn: shapes(
    { tag: "path", attrs: { d: "M12 3.5l10 17.5H2z" } },
    { tag: "path", attrs: { d: "M12 10v5M12 18v.4" } },
  ),
  check: shapes({ tag: "path", attrs: { d: "M5 12.5l4.5 4.5L19 7.5" } }),
  lock: shapes(
    { tag: "rect", attrs: { x: "5", y: "11", width: "14", height: "10", rx: "2.5" } },
    { tag: "path", attrs: { d: "M8 11V8a4 4 0 0 1 8 0v3" } },
  ),
  key: shapes(
    { tag: "circle", attrs: { cx: "8", cy: "15", r: "4" } },
    { tag: "path", attrs: { d: "M11 12l9-9M16 7l3 3" } },
  ),
  qr: shapes(
    { tag: "rect", attrs: { x: "4", y: "4", width: "6", height: "6", rx: "1" } },
    { tag: "rect", attrs: { x: "14", y: "4", width: "6", height: "6", rx: "1" } },
    { tag: "rect", attrs: { x: "4", y: "14", width: "6", height: "6", rx: "1" } },
    { tag: "path", attrs: { d: "M14 14h3v3M20 14v.1M14 20h3M20 17v3" } },
  ),
  camera: shapes(
    { tag: "path", attrs: { d: "M4 8h3l2-3h6l2 3h3v11H4z" } },
    { tag: "circle", attrs: { cx: "12", cy: "13", r: "3.5" } },
  ),
  copy: shapes(
    { tag: "rect", attrs: { x: "9", y: "9", width: "11", height: "11", rx: "2.5" } },
    { tag: "path", attrs: { d: "M5 15V6a2 2 0 0 1 2-2h9" } },
  ),
  info: shapes(
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M12 11v6M12 7.5v.5" } },
  ),
  plus: shapes({ tag: "path", attrs: { d: "M12 5v14M5 12h14" } }),
  shield: shapes({ tag: "path", attrs: { d: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" } }),
  chat: shapes({ tag: "path", attrs: { d: "M4 5h16v11H9l-5 4z" } }),
  heart: shapes({
    tag: "path",
    attrs: { d: "M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.500-7 10-7 10z" },
  }),
  note: shapes(
    { tag: "path", attrs: { d: "M5 4h14v16H5z" } },
    { tag: "path", attrs: { d: "M8 9h8M8 13h8M8 17h5" } },
  ),
  unlink: shapes(
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
    { tag: "path", attrs: { d: "M8 8l8 8" } },
  ),
  user: shapes(
    { tag: "circle", attrs: { cx: "12", cy: "8", r: "4" } },
    { tag: "path", attrs: { d: "M4 21c0-4 4-6 8-6s8 2 8 6" } },
  ),
  tool: shapes({ tag: "path", attrs: { d: "M14 6a4 4 0 0 0 5 5l-9 9a2.1 2.1 0 0 1-3-3l9-9z" } }),
  link: shapes({
    tag: "path",
    attrs: {
      d: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
    },
  }),
  chev: shapes({ tag: "path", attrs: { d: "M9 6l6 6-6 6" } }),
  x: shapes({ tag: "path", attrs: { d: "M6 6l12 12M18 6L6 18" } }),
  hourglass: shapes({
    tag: "path",
    attrs: { d: "M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9" },
  }),
  refresh: shapes({ tag: "path", attrs: { d: "M20 11a8 8 0 1 0-2 6M20 5v6h-6" } }),
  laptop: shapes(
    { tag: "rect", attrs: { x: "5", y: "5", width: "14", height: "10", rx: "2" } },
    { tag: "path", attrs: { d: "M3 19h18" } },
  ),
  pulse: shapes({ tag: "path", attrs: { d: "M3 12h4l2-6 4 12 2-6h6" } }),
  swap: shapes({ tag: "path", attrs: { d: "M4 8h14l-3-3M20 16H6l3 3" } }),
  share: shapes({
    tag: "path",
    attrs: {
      d: "M12 15V3M8 7l4-4 4 4M7 11H6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1",
    },
  }),
  plussq: shapes(
    { tag: "rect", attrs: { x: "4", y: "4", width: "16", height: "16", rx: "4" } },
    { tag: "path", attrs: { d: "M12 8v8M8 12h8" } },
  ),
} as const;
export type IconName = keyof typeof ICONS;
