import { ApiFailure } from "../api/error.ts";
import type { DiagnosticFields, WorkerDiagnostics } from "../worker/diagnostics.ts";
import { parseConfirmQuery } from "./confirm-contract.ts";

export function landingRoute(pathname: string): NonNullable<DiagnosticFields["route"]> {
  if (pathname === "/") return "home";
  return pathname === "/connect" ? "connect" : "other";
}

export function confirmationJob(target: URL): string | undefined {
  return target.pathname === "/confirm" ? parseConfirmQuery(target.searchParams)?.jobId : undefined;
}

export function outcomeHttp(error: unknown): NonNullable<DiagnosticFields["http"]> {
  const status = error instanceof ApiFailure ? error.status : undefined;
  if (status === undefined) return "unknown";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  return status >= 500 && status < 600 ? "5xx" : "unknown";
}

export async function measureConfirmationRead<T>(
  diagnostics: WorkerDiagnostics,
  job: string,
  step: "mailbox" | "ledger",
  read: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  const attempt = crypto.randomUUID();
  diagnostics.local(`confirmation-${step}-started`, { job, attempt });
  let result: "ok" | "failed" = "failed";
  try {
    const value = await read();
    result = "ok";
    return value;
  } finally {
    diagnostics.local(`confirmation-${step}`, {
      job,
      attempt,
      result,
      durationMs: Math.round(performance.now() - start),
    });
  }
}
