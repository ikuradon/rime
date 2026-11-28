export const probeEnabled = import.meta.env["VITE_RIME_NOTIFICATION_PROBE"] === "1";
export const probePath = "/diagnostics?tap=1";

export function probeTarget(url: unknown, origin: string): URL | null {
  return probeEnabled && url === probePath ? new URL(probePath, origin) : null;
}
