<script module lang="ts">
  declare const RIME_NOTIFICATION_PROBE: boolean;
</script>

<script lang="ts">
  // oxlint-disable import/max-dependencies -- 画面の配線の入口。観測（既定のビルドでは何もしない）と機能の検査の import がある
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { afterNavigate, goto } from "$app/navigation";
  import { asset, resolve } from "$app/paths";
  import { APP_NAME } from "#lib";
  // oxlint-disable-next-line import/no-unassigned-import -- 共通の CSS（副作用だけの読み込み）
  import "../lib/ui/app.css";
  import { app } from "../lib/ui/app.svelte.ts";
  import { confirmationJob, landingRoute } from "../lib/ui/confirmation-diagnostics.ts";
  import { listenForConfirmationNavigation } from "../lib/ui/confirm-navigation.ts";
  import { listenForNotificationLanding } from "../lib/ui/notification-landing.ts";
  import { watchSharedApprovals } from "../lib/ui/shared-navigation.ts";
  import {
    autoNavigationHeld,
    onAutoNavigationRelease,
    provideLandingProbe,
    setPendingApprovals,
  } from "../lib/ui/sheet/auto-navigation.svelte.ts";
  import { leaveFromPage } from "../lib/ui/sheet/leave-guard.ts";
  import { startPageObserver, type PageObserver } from "../lib/observability/page.ts";
  import { CLEANUP_NOTIFICATIONS } from "../lib/worker/notification-cleanup.ts";
  import { Connection } from "../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";
  import { jobProtocol } from "../lib/ui/runtime.ts";
  import Unsupported from "../lib/ui/components/Unsupported.svelte";
  import Icon from "../lib/ui/components/Icon.svelte";
  import type { IconName } from "../lib/ui/icons.ts";
  import { unsupportedReason } from "../lib/platform/requirements.ts";
  import type { LayoutProps } from "./$types";

  let { children }: LayoutProps = $props();
  // 必要な機能が足りない環境では、画面・登録・承認・SW の登録のどれも始めない。
  const reason = unsupportedReason(globalThis);
  const unsupported = reason !== null;
  let approvalBanner = $state<{ count: number; query: string }>();
  let diagnostics: WorkerDiagnostics | undefined;
  let pendingLanding: URL | undefined;
  let approvalWatcher: ReturnType<typeof watchSharedApprovals> | undefined;
  // 開発・検証のビルドで実行時の設定が有効なときだけ送る観測。既定のビルドでは何もしない。
  let observer = $state<PageObserver>();

  $effect(() => {
    observer?.route(page.route.id);
  });

  afterNavigate(({ from, to, type }) => {
    if (to === null) return;
    void approvalWatcher?.recordConfirmation(to.url);
    if (type === "enter") return;
    const job = confirmationJob(to.url);
    if (job === undefined) return;
    const native = pendingLanding?.href === to.url.href;
    diagnostics?.local("confirmation-route-committed", {
      job,
      ...(native && { source: "native" }),
      ...(from !== null && { route: landingRoute(from.url.pathname) }),
    });
    if (native) diagnostics?.local("approval-landed", { job });
  });

  // 下のタブ（広い画面では左のメニュー）。`match` はそのタブの下にある画面。
  const tabs = [
    { href: "/", label: "ホーム", icon: "home", match: ["/"] },
    { href: "/clients", label: "アプリ", icon: "apps", match: ["/clients", "/connect"] },
    { href: "/history", label: "履歴", icon: "clock", match: ["/history"] },
    { href: "/devices", label: "端末", icon: "phone", match: ["/devices"] },
    {
      href: "/settings",
      label: "設定",
      icon: "gear",
      match: ["/settings", "/settings/notifications", "/settings/transfer", "/diagnostics"],
    },
  ] as const satisfies readonly {
    href: string;
    label: string;
    icon: IconName;
    match: readonly string[];
  }[];
  // 確認ページは、一つの判断に集中する画面なので、メニューを出さない。
  const focused = $derived(page.url.pathname === "/confirm");
  const onTab = $derived(
    tabs.some(({ match }) => match.some((path) => path === page.url.pathname)),
  );

  // 復旧ページは自分で IndexedDB とロックを扱うので、そこでは起動しない（出たあとに起動する）。
  $effect(() => {
    if (!unsupported && page.url.pathname !== "/recover") void app.init();
  });

  $effect(() => {
    const account = app.account;
    approvalWatcher =
      app.phase === "ready" && account?.api.protocol === 2
        ? watchSharedApprovals(
            account,
            (url) => {
              if (pendingLanding !== undefined) return;
              const target = new URL(url, window.location.origin);
              const details = {
                source: "automatic",
                route: landingRoute(location.pathname),
              } as const;
              const job = confirmationJob(target);
              diagnostics?.local("confirmation-route-requested", {
                ...details,
                ...(job !== undefined && { job }),
              });
              void goto(resolve(`/confirm?${target.searchParams.toString()}`)).catch(() => {
                diagnostics?.local("confirmation-route-failed", {
                  ...details,
                  ...(job !== undefined && { job }),
                });
                window.location.assign(url);
              });
            },
            (count, url) => {
              const banner =
                url === undefined
                  ? undefined
                  : { count, query: new URL(url, location.origin).searchParams.toString() };
              approvalBanner = banner;
              // 開いているシートの上の帯（docs/ui-sheets.md 3.4）。数と URL は今のバナーと同じ。
              setPendingApprovals(banner);
            },
            // シートの開き始めから閉じる確定まで、自動遷移を止める。
            { held: autoNavigationHeld },
          )
        : undefined;
    return () => {
      approvalWatcher?.stop();
      approvalWatcher = undefined;
      approvalBanner = undefined;
      setPendingApprovals(undefined);
    };
  });

  function navigateLanding(target: URL): void {
    pendingLanding = target;
    const job = confirmationJob(target);
    const details = {
      source: "native",
      route: landingRoute(location.pathname),
      ...(job !== undefined && { job }),
    } as const;
    const path =
      RIME_NOTIFICATION_PROBE && target.pathname === "/diagnostics"
        ? resolve("/diagnostics?tap=1")
        : resolve(`/confirm?${target.searchParams.toString()}`);
    void goto(path, { replace: true })
      .catch(() => {
        if (job !== undefined) diagnostics?.local("confirmation-route-failed", details);
        if (pendingLanding === target)
          leaveFromPage(() => {
            window.location.replace(path);
          });
      })
      .finally(() => {
        if (pendingLanding === target) pendingLanding = undefined;
      });
  }

  function startLanding(): () => void {
    return listenForNotificationLanding(
      window,
      navigateLanding,
      RIME_NOTIFICATION_PROBE
        ? (attempt, probeLanding) => {
            diagnostics?.local("probe-landed", { attempt, probeVariant: "v6a", probeLanding });
            void diagnostics?.flush();
          }
        : undefined,
      diagnostics,
    );
  }

  // ページの側から確認ページへ移る前に、試験用のビルドの離脱の確かめを外す（docs/ui-sheets.md 4.4）。
  const pageLocation = {
    get origin() {
      return window.location.origin;
    },
    get href() {
      return window.location.href;
    },
    assign: (url: string | URL) => {
      leaveFromPage(() => {
        window.location.assign(url);
      });
    },
  };

  function connectSheets(): () => void {
    // シートが閉じることを確定したら、外の出来事を待たずに承認待ちを見直す（docs/ui-sheets.md 3.4）。
    const stopRelease = onAutoNavigationRelease(() => {
      approvalWatcher?.recheck();
    });
    // 通知からの着地（R1c）は、シートのガードを通さない。
    const stopLandingProbe = provideLandingProbe(() => pendingLanding !== undefined);
    return () => {
      stopRelease();
      stopLandingProbe();
    };
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- the app shell owns these listeners and their cleanup
  onMount(() => {
    if (unsupported) return;
    observer = startPageObserver();
    const worker = navigator.serviceWorker;
    // SvelteKit の自動登録は使わない（機能の検査の前に登録されるため）。検査を通ったあとだけ登録する。
    // SvelteKit の自動登録と同じ時機（load のあと）に揃える。
    const register = (): void => {
      void worker.register("/service-worker.js", { type: "module" }).catch(() => {});
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
    const db = new Connection();
    diagnostics = new WorkerDiagnostics(db);
    const initialJob = confirmationJob(new URL(location.href));
    if (initialJob !== undefined)
      diagnostics.local("confirmation-route-committed", { job: initialJob, source: "load" });
    const stopLanding = startLanding();
    const stop = listenForConfirmationNavigation(worker, pageLocation, {
      shared: jobProtocol === 2,
      diagnostics,
      pendingLanding: () => pendingLanding,
      report: (valid, job) => {
        diagnostics?.local(
          valid ? "click-page-received" : "click-page-ignored",
          job === undefined ? {} : { job },
        );
      },
    });
    if (jobProtocol === 2 || RIME_NOTIFICATION_PROBE) worker.startMessages?.();
    const clean = (): void => {
      if (document.visibilityState === "visible") {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- アプリを制御する SW
        worker?.controller?.postMessage(CLEANUP_NOTIFICATIONS);
      }
    };
    clean();
    document.addEventListener("visibilitychange", clean);
    worker?.addEventListener("controllerchange", clean);
    const cleanupTimer = setInterval(clean, 30_000);
    const stopSheets = connectSheets();
    return () => {
      stopSheets();
      document.removeEventListener("visibilitychange", clean);
      worker?.removeEventListener("controllerchange", clean);
      clearInterval(cleanupTimer);
      window.removeEventListener("load", register);
      stop();
      stopLanding();
      diagnostics = undefined;
      db.close();
      observer?.stop();
      observer = undefined;
      app.close();
    };
  });
</script>

{#if unsupported}
  <Unsupported reason={reason ?? "version"} />
{:else}
  <div class="shell">
    <header>
      <a class="brand" href={resolve("/")}>
        <img src={asset("favicon.svg")} alt="" width="30" height="30" />
        {APP_NAME}
      </a>
    </header>
    <div class="body">
      {#if approvalBanner !== undefined && onTab}
        <a
          class="banner"
          href={resolve(`/confirm?${approvalBanner.query}`)}
          onclick={() => {
            const job = confirmationJob(
              new URL(`/confirm?${approvalBanner?.query ?? ""}`, location.origin),
            );
            diagnostics?.local("confirmation-route-requested", {
              source: "banner",
              route: landingRoute(location.pathname),
              ...(job !== undefined && { job }),
            });
          }}
          aria-label={`承認待ち ${approvalBanner.count} 件`}
        >
          <Icon name="lock" size="l" />
          <span>
            <b>承認待ち {approvalBanner.count} 件</b>
            <span>タップして、内容を確かめてください</span>
          </span>
        </a>
      {/if}
      {@render children()}
    </div>
    {#if app.phase === "ready" && !focused}
      <nav class="tabbar" aria-label="メインメニュー">
        {#each tabs as tab (tab.href)}
          <a
            href={resolve(tab.href)}
            aria-current={tab.match.some((path) => path === page.url.pathname) ? "page" : undefined}
          >
            <Icon name={tab.icon} />
            {tab.label}
          </a>
        {/each}
      </nav>
    {/if}
  </div>
{/if}
