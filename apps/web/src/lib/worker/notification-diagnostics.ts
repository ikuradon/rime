import type { DiagnosticFields, WorkerDiagnostics } from "./diagnostics.ts";

type Notice = NonNullable<DiagnosticFields["notice"]>;

export function noticeKind(data: unknown, tag: unknown, nativeApproval: boolean): Notice {
  if (data !== null && typeof data === "object" && "reason" in data) {
    if (data.reason === "automatic") return "automatic";
    if (data.reason === "general") return "general";
    if (data.reason === "legacy") return tag === "rime-update" ? "update" : "general";
    if (data.reason === "update" || data.reason === "new-version") return "update";
    if (
      data.reason === "common" ||
      data.reason === "storage-unavailable" ||
      data.reason === "prior-pending" ||
      data.reason === "lookup-unavailable" ||
      data.reason === "no-slot"
    )
      return "temporary";
  }
  if (nativeApproval) return "approval";
  return typeof tag === "string" && tag.startsWith("rime-job:") ? "general" : "unknown";
}

export function notificationJob(tag: unknown): string | undefined {
  if (typeof tag !== "string") return undefined;
  return /^rime-job:[0-9a-f]{64}:([0-9a-f]{64})(?::temporary)?$/u.exec(tag)?.[1];
}

interface DiagnosticClients {
  matchAll(options: {
    type: "window";
    includeUncontrolled?: boolean;
  }): Promise<readonly { id: string }[]>;
}

/** This snapshot is independent of the enumeration used to deliver a hint or a click. */
export async function traceWindows(
  clients: DiagnosticClients,
  diagnostics: WorkerDiagnostics<"worker">,
  event: "push-windows" | "click-windows",
  attempt: string,
  fields: DiagnosticFields & { job?: string; instance?: string } = {},
): Promise<void> {
  const cutoff = Promise.withResolvers<null>();
  const timer = setTimeout(() => {
    cutoff.resolve(null);
  }, 250);
  try {
    const windows = await Promise.race([
      Promise.all([
        clients.matchAll({ type: "window" }),
        clients.matchAll({ type: "window", includeUncontrolled: true }),
      ]),
      cutoff.promise,
    ]);
    if (windows === null) {
      diagnostics.local(event, { ...fields, attempt, result: "timeout" });
      return;
    }
    const [controlled, all] = windows;
    const ids = new Set(controlled.map(({ id }) => id));
    diagnostics.local(event, {
      ...fields,
      attempt,
      controlled: controlled.length,
      uncontrolled: all.filter(({ id }) => !ids.has(id)).length,
    });
  } catch {
    diagnostics.local(event, { ...fields, attempt, result: "failed" });
  } finally {
    clearTimeout(timer);
  }
}
