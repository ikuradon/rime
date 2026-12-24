// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare namespace App {
  // oxlint-disable-next-line eslint/no-redeclare -- SvelteKit's own name for the shape of `page.error`
  interface Error {
    /** The files of the page did not arrive (`hooks.client.ts`). */
    unloaded?: true;
  }
}

// 試験が静的な検査のために原文を取り込む（Vite の ?raw）。
declare module "*?raw" {
  const source: string;
  export default source;
}
