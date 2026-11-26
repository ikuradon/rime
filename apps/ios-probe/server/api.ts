// The /api/* handlers. main.ts has already checked the access token.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { LogEntry, ReportBody } from "../src/shared/types.ts";
import { out } from "./out.ts";
import {
  appendLog,
  loadVapid,
  LogFullError,
  readLog,
  saveSubscription,
  subscriptionId,
} from "./store.ts";
import { parseReport, parseSubscribe } from "./validate.ts";

const MAX_BODY = 64 * 1024;

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) {
      throw new TypeError("unexpected body chunk");
    }
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new Error("body too large");
    }
    chunks.push(chunk);
  }
  const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return v;
}

function record(entry: Omit<LogEntry, "at">): void {
  const full = appendLog(entry);
  out(`${new Date(full.at).toISOString()} ${full.kind}: ${full.message}`);
}

async function subscribe(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = parseSubscribe(await readJson(req));
  if (body === null) {
    json(res, 400, { error: "bad subscription (unknown push service host?)" });
    return;
  }
  const { endpoint } = body.subscription;
  const id = subscriptionId(endpoint);
  saveSubscription({
    ...body.subscription,
    id,
    userAgent: body.userAgent,
    subscribedAt: Date.now(),
  });
  record({
    kind: "subscribed",
    pushId: null,
    target: id,
    message: `subscription ${id} via ${new URL(endpoint).host}; ${body.userAgent}`,
    result: null,
  });
  json(res, 200, { ok: true, id });
}

/** Only pushes the CLI issued (and only for page runs, ids the page made up) are accepted. */
function checkIssued(body: ReportBody): { target: string | null } | string {
  const pushId = body.event === "result" ? body.result.pushId : body.pushId;
  const log = readLog();
  if (body.event === "result" && body.result.source === "page") {
    return pushId.startsWith("page-") ? { target: null } : "page results must use a page- id";
  }
  const sent = log.find((e) => e.kind === "push-sent" && e.pushId === pushId);
  if (sent === undefined) {
    return "unknown push id";
  }
  if (
    body.event === "result" &&
    !body.late &&
    log.some((e) => e.kind === "result" && e.pushId === pushId)
  ) {
    return "result already recorded for this push";
  }
  return { target: sent.target };
}

function entryFor(body: ReportBody, target: string | null): Omit<LogEntry, "at"> {
  if (body.event === "received") {
    return {
      kind: "sw-received",
      pushId: body.pushId,
      target,
      message: `Service Worker got push ${body.pushId}`,
      result: null,
    };
  }
  if (body.event === "stage") {
    return {
      kind: "sw-stage",
      pushId: body.pushId,
      target,
      stage: body.stage,
      message: `started ${body.stage}`,
      result: null,
    };
  }
  const { result } = body;
  return {
    kind: body.late ? "result-late" : "result",
    pushId: result.pushId,
    target,
    message:
      result.failedStage === null
        ? `${result.source}: all stages ok in ${result.totalMs.toFixed(1)} ms`
        : `${result.source}: failed at ${result.failedStage}`,
    result,
  };
}

async function report(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = parseReport(await readJson(req));
  if (body === null) {
    json(res, 400, { error: "bad report" });
    return;
  }
  const checked = checkIssued(body);
  if (typeof checked === "string") {
    json(res, 409, { error: checked });
    return;
  }
  record(entryFor(body, checked.target));
  json(res, 200, { ok: true });
}

export async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  try {
    await route(req, res, path);
  } catch (error: unknown) {
    if (!(error instanceof LogFullError)) {
      throw error;
    }
    json(res, 507, { error: error.message });
  }
}

async function route(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (req.method === "GET" && path === "/api/config") {
    json(res, 200, { vapidPublicKey: loadVapid().publicKey });
  } else if (req.method === "GET" && path === "/api/log") {
    json(res, 200, readLog().slice(-200));
  } else if (req.method === "POST" && path === "/api/subscribe") {
    await subscribe(req, res);
  } else if (req.method === "POST" && path === "/api/report") {
    await report(req, res);
  } else {
    json(res, 404, { error: "not found" });
  }
}
