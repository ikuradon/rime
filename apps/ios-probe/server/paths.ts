// Request-target handling for the probe server. The path is normalised exactly once
// here, and the result is what authentication, routing and file selection all use, so
// two spellings of one file can never be treated differently.

import { posix } from "node:path";

export interface Target {
  /** Normalised absolute path, e.g. `/index.html` for `//./%69ndex.html`. */
  readonly path: string;
  readonly query: URLSearchParams;
}

/** Null for anything that is not a plain origin-form target with a decodable path. */
export function parseTarget(raw: string): Target | null {
  if (!raw.startsWith("/")) {
    return null;
  }
  const q = raw.indexOf("?");
  const rawPath = q === -1 ? raw : raw.slice(0, q);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const normal = posix.normalize(decoded);
  const hash = raw.indexOf("#");
  const search = q === -1 ? "" : raw.slice(q + 1, hash === -1 ? undefined : hash);
  return { path: normal === "/" ? "/index.html" : normal, query: new URLSearchParams(search) };
}

/** Only these hold nothing secret; everything else needs the token (default deny). */
export function isPublicPath(path: string): boolean {
  return /^\/icon-\d+\.png$/u.test(path) || /^\/assets\/[^/]+$/u.test(path);
}
