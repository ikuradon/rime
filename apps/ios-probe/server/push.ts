// Sends one test push to ONE stored subscription.
//   pnpm --filter @rime/ios-probe push [--to <id|text>] [--lock locked|unlocked]
//                                      [--delay 10] [--no-wait]
// With several subscriptions `--to` is required (an id, or text from the user agent),
// so another device's answer can never pass for the target's. `--delay N` waits N
// seconds first (time to lock the phone). Unless `--no-wait`, the command waits up to
// 60 s for the Service Worker's result and prints it. With `--lock locked` it then asks
// you to confirm the phone really stayed locked until the result arrived, and logs the
// answer: the Service Worker cannot tell whether the screen is locked.

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { sendNotification, setVapidDetails, WebPushError } from "web-push";
import { STAGE_NAMES } from "../src/shared/types.ts";
import type { LogEntry, PushPayload, StageName } from "../src/shared/types.ts";
import { isAllowedEndpoint } from "./endpoint.ts";
import { err, out } from "./out.ts";
import { appendLog, loadSubscriptions, loadVapid, readLog } from "./store.ts";
import type { StoredSubscription } from "./store.ts";

const WAIT_MS = 60_000;
type Intent = "locked" | "unlocked" | "unspecified";

function option(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function parseDelay(args: readonly string[]): number {
  const seconds = Number(option(args, "--delay") ?? 0);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("--delay needs a number of seconds");
  }
  return seconds;
}

function parseIntent(args: readonly string[]): Intent {
  const v = option(args, "--lock") ?? "unspecified";
  if (v !== "locked" && v !== "unlocked" && v !== "unspecified") {
    throw new Error("--lock must be locked or unlocked");
  }
  return v;
}

function describeSub(s: StoredSubscription): string {
  return `  ${s.id}  ${new Date(s.subscribedAt).toISOString()}  ${s.userAgent}`;
}

/** Exactly one subscription, or an error that lists the choices. */
function pickTarget(
  subs: readonly StoredSubscription[],
  to: string | undefined,
): StoredSubscription {
  const matches =
    to === undefined
      ? subs
      : subs.filter((s) => s.id === to || s.userAgent.toLowerCase().includes(to.toLowerCase()));
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) {
    return only;
  }
  const why =
    matches.length === 0 ? "no subscription matches --to" : "pick one with --to <id|text>";
  throw new Error(`${why}; subscriptions:\n${subs.map((s) => describeSub(s)).join("\n")}`);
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

async function sendTo(sub: StoredSubscription, pushId: string, intent: Intent): Promise<boolean> {
  const payload: PushPayload = { pushId, sentAt: Date.now(), target: sub.id };
  const host = new URL(sub.endpoint).host;
  // Written before sending: the Service Worker can answer before the push service does,
  // and the server only accepts reports for ids already in the log.
  appendLog(
    {
      kind: "push-sent",
      pushId,
      target: sub.id,
      message: `to ${sub.id} via ${host}; intended condition: ${intent}; ${sub.userAgent}`,
      result: null,
    },
    payload.sentAt,
  );
  let res: Awaited<ReturnType<typeof sendNotification>>;
  try {
    res = await sendNotification(sub, JSON.stringify(payload), { TTL: 120, urgency: "high" });
  } catch (error: unknown) {
    const code = error instanceof WebPushError ? ` HTTP ${String(error.statusCode)}` : "";
    const reason = error instanceof Error ? error.message : String(error);
    tryLog({
      kind: "push-failed",
      pushId,
      target: sub.id,
      message: `${host}${code}: ${reason}`,
      result: null,
    });
    err(`push to ${host} failed${code}: ${reason}`);
    return false;
  }
  tryLog({
    kind: "push-accepted",
    pushId,
    target: sub.id,
    message: `accepted by ${host} (HTTP ${String(res.statusCode)})`,
    result: null,
  });
  return true;
}

/**
 * Logging after the push left must not turn a sent push into a "failed" one: if the log
 * cannot take the line (it is full), say so and carry on.
 */
function tryLog(entry: Omit<LogEntry, "at">): void {
  try {
    appendLog(entry);
  } catch (error: unknown) {
    err(
      `push was sent, but this line could not be logged: ${error instanceof Error ? error.message : String(error)}`,
    );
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

/** Asks whether the phone stayed locked; the answer goes into the log. */
async function confirmLocked(pushId: string, target: string, intent: Intent): Promise<void> {
  let message = `intended ${intent}; not confirmed (no terminal to ask)`;
  if (intent === "locked" && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(
      "Did the phone stay locked, untouched, until the result above appeared? [y/N] ",
    );
    rl.close();
    message = answer.trim().toLowerCase().startsWith("y")
      ? "owner confirmed: locked the whole time"
      : "owner did NOT confirm a continuous lock; do not count this run as a locked result";
  } else if (intent === "unlocked") {
    message = "intended unlocked";
  }
  appendLog({ kind: "manual-check", pushId, target, message, result: null });
  out(`manual check: ${message}`);
}

/** The furthest stage reported. Start beacons are separate requests and can arrive out of order. */
function furthestStage(entries: readonly LogEntry[]): StageName | null {
  const seen = entries.flatMap((e) => (e.stage === undefined ? [] : [e.stage]));
  return seen.toSorted((a, b) => STAGE_NAMES.indexOf(b) - STAGE_NAMES.indexOf(a))[0] ?? null;
}

function timeoutMessage(pushId: string): string {
  const entries = forPush(pushId);
  const stage = furthestStage(entries);
  // Any report from the Service Worker proves the push arrived; `received` alone may be lost.
  if (stage !== null || entries.some((e) => e.kind === "sw-received")) {
    const last =
      stage === null
        ? "no stage start was observed"
        : `last stage start observed by the server: ${stage} (it may have finished since; a start report can also be lost)`;
    return `the Service Worker got the push but no result arrived within 60 s; ${last}`;
  }
  return "no sw-received within 60 s: either the push was not delivered (still queued, subscription expired, notifications off) or the Service Worker could not reach the server (tunnel down, wrong token)";
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const delay = parseDelay(args);
  const intent = parseIntent(args);
  const all = loadSubscriptions();
  if (all.length === 0) {
    err("no subscriptions yet: open the page on the device and subscribe first");
    return 1;
  }
  const target = pickTarget(all, option(args, "--to"));
  if (!isAllowedEndpoint(target.endpoint)) {
    err(`refusing to send: ${target.id} has an endpoint that is not a known push service`);
    return 1;
  }
  const vapid = loadVapid();
  // The subject only has to look like a contact URL; push services do not check it.
  const subject = process.env["RIME_PROBE_VAPID_SUBJECT"] ?? "mailto:probe@example.com";
  setVapidDetails(subject, vapid.publicKey, vapid.privateKey);

  await countdown(delay);
  const pushId = randomUUID().slice(0, 8);
  const delivered = await sendTo(target, pushId, intent);
  out(`push ${pushId} to ${target.id}: ${delivered ? "accepted by the push service" : "failed"}`);
  if (args.includes("--no-wait") || !delivered) {
    return delivered ? 0 : 1;
  }

  const done = await waitForResult(pushId, Date.now() + WAIT_MS);
  if (done === null) {
    out(timeoutMessage(pushId));
    return 4;
  }
  const code = printResult(pushId, done);
  await confirmLocked(pushId, target.id, intent);
  return code;
}

process.exitCode = await main().catch((error: unknown) => {
  err(error instanceof Error ? error.message : String(error));
  return 2;
});
