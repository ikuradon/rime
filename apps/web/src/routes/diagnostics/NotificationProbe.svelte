<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { replaceState } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import {
    PUSH_PROBE_VARIANTS,
    type PushProbeReservation,
    type PushProbeStatus,
    type PutPushProbe,
  } from "@rime/api-types";
  import { ApiFailure, type ApiClient } from "../../lib/api/index.ts";
  import {
    Connection,
    type DiagnosticProbeVariant,
    isF2ProbeVariant,
    rememberAnchorProbe,
    rememberF2Probe,
    WorkerDiagnostics,
  } from "../../lib/storage/index.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import {
    localProbeVariant,
    parseProbe,
    probeTrace,
    runProbe,
    wireProbeVariant,
  } from "../../lib/worker/notification-probe.ts";

  // `landing`: 試験の通知の着地（`tap`・`variant`・`probe`）を読んで消すのは `/diagnostics` のページだけ。通知の
  // 設定から開くシートでは読まない・消さない（docs/ui-sheets.md 3.5）。
  let { refresh, landing = true }: { refresh: () => Promise<void>; landing?: boolean } = $props();
  const db = new Connection();
  const diagnostics = new WorkerDiagnostics(db);
  let showing = $state(false);
  let busy = $state(false);
  let delay = $state<PutPushProbe["delay_minutes"]>(0);
  type Variant = DiagnosticProbeVariant;
  let variant = $state<Variant>("v0");
  let reservation = $state<PushProbeReservation>();
  let reservationVariant = $state<Variant>();
  let status = $state("");
  const arrived = $derived(landing && page.url.searchParams.get("tap") === "1");
  const canShowFromPage = $derived(
    isF2ProbeVariant(variant) || ["v0", "v1", "v2", "v3", "v4", "v8"].includes(variant),
  );
  const needsDelay = (value: Variant) => value === "v6a" || isF2ProbeVariant(value);
  const path = "/v1/devices/self/push/probe";
  const delays = [0, 1, 5, 15] as const;
  const variants = [
    "v6",
    "v6a",
    "v7",
    "v8",
    "f2",
    "f2_5",
    "f2_10",
    ...PUSH_PROBE_VARIANTS.filter((v) => v < "v6"),
  ] as const;

  function label(value: Variant): string {
    if (value === "f2_10") return "F2（10 秒）";
    if (isF2ProbeVariant(value)) return value === "f2" ? "F2（1 秒）" : "F2（5 秒）";
    const [name, seconds] = value.split("_");
    return seconds === undefined ? value.toUpperCase() : `${name?.toUpperCase()}（${seconds} 秒）`;
  }

  async function showProbe(): Promise<void> {
    if (showing) return;
    showing = true;
    const probe = {
      type: "notification_probe",
      variant,
      reservation_id: crypto.randomUUID(),
    } as const;
    const trace = probeTrace(diagnostics, probe);
    try {
      if (Notification.permission === "default") await Notification.requestPermission();
      const registration = await navigator.serviceWorker.getRegistration("/");
      if (registration?.active === null || registration?.active === undefined)
        throw new Error("inactive");
      await runProbe(registration, probe, location.origin, trace);
    } catch {
      trace("probe-show-failed");
    } finally {
      await diagnostics.flush();
      await refresh();
      showing = false;
    }
  }

  async function change(action: (api: ApiClient) => Promise<void>): Promise<void> {
    const api = app.account?.api;
    if (api === undefined || busy) return;
    busy = true;
    status = "";
    try {
      await action(api.withRequestTimeout(5000));
    } catch (error) {
      status =
        error instanceof ApiFailure && error.code === "not_found"
          ? "このサーバーでは試験通知の予約を利用できません。"
          : error instanceof ApiFailure && error.code === "conflict"
            ? "この端末でプッシュ通知を有効にしてください。"
            : "試験通知の予約を確認または変更できませんでした。";
    } finally {
      busy = false;
    }
  }

  async function update(): Promise<void> {
    await change(async (api) => {
      ({ reservation } = await api.request<PushProbeStatus>("GET", path));
      reservationVariant =
        reservation === undefined ? undefined : await localProbeVariant(db, reservation);
    });
  }

  async function schedule(): Promise<void> {
    await change(async (api) => {
      const selected = variant;
      const request = {
        variant: wireProbeVariant(selected),
        delay_minutes: delay,
      } satisfies PutPushProbe;
      if (needsDelay(selected) && delay === 0) return;
      const pending = await api.request<PushProbeReservation>("PUT", path, request);
      reservation = pending;
      reservationVariant = pending.variant;
      if (selected === "v6a") await rememberAnchorProbe(db, pending.reservation_id);
      if (isF2ProbeVariant(selected)) await rememberF2Probe(db, pending.reservation_id, selected);
      reservationVariant = selected;
      diagnostics.local("probe-reserved", {
        attempt: pending.reservation_id,
        probeVariant: selected,
        at: pending.reserved_at * 1000,
      });
      await diagnostics.flush();
      await refresh();
    });
  }

  async function cancel(): Promise<void> {
    await change(async (api) => {
      await api.request("DELETE", path);
      reservation = undefined;
      status = "予約を取り消しました。";
    });
  }

  function active(): void {
    void refresh();
    void update();
  }

  async function landed(href: string): Promise<void> {
    const url = new URL(href);
    const probe = parseProbe({
      type: "notification_probe",
      variant: url.searchParams.get("variant"),
      reservation_id: url.searchParams.get("probe"),
    });
    if (probe?.variant === "v6" || probe?.variant === "v7") {
      probeTrace(diagnostics, probe)("probe-landed");
      await diagnostics.flush();
      if (page.url.href === href) {
        url.searchParams.delete("variant");
        url.searchParams.delete("probe");
        replaceState(resolve(`/diagnostics?${url.searchParams.toString()}${url.hash}`), page.state);
      }
    }
    active();
  }

  function visible(): void {
    if (document.visibilityState === "visible") active();
  }

  onMount(() => {
    window.addEventListener("pageshow", active);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("pageshow", active);
      document.removeEventListener("visibilitychange", visible);
      db.close();
    };
  });

  $effect(() => {
    if (arrived) {
      const href = page.url.href;
      untrack(() => {
        void landed(href);
      });
    }
  });

  $effect(() => {
    if (app.account !== undefined) {
      untrack(() => {
        void update();
      });
    }
  });
</script>

<label>
  変種
  <select bind:value={variant}>
    {#each variants as option (option)}
      <option value={option}>{label(option)}</option>
    {/each}
  </select>
</label>
<button type="button" onclick={showProbe} disabled={showing || !canShowFromPage}>
  試験通知を出す
</button>
<div>
  <label>
    送信までの時間
    <select bind:value={delay}>
      {#each delays as minutes (minutes)}
        <option value={minutes}>{minutes} 分</option>
      {/each}
    </select>
  </label>
  <button
    type="button"
    onclick={schedule}
    disabled={busy || app.account === undefined || (needsDelay(variant) && delay === 0)}
  >
    {delay} 分後に試験通知を送る
  </button>
  <button type="button" onclick={cancel} disabled={busy || reservation === undefined}>
    予約を取り消す
  </button>
  <button type="button" onclick={update} disabled={busy || app.account === undefined}>
    予約状況を更新
  </button>
  <p role="status">
    {#if status}
      {status}
    {:else if app.account === undefined}
      予約には登録済みの端末が必要です。
    {:else if needsDelay(variant) && delay === 0}
      {variant === "v6a" ? "V6a" : label(variant)} は送信まで 1 分以上を選んでください。
    {:else if reservation !== undefined}
      {@const selected = reservationVariant ?? reservation.variant}
      予約中 {isF2ProbeVariant(selected) ? label(selected) : selected.toUpperCase()}
      {reservation.reservation_id}<br />
      予約時刻 {new Date(reservation.reserved_at * 1000).toISOString()}<br />
      送信予定 {new Date(reservation.send_at * 1000).toISOString()}
    {:else}
      配送待ちの予約はありません。
    {/if}
  </p>
</div>
{#if arrived}
  <p role="status">試験通知から開きました。</p>
{/if}
