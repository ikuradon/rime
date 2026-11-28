<script lang="ts">
  // 確認の受付が終わるまでの残り時間。棒と「あと N 秒」の文字の両方で出す（色や棒だけに頼らない）。
  // 全体の長さは、この部品が最初に見た残り時間（以後は増えない）。
  let { remaining, label = "受付が終わるまで" }: { remaining: number; label?: string } = $props();

  let peak = $state(0);
  $effect(() => {
    if (remaining > peak) peak = remaining;
  });
  const total = $derived(Math.max(peak, remaining, 1));
</script>

<div class="timer" class:low={remaining <= 10} role="timer">
  <span>{label}</span>
  <progress max={total} value={Math.min(remaining, total)} aria-hidden="true"></progress>
  <b>あと {remaining} 秒</b>
</div>
