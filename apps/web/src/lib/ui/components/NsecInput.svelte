<script lang="ts">
  // nsec の入力欄。自動補完・スペルチェック・パスワード管理・入力の記録を切る（docs/nsec-import.md 2 章）。
  // 画面のどこでも同じ属性にするため、この部品だけで作る。
  let {
    id,
    value = $bindable(""),
    required = false,
  }: { id: string; value: string; required?: boolean } = $props();
</script>

<input
  {id}
  type="password"
  name="rime-secret-entry"
  bind:value
  {required}
  autocomplete="off"
  autocapitalize="off"
  autocorrect="off"
  spellcheck="false"
  inputmode="text"
  data-1p-ignore
  data-lpignore="true"
  data-form-type="other"
/>
