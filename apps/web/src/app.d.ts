// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }
}

// 試験が静的な検査のために原文を取り込む（Vite の ?raw）。
declare module "*?raw" {
  const source: string;
  export default source;
}
