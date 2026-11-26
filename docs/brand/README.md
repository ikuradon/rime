# Rime brand icon

The icon is a frost crystal split down the middle: two halves (ice blue and
periwinkle) that only make a whole crystal together, like the 2-of-2 key
shares. Navy `#0B1530` square background, no rounded corners (iOS rounds them).

## Source SVGs (hand-written, 512×512, paths only)

| File                     | Use                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rime-icon.svg`          | Master. Used for the 512, 192 and 180 PNGs.                                                                                                              |
| `rime-icon-small.svg`    | Simplified (thicker strokes, fewer branches, wider gap) so it still reads as a split crystal at 16–32px. Used as `favicon.svg` and for `favicon-32.png`. |
| `rime-icon-maskable.svg` | Master scaled to 90% so all of the art sits inside the central 80% circle (maskable safe zone).                                                          |

## Generated files

`just brand-icons` renders, into both `apps/web/static` and `apps/lp/static`:
`apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`,
`icon-maskable-512.png`, `favicon-32.png`. It also writes `preview.png`
(512/180/32/16) and `preview-maskable.png` (safe-zone circle overlaid) here.

`favicon.svg` in both apps' `static` is a copy of `rime-icon-small.svg`; copy it
by hand after editing that file. There is no `favicon.ico`: every current
browser takes the SVG or the 32px PNG.

## How it is rendered

`scripts/brand-icons.mjs` uses [sharp](https://sharp.pixelplumbing.com/). It is
not a repo dependency: the just recipe installs it into a temporary directory
(needs Node and npm; pinned to sharp 0.35.5, scripts disabled) and removes it afterwards, also on failure. Any SVG renderer works too, e.g.
`rsvg-convert -w 180 -h 180 docs/brand/rime-icon.svg -o apple-touch-icon.png`.
