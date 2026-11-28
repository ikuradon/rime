<script module lang="ts">
  export type StepState = "done" | "now" | "todo";
  export interface Step {
    title: string;
    detail: string;
    state: StepState;
  }
</script>

<script lang="ts">
  // 縦のステップ。状態は番号・チェック・文字（「進行中」など）でも伝える。
  let { steps, label }: { steps: readonly Step[]; label: string } = $props();
  const stateText: Record<StepState, string> = { done: "済み", now: "進行中", todo: "これから" };
</script>

<ol class="steps" aria-label={label}>
  {#each steps as step, index (step.title)}
    <li class={`step ${step.state}`} aria-current={step.state === "now" ? "step" : undefined}>
      <span class="n" aria-hidden="true">{step.state === "done" ? "✓" : index + 1}</span>
      <div class="tx">
        <b>{step.title}<span class="sr-only">（{stateText[step.state]}）</span></b>
        <span>{step.detail}</span>
      </div>
    </li>
  {/each}
</ol>
