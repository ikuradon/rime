<script lang="ts">
  import type { LayoutProps } from "./$types";

  let { children }: LayoutProps = $props();
</script>

{@render children()}

<style>
  :global {
    :root {
      color-scheme: light dark;
      --bg: #f6f8fc;
      --fg: #0b1530;
      --muted: #4a5675;
      --accent: #3f55c7;
      --rule: #d5dbea;
      --card: #ffffff;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1530;
        --fg: #e8edf8;
        --muted: #a6b2d0;
        --accent: #8fb4ff;
        --rule: #26335c;
        --card: #111d3f;
      }
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--fg);
      font-family:
        system-ui,
        -apple-system,
        "Hiragino Sans",
        "Noto Sans JP",
        sans-serif;
      line-height: 1.8;
      overflow-wrap: anywhere;
    }
  }
</style>
