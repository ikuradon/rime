// Sends one test push to every stored subscription.
//   pnpm --filter @rime/ios-probe push [--delay 10] [--no-wait]
// `--delay N` waits N seconds first (time to lock the phone); unless `--no-wait`, the
// command then waits up to 60 s for the Service Worker's result and prints it.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { sendNotification, setVapidDetails, WebPushError } from "web-push";
import type { LogEntry, PushPayload } from "../src/shared/types.ts";
import { err, out } from "./out.ts";
import { appendLog, loadSubscriptions, loadVapid, readLog } from "./store.ts";
import type { StoredSubscription } from "./store.ts";

const WAIT_MS = 60_000;

function parseDelay(args: readonly string[]): number {
  const i = args.indexOf("--delay");
  const seconds = i === -1 ? 0 : Number(args[i + 1]);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("--delay needs a number of seconds");
  }
  return seconds;
}

async function countdown(seconds: number): Promise<void> {
  if (seconds <= 0) {
    return;
  }
  process.stdout.write(`\rsending in ${String(seconds)} s (lock the phone now)…   `);
  await sleep(1000);
  await countdown(seconds - 1);
  if (seconds === 1) {
    process.stdout.write("\n");
  }
}

async function sendTo(sub: StoredSubscription, pushId: string): Promise<boolean> {
  const payload: PushPayload = { pushId, sentAt: Date.now() };
  const host = new URL(sub.endpoint).host;
  try {
    const res = await sendNotification(sub, JSON.stringify(payload), { TTL: 120, urgency: "high" });
    appendLog(
      {
        kind: "push-sent",
        pushId,
        message: `accepted by ${host} (HTTP ${String(res.statusCode)})`,
        result: null,
      },
      payload.sentAt,
    );
    return true;
  } catch (error: unknown) {
    const code = error instanceof WebPushError ? ` HTTP ${String(error.statusCode)}` : "";
    const reason = error instanceof Error ? error.message : String(error);
    appendLog(
      { kind: "push-failed", pushId, message: `${host}${code}: ${reason}`, result: null },
      payload.sentAt,
    );
    err(`push to ${host} failed${code}: ${reason}`);
    return false;
  }
}

function forPush(pushId: string): LogEntry[] {
  return readLog().filter((e) => e.pushId === pushId);
}

async function waitForResult(pushId: string, deadline: number): Promise<LogEntry | null> {
  const done = forPush(pushId).find((e) => e.kind === "result");
  if (done !== undefined) {
    return done;
  }
  if (Date.now() >= deadline) {
    return null;
  }
  await sleep(500);
  return waitForResult(pushId, deadline);
}

function printResult(pushId: string, done: LogEntry): number {
  for (const e of forPush(pushId)) {
    out(`${new Date(e.at).toISOString()} ${e.kind}: ${e.message}`);
  }
  for (const s of done.result?.stages ?? []) {
    out(`  ${s.status.padEnd(4)} ${s.name} ${s.ms.toFixed(1)} ms ${s.error ?? s.detail ?? ""}`);
  }
  return done.result?.failedStage === null ? 0 : 3;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const delay = parseDelay(args);
  const subs = loadSubscriptions();
  if (subs.length === 0) {
    err("no subscriptions yet: open the page on the device and subscribe first");
    return 1;
  }
  const vapid = loadVapid();
  // The subject only has to look like a contact URL; push services do not check it.
  const subject = process.env["RIME_PROBE_VAPID_SUBJECT"] ?? "mailto:probe@example.com";
  setVapidDetails(subject, vapid.publicKey, vapid.privateKey);

  await countdown(delay);
  const pushId = randomUUID().slice(0, 8);
  const sent = await Promise.all(subs.map((sub) => sendTo(sub, pushId)));
  const delivered = sent.filter(Boolean).length;
  out(`push ${pushId}: ${String(delivered)}/${String(subs.length)} accepted by the push service`);
  if (args.includes("--no-wait") || delivered === 0) {
    return delivered === 0 ? 1 : 0;
  }

  const done = await waitForResult(pushId, Date.now() + WAIT_MS);
  if (done !== null) {
    return printResult(pushId, done);
  }
  out(
    forPush(pushId).some((e) => e.kind === "sw-received")
      ? "the Service Worker got the push but no result arrived within 60 s"
      : "no sign of the Service Worker within 60 s (the push may still be queued)",
  );
  return 4;
}

process.exitCode = await main().catch((error: unknown) => {
  err(error instanceof Error ? error.message : String(error));
  return 2;
});
