<script lang="ts">
  import { asset } from "$app/paths";
  import { onMount } from "svelte";
  import { browserDeps, QrScan, type ScanDeps, type ScanFailure } from "../../camera/scanner.ts";

  const reasons: Record<ScanFailure, string> = {
    denied: "カメラの使用が許可されませんでした。",
    "no-device": "使えるカメラがありません。",
    busy: "カメラを使用中です。ほかのアプリを閉じてください。",
    unsupported: "このブラウザではカメラを使えません。",
    failed: "読み取りを続けられませんでした。",
  };

  let {
    onText,
    onFailure,
    onCancel,
    pasteHint,
    deps = browserDeps(),
  }: {
    onText: (text: string) => void;
    /** 画面に出す文（理由と、貼り付けへの案内）。 */
    onFailure: (message: string) => void;
    pasteHint: string;
    onCancel: () => void;
    deps?: ScanDeps;
  } = $props();

  let video: HTMLVideoElement | undefined = $state();

  onMount(() => {
    // この部品は「QR を読み取る」を押した後にだけ描画される。
    const scan = new QrScan(deps, {
      onText,
      onFailure: (reason) => {
        onFailure(`${reasons[reason]}${pasteHint}`);
      },
    });
    if (video !== undefined) void scan.start(video);
    // 画面を隠した・離れた・ロックしたときは止める。
    const leave = (): void => {
      if (!scan.active) return;
      scan.stop();
      onFailure(`${reasons.failed}${pasteHint}`);
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") leave();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", leave);
      scan.stop();
    };
  });
</script>

<div>
  <video bind:this={video} muted playsinline aria-label="カメラの映像"></video>
  <p class="muted" role="status">
    QR コードを枠に入れてください。映像はこの端末の中だけで処理します。
  </p>
  <p class="muted">
    QR の復号には jsQR 1.4.0（Apache-2.0）を使っています。<a
      href={asset("THIRD_PARTY_LICENSES.txt")}
    >
      ライセンス
    </a>
  </p>
  <div class="actions">
    <button type="button" class="secondary" onclick={onCancel}>やめる</button>
  </div>
</div>

<style>
  video {
    width: 100%;
    max-height: 60vh;
    background: #000;
  }
</style>
