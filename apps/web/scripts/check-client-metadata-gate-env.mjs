/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルドの検査スクリプト */
// L50 の書き手の旧い試験用の変数（VITE_RIME_SHARED_CLIENT_METADATA）が、ビルドの環境のどこに残っていても、
// 製品の成果物（Web・SW）に入らないことを確かめる（I6 PR 2、t291 の再レビューの指摘 1）。
// 1. 親のプロセスの環境に置く場合。
// 2. mode 別の dotenv（.env.production.local）に置く場合。既存の同名のファイルがあれば上書きせずに止まる。
// それぞれ production でビルドし、check-client-metadata-gate.mjs で成果物を検査する。
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const key = "VITE_RIME_SHARED_CLIENT_METADATA";
const dotenv = join(root, ".env.production.local");

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.status !== 0)
    throw new Error(`check-client-metadata-gate-env: ${command} ${args.join(" ")} failed`);
}

function buildAndCheck(label, extra) {
  const dir = `../../target/client-metadata-gate/${label}/build`;
  const env = { ...process.env, RIME_WEB_BUILD_DIR: dir, ...extra };
  delete env[key];
  Object.assign(env, extra);
  run("vp", ["build", "--mode", "production"], env);
  run(process.execPath, ["scripts/check-client-metadata-gate.mjs", dir], env);
}

buildAndCheck("parent", { [key]: "1" });
if (existsSync(dotenv))
  throw new Error(`check-client-metadata-gate-env: ${dotenv} already exists; not overwriting it`);
writeFileSync(dotenv, `${key}=1\n`);
try {
  buildAndCheck("dotenv", {});
} finally {
  rmSync(dotenv, { force: true });
}
// oxlint-disable-next-line eslint/no-console -- ビルドの検査結果
console.log("check-client-metadata-gate-env: ok (parent process and mode dotenv)");
