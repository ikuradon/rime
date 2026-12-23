import { defineConfig, lazyPlugins } from "vite-plus";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { recoveryOrigins } from "../web/src/lib/account/recovery-origin.ts";
import { validateJobProtocol } from "../web/src/lib/api/protocol-build.ts";

const { webOrigin, kitOrigin, apiOrigin } = recoveryOrigins(
  process.env["PUBLIC_RIME_WEB_ORIGIN"],
  process.env["PUBLIC_RIME_KIT_ORIGIN"],
  process.env["PUBLIC_RIME_API_ORIGIN"],
);
type Config = NonNullable<Parameters<typeof sveltekit>[0]>;
type Directives = NonNullable<NonNullable<Config["csp"]>["directives"]>;
type ConnectSource = NonNullable<Directives["connect-src"]>[number];
// The canonical origin above is a CSP host source. SvelteKit models a finite hostname grammar.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const apiSource = (apiOrigin ?? webOrigin) as ConnectSource;
const buildDir = process.env["RIME_KIT_BUILD_DIR"] ?? "build";

export default defineConfig({
  define: {
    RIME_WEB_ORIGIN: JSON.stringify(webOrigin),
    RIME_KIT_ORIGIN: JSON.stringify(kitOrigin),
    RIME_API_ORIGIN: JSON.stringify(apiOrigin),
  },
  server: { port: 5174, strictPort: true },
  preview: { port: 5174, strictPort: true },
  plugins: [
    validateJobProtocol(),
    ...(lazyPlugins(() => [
      sveltekit({
        adapter: adapter({ pages: buildDir, assets: buildDir }),
        csp: {
          mode: "hash",
          directives: {
            "default-src": ["none"],
            "script-src": ["self", "wasm-unsafe-eval"],
            "style-src": ["self"],
            "connect-src": ["self", apiSource],
            "img-src": ["self", "blob:"],
            "base-uri": ["none"],
            "form-action": ["none"],
          },
        },
      }),
    ]) ?? []),
  ],
});
