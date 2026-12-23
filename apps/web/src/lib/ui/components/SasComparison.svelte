<script lang="ts">
  import { spokenEmoji } from "../../pairing/emoji.ts";
  import type { AbortReason, SasView } from "../../pairing/sas-driver.ts";
  import CopyButton from "./CopyButton.svelte";
  import SasCodeBoxes from "./SasCodeBoxes.svelte";

  const reasons: Record<AbortReason, string> = {
    cancelled: "この端末で中止しました。",
    "peer-cancelled": "中継で相手側の中止通知を受け取りました。",
    mismatch: "照合に失敗しました。途中の値が合いませんでした。最初からやり直してください。",
    "local-incomplete":
      "この端末で照合を完了できませんでした。登録には進んでいません。照合画面を閉じて、最初からやり直してください。",
    expired: "10 分が過ぎました。最初からやり直してください。",
    "relay-closed":
      "中継の受け渡しが終わりました（時間切れ、または見つかりません）。照合画面を閉じて、新しい照合コードで最初からやり直すか、QR の招待コードで追加してください。",
    "local-preparation-failed":
      "この端末で照合の準備を終えられませんでした。照合画面を閉じて、新しい照合コードを作ってください。",
    "local-failed":
      "この端末で次の通信を準備できませんでした。照合を終了しました。照合画面を閉じて、最初からやり直してください。",
    "publish-unconfirmed":
      "照合コードの作成を中継が受け付けたかどうかを確認できませんでした。照合画面を閉じて新しい照合コードを作るか、QR の招待コードで追加してください。この作成も試みた記録として数えるため、しばらく待つ必要があることがあります。",
    "clock-failed":
      "この端末と中継の時刻合わせを完了できませんでした。照合を終了しました。照合画面を閉じて、最初からやり直してください。",
    "publish-incomplete":
      "照合コードの作成を完了できませんでした。照合画面を閉じて、新しい照合コードを作るか、QR の招待コードで追加してください。",
    "exchange-unconfirmed":
      "中継とのやり取りの結果を確認できませんでした。照合を終了しました。照合画面を閉じて、最初からやり直してください。",
    "publish-rate-limited":
      "中継が照合コードの作成を制限しました。時間をおいて照合コードを作るか、照合画面を閉じて QR の招待コードで追加してください。",
    "relay-rejected": "中継に受け付けられませんでした。最初からやり直してください。",
    closed: "この試行は閉じられました。",
  };

  let {
    role,
    view,
    remainingSeconds,
    onMatch,
    onDifferent,
    onCancel,
    verifiedLabel = "中止する",
    stopping,
    stopOverdue,
    onClose,
  }: {
    role: "d1" | "d2";
    view: SasView;
    remainingSeconds: number;
    onMatch: () => void;
    onDifferent: () => void;
    onCancel: () => void;
    /** 照合済みのボタンの名前（D1 は L99 の「閉じる…」。D2 は今の「中止する」のまま。docs/ui-sheets.md 4.3 の契約 1）。 */
    verifiedLabel?: string;
    /** D1: 照合済みで「中止する」を受け付けた（止めたことが確かめられるまで。ボタンを出さない）。 */
    stopping?: string | undefined;
    /** D1: 中止の上限を越えた。理由の文と出口（閉じる）を出す。 */
    stopOverdue?: string | undefined;
    onClose?: () => void;
  } = $props();

  const minutes = $derived(Math.floor(remainingSeconds / 60));
  const seconds = $derived(remainingSeconds % 60);
</script>

<section class="card" aria-label="絵文字で照合する">
  <h2>絵文字で照合する</h2>
  {#if view.phase === "publishing"}
    <p role="status">照合コードを作っています…</p>
  {:else if view.phase === "waiting" && view.emoji === undefined}
    {#if role === "d2" && view.code !== undefined}
      <p>
        すでに Rime を使っている端末の「端末」のページで、次の 8
        桁の照合コードを入力してください。このコードは 10 分で使えなくなります。
      </p>
      <div role="group" aria-label="照合コード" class="shown-code">
        <SasCodeBoxes value={view.code} />
        <!-- 位取りではなく一桁ずつ読ませる（docs/sas-code.md 7.2）。 -->
        <span class="sr-only">{[...view.code].join("、")}</span>
        <CopyButton value={view.code} />
      </div>
    {/if}
    <p role="status">相手の端末の応答を待っています…</p>
  {:else if view.phase === "comparing" || view.phase === "waiting-mac"}
    <p>
      <strong>2 つの画面を並べて、7 個の絵文字が同じ順で同じか、1 つずつ確かめてください。</strong>
      1 つでも違えば「違う」を押してください。
      {#if role === "d2" && view.phase === "comparing"}
        相手の端末に同じ 7 個の絵文字が出ていないときは「違う・中止」を押してください。
      {/if}
    </p>
    <ol class="emoji" aria-label={view.emoji ? spokenEmoji(view.emoji) : ""}>
      {#each view.emoji ?? [] as item (item.position)}
        <li>
          <span class="glyph" aria-hidden="true">{item.emoji}</span>
          <span class="muted">{item.position}番目・{item.number}</span>
          <span>{item.ja}（{item.name}）</span>
        </li>
      {/each}
    </ol>
    {#if view.phase === "comparing"}
      <div class="actions">
        <button type="button" class="danger" onclick={onDifferent}> 違う・中止 </button>
        <button type="button" class="secondary" onclick={onMatch}> 7 個とも同じ順で同じ </button>
      </div>
    {:else}
      <p role="status">この端末では「同じ」を選びました。相手の端末の確認を待っています…</p>
      <div class="actions">
        <button type="button" class="danger" onclick={onCancel}>中止する</button>
      </div>
    {/if}
    <p class="muted">残り {minutes} 分 {seconds} 秒</p>
  {:else if view.phase === "verified" && stopOverdue !== undefined}
    <!-- 中止が上限の間に済まなかった: 言えるのは、確かめられなかったことだけ。出口として「閉じる」を出す。 -->
    <p class="error" role="alert">{stopOverdue}</p>
    <div class="actions">
      <button type="button" class="secondary" onclick={onClose}>閉じる</button>
    </div>
  {:else if view.phase === "verified" && stopping !== undefined}
    <p role="status">{stopping}</p>
  {:else if view.phase === "verified"}
    <p role="status">この端末で絵文字の照合を確認しました。端末の追加を続けています…</p>
    <div class="actions">
      <button type="button" class="secondary" onclick={onCancel}>{verifiedLabel}</button>
    </div>
  {:else if view.phase === "aborted"}
    <p class="error" role="alert">{reasons[view.reason ?? "closed"]}</p>
  {/if}
  {#if view.phase === "publishing" || (view.phase === "waiting" && view.emoji === undefined)}
    <div class="actions">
      <button type="button" class="secondary" onclick={onCancel}>中止する</button>
    </div>
  {/if}
</section>

<style>
  .shown-code {
    position: relative;
  }
  .emoji {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
    gap: 0.5rem;
    list-style: none;
    padding: 0;
    margin: 1rem 0;
  }
  .emoji li {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.15rem;
    border: 1px solid var(--border, #ccd);
    border-radius: 0.5rem;
    padding: 0.5rem;
  }
  .glyph {
    font-size: 2.5rem;
    line-height: 1.1;
  }
</style>
