// DOM rendering of probe results and the server log (text only, no innerHTML).

import type { LogEntry, ProbeResult } from "../shared/types.ts";

function stageLine(s: ProbeResult["stages"][number]): string {
  const extra = s.error ?? s.detail;
  return `${s.status.toUpperCase().padEnd(4)} ${s.name} (${s.ms.toFixed(1)} ms)${extra === null ? "" : ` – ${extra}`}`;
}

export function resultBlock(r: ProbeResult, heading: string): HTMLElement {
  const wrap = document.createElement("div");
  const h = document.createElement("div");
  h.textContent = heading;
  h.className = r.failedStage === null ? "ok" : "fail";
  const pre = document.createElement("pre");
  pre.textContent = [
    `push ${r.pushId} via ${r.source}; visibility: ${r.visibility}`,
    `total ${r.totalMs.toFixed(1)} ms; failed stage: ${r.failedStage ?? "none"}`,
    ...r.stages.map(stageLine),
  ].join("\n");
  wrap.append(h, pre);
  return wrap;
}

export function renderLog(logEl: HTMLElement, entries: readonly LogEntry[]): void {
  logEl.replaceChildren();
  const sentAt = new Map<string, number>();
  for (const e of entries) {
    if (e.kind === "push-sent" && e.pushId !== null) {
      sentAt.set(e.pushId, e.at);
    }
  }
  const ul = document.createElement("ul");
  for (const e of entries.toReversed().slice(0, 40)) {
    const li = document.createElement("li");
    const sent = e.pushId === null ? undefined : sentAt.get(e.pushId);
    const since =
      sent === undefined || e.kind === "push-sent"
        ? ""
        : ` (+${String(e.at - sent)} ms after send)`;
    li.textContent = `${new Date(e.at).toLocaleTimeString()} ${e.kind}: ${e.message}${since}`;
    li.className =
      e.kind === "push-failed" || (e.result !== null && e.result.failedStage !== null)
        ? "fail"
        : "ok";
    ul.append(li);
    if (e.result !== null && e.kind !== "push-sent") {
      li.append(resultBlock(e.result, "stages"));
    }
  }
  logEl.append(ul);
}
