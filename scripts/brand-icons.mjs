// Renders the PNG icons and previews from docs/brand/*.svg.
// Needs `sharp`, which is deliberately not a repo dependency: run it through
// `just brand-icons`, which installs a pinned sharp into a temp dir (SHARP_DIR).
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The few sharp APIs used here.
 * @typedef {{
 *   resize: (w: number, h: number) => Pipeline,
 *   png: (o?: { compressionLevel: number }) => Pipeline,
 *   composite: (c: { input: Buffer, left?: number, top?: number }[]) => Pipeline,
 *   toBuffer: () => Promise<Buffer>,
 *   toFile: (path: string) => Promise<unknown>,
 * }} Pipeline
 * @typedef {(
 *   input: Buffer | { create: { width: number, height: number, background: string, channels: number } },
 *   o?: { density: number },
 * ) => Pipeline} Sharp
 */

const sharpDir = process.env.SHARP_DIR;
if (sharpDir === undefined || sharpDir === "") {
  throw new Error("SHARP_DIR is not set; run this through `just brand-icons`");
}
const requireFromSharpDir = createRequire(resolve(sharpDir, "x.js"));
// sharp ships its own types, which this script cannot resolve from the temp dir.
/** @type {Sharp} */
// oxlint-disable-next-line typescript/no-unsafe-assignment
const sharp = requireFromSharpDir("sharp");

const brand = "docs/brand";
/** @param {string} name */
const svg = (name) => readFileSync(`${brand}/${name}.svg`);
/**
 * @param {Buffer} buf
 * @param {number} size
 */
const render = (buf, size) =>
  sharp(buf, { density: (72 * size) / 512 })
    .resize(size, size)
    .png({ compressionLevel: 9 });

const targets = [
  ["rime-icon", 512, "icon-512.png"],
  ["rime-icon", 192, "icon-192.png"],
  ["rime-icon", 180, "apple-touch-icon.png"],
  ["rime-icon-maskable", 512, "icon-maskable-512.png"],
  ["rime-icon-small", 32, "favicon-32.png"],
];
const outDirs = ["apps/web/static", "apps/lp/static"];
for (const d of outDirs) {
  mkdirSync(d, { recursive: true });
}

await Promise.all(
  targets.map(async ([src, size, name]) => {
    const png = await render(svg(String(src)), Number(size)).toBuffer();
    await Promise.all(outDirs.map((d) => sharp(png).toFile(`${d}/${String(name)}`)));
  }),
);

// Previews: 512 / 180 / 32 / 16 (small sizes use the small-size art) + maskable.
const sizes = [512, 180, 32, 16];
const gap = 40;
const lefts = sizes.map((_, i) => gap + sizes.slice(0, i).reduce((sum, s) => sum + s + gap, 0));
const comps = await Promise.all(
  sizes.map(async (s, i) => ({
    input: await render(svg(s <= 32 ? "rime-icon-small" : "rime-icon"), s).toBuffer(),
    left: lefts[i],
    top: gap + Math.round((512 - s) / 2),
  })),
);
const width = gap + sizes.reduce((sum, s) => sum + s + gap, 0);
const ring = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><circle cx="256" cy="256" r="204.8" fill="none" stroke="#ff3b6b" stroke-width="3" stroke-dasharray="10 6"/></svg>`,
);
await Promise.all([
  sharp({ create: { width, height: 592, background: "#dfe5ee", channels: 3 } })
    .composite(comps)
    .png()
    .toFile(`${brand}/preview.png`),
  render(svg("rime-icon-maskable"), 512)
    .composite([{ input: ring }])
    .toFile(`${brand}/preview-maskable.png`),
]);
