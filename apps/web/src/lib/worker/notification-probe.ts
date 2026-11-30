import { PUSH_PROBE_VARIANTS, type PushMessage } from "@rime/api-types";
import {
  type Connection,
  type DiagnosticProbeVariant,
  F2_PROBE_DELAYS_MS,
  f2ProbeVariant,
  isAnchorProbe,
  isF2ProbeVariant,
  probeReservationId,
  type F2ProbeVariant,
} from "../storage/index.ts";
import type { DiagnosticEventFor, WorkerDiagnostics } from "./diagnostics.ts";
import { jobTag, NOTICE_SHARED_JOB } from "./notice.ts";

export const probePath = "/diagnostics?tap=1";

export function probeTarget(url: unknown, origin: string): URL | null {
  return url === probePath ? new URL(probePath, origin) : null;
}

type WireProbe = Extract<PushMessage, { type: "notification_probe" }>;
type Probe = Omit<WireProbe, "variant"> & { variant: DiagnosticProbeVariant };
type CountEvent = "probe-count-shown" | "probe-count-closed" | "probe-count-end";
/** A page trace accepts only the page's probe events; a SW trace accepts every event. */
type ProbeTrace<Mode extends "page" | "worker" = "page"> = (
  event: DiagnosticEventFor<Mode>,
  count?: number,
) => void;
/** Showing and closing run from both the page and the SW. */
type RunTrace = (
  event:
    | "probe-showing"
    | "probe-shown"
    | "probe-show-failed"
    | "probe-close"
    | "probe-close-missing"
    | "probe-close-failed"
    | CountEvent,
  count?: number,
) => void;
type ProbeRegistration = Pick<ServiceWorkerRegistration, "showNotification"> & {
  getNotifications(
    filter?: GetNotificationOptions,
  ): Promise<readonly Pick<Notification, "title" | "close">[]>;
};
type ProbeOptions = NotificationOptions & { navigate?: string; renotify?: boolean };
type Step =
  | { show: (probe: Probe, origin: string) => ProbeOptions | null }
  | { delay: number }
  | { close: true };

const baseline = { show: () => null };
const replacement = { show: (probe: Probe) => ({ tag: `rime-probe:${probe.reservation_id}` }) };
const approval = {
  show: (probe: Probe) => ({
    body: "試験",
    tag: `rime-probe:${probe.reservation_id}`,
    requireInteraction: true,
    renotify: false,
    data: { url: probePath, approvalFence: 1, instance: probe.reservation_id, shownAt: Date.now() },
  }),
};
const navigable = {
  show: (probe: Probe, origin: string) => ({ navigate: probeNavigation(probe, origin) }),
};

const probeVariants: Record<Exclude<Probe["variant"], F2ProbeVariant>, readonly Step[]> = {
  v0: [baseline],
  v1: [{ show: () => ({ requireInteraction: true }) }],
  v2: [replacement, replacement],
  v3: [baseline, { close: true }, replacement],
  v4: [approval],
  v5_1: [{ delay: 1000 }, baseline],
  v5_3: [{ delay: 3000 }, baseline],
  v5_5: [{ delay: 5000 }, baseline],
  v6: [navigable],
  v6a: [navigable],
  v7: [navigable],
  v8: [approval],
};

const titlePrefix = "Rime 試験通知";

export function wireProbeVariant(variant: Probe["variant"]): WireProbe["variant"] {
  if (variant === "v6a") return "v6";
  return isF2ProbeVariant(variant) ? "v3" : variant;
}

export async function localProbeVariant(
  db: Connection,
  { variant, reservation_id }: Pick<WireProbe, "variant" | "reservation_id">,
): Promise<Probe["variant"]> {
  if (variant === "v6" && (await isAnchorProbe(db, reservation_id))) return "v6a";
  if (variant === "v3") return (await f2ProbeVariant(db, reservation_id)) ?? variant;
  return variant;
}

export function parseProbe(data: unknown): WireProbe | null {
  if (
    data === null ||
    typeof data !== "object" ||
    !("type" in data) ||
    data.type !== "notification_probe" ||
    !("variant" in data) ||
    !("reservation_id" in data) ||
    typeof data.reservation_id !== "string" ||
    !probeReservationId.test(data.reservation_id)
  )
    return null;
  const variant = PUSH_PROBE_VARIANTS.find((entry) => entry === data.variant);
  return variant === undefined
    ? null
    : { type: "notification_probe", variant, reservation_id: data.reservation_id };
}

export function probeFromTitle(title: unknown): Probe | null {
  if (typeof title !== "string") return null;
  const [prefix, variant, reservation_id, extra] = title.split(" / ");
  if (prefix !== titlePrefix || extra !== undefined) return null;
  const local = variant === "v6a" || isF2ProbeVariant(variant) ? variant : undefined;
  const probe = parseProbe({
    type: "notification_probe",
    variant: local === undefined ? variant : wireProbeVariant(local),
    reservation_id,
  });
  return probe !== null && local !== undefined ? { ...probe, variant: local } : probe;
}

export function probeNavigation(probe: Probe, origin: string): string {
  if (probe.variant === "v6a") return new URL(`/#probe=${probe.reservation_id}`, origin).href;
  return new URL(`${probePath}&variant=${probe.variant}&probe=${probe.reservation_id}`, origin)
    .href;
}

export function probeFromFragment(url: URL, origin: string): string | null {
  if (
    url.origin !== origin ||
    url.pathname !== "/" ||
    url.search !== "" ||
    !url.hash.startsWith("#probe=")
  )
    return null;
  const id = url.hash.slice("#probe=".length);
  return probeReservationId.test(id) ? id : null;
}

export function declarativeProbe(notification: unknown, origin: string): WireProbe | null {
  if (
    notification === null ||
    typeof notification !== "object" ||
    !("title" in notification) ||
    !("navigate" in notification)
  )
    return null;
  const probe = probeFromTitle(notification.title);
  return probe?.variant === "v7" && notification.navigate === probeNavigation(probe, origin)
    ? { ...probe, variant: "v7" }
    : null;
}

export function declarativeProbePayload(payload: unknown, origin: string): WireProbe | null {
  return payload !== null &&
    typeof payload === "object" &&
    "web_push" in payload &&
    payload.web_push === 8030 &&
    "mutable" in payload &&
    payload.mutable === true &&
    "notification" in payload
    ? declarativeProbe(payload.notification, origin)
    : null;
}

export function probeTrace<Mode extends "page" | "worker">(
  diagnostics: WorkerDiagnostics<Mode>,
  probe: Probe,
): ProbeTrace<Mode> {
  return (event, count) => {
    diagnostics.local(event, {
      attempt: probe.reservation_id,
      probeVariant: probe.variant,
      ...(count === undefined ? {} : { count }),
    });
  };
}

async function closeProbe(
  registration: ProbeRegistration,
  title: string,
  trace: RunTrace,
  filter?: GetNotificationOptions,
) {
  try {
    const previous = (await registration.getNotifications(filter)).find(
      (notification) => notification.title === title,
    );
    previous?.close();
    trace(previous === undefined ? "probe-close-missing" : "probe-close");
  } catch {
    trace("probe-close-failed");
  }
}

async function showProbe(
  registration: ProbeRegistration,
  title: string,
  options: ProbeOptions | null,
  trace: RunTrace,
) {
  trace("probe-showing");
  try {
    await (options === null
      ? registration.showNotification(title)
      : registration.showNotification(title, options));
    trace("probe-shown");
  } catch {
    trace("probe-show-failed");
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runF2(
  registration: ProbeRegistration,
  title: string,
  id: string,
  variant: F2ProbeVariant,
  trace: RunTrace,
): Promise<void> {
  const tag = jobTag("0".repeat(64), id.replaceAll("-", "").padEnd(64, "0"));
  const filter = { tag };
  const count = async (event: CountEvent) => {
    const notices = await registration.getNotifications(filter).catch(() => null);
    trace(event, notices?.length);
  };
  await showProbe(
    registration,
    title,
    { tag, body: NOTICE_SHARED_JOB, requireInteraction: false, renotify: false },
    trace,
  );
  // Sample the time from general display to close. In production it depends on the outcome and notice lookups.
  await Promise.all([wait(F2_PROBE_DELAYS_MS[variant]), count("probe-count-shown")]);
  await closeProbe(registration, title, trace, filter);
  await count("probe-count-closed");
  // Let a delayed close settle before sampling again, without attempting an approval display.
  await wait(500);
  await count("probe-count-end");
}

export async function runProbe(
  registration: ProbeRegistration,
  probe: Probe,
  origin: string,
  trace: RunTrace,
): Promise<void> {
  // The title keeps correlation across SW restarts without introducing data or a tag in V0.
  const title = `${titlePrefix} / ${probe.variant} / ${probe.reservation_id}`;
  if (isF2ProbeVariant(probe.variant)) {
    await runF2(registration, title, probe.reservation_id, probe.variant, trace);
    return;
  }
  // oxlint-disable eslint/no-await-in-loop -- The experiment measures ordered display operations.
  for (const step of probeVariants[probe.variant]) {
    if ("delay" in step) {
      await wait(step.delay);
    } else if ("close" in step) {
      await closeProbe(registration, title, trace);
    } else {
      await showProbe(registration, title, step.show(probe, origin), trace);
    }
  }
  // oxlint-enable eslint/no-await-in-loop
}
