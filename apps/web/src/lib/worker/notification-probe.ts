export const probePath = "/diagnostics?tap=1";

export function probeTarget(url: unknown, origin: string): URL | null {
  return url === probePath ? new URL(probePath, origin) : null;
}
