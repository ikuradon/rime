// Renders the PNG icons and previews from docs/brand/*.svg.
// Needs `sharp`, which is deliberately not a repo dependency: run it through
// `just brand-icons`, which installs sharp into a temp dir (SHARP_DIR).
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const sharp = createRequire(resolve(process.env.SHARP_DIR, "x.js"))("sharp");
const brand = "docs/brand";
const svg = (n) => readFileSync(`${brand}/${n}.svg`);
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
for (const d of outDirs) mkdirSync(d, { recursive: true });
for (const [src, size, name] of targets) {
  const png = await render(svg(src), size).toBuffer();
  for (const d of outDirs) await sharp(png).toFile(`${d}/${name}`);
}
// Previews: 512 / 180 / 32 / 16 (small sizes use the small-size art) + maskable.
const sizes = [512, 180, 32, 16];
const comps = [];
let x = 40;
for (const s of sizes) {
  const src = s <= 32 ? "rime-icon-small" : "rime-icon";
  comps.push({
    input: await render(svg(src), s).toBuffer(),
    left: x,
    top: 40 + Math.round((512 - s) / 2),
  });
  x += s + 40;
}
await sharp({ create: { width: x, height: 592, background: "#dfe5ee", channels: 3 } })
  .composite(comps)
  .png()
  .toFile(`${brand}/preview.png`);
const ring = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><circle cx="256" cy="256" r="204.8" fill="none" stroke="#ff3b6b" stroke-width="3" stroke-dasharray="10 6"/></svg>`,
);
await render(svg("rime-icon-maskable"), 512)
  .composite([{ input: ring }])
  .toFile(`${brand}/preview-maskable.png`);
