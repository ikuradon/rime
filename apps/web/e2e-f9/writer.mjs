/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-unsafe-type-assertion, typescript/prefer-promise-reject-errors, typescript/restrict-template-expressions, unicorn/prefer-add-event-listener, eslint/max-lines-per-function -- Standalone Node fixture with the generated wasm module and SQLite values. */
// 試験だけの書き手（製品のビルドには入らない）。登録した端末の鍵で、現行の規則の印を付けた、公開部は正当で平文の
// 読めない記録（X）を書く。設計の「試験専用の書き手は製品のビルドに入れない」（docs/i6-log-repair.md）。
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { currentSyncRules } from "../../../packages/api-types/src/sync-rules.ts";

const currentWasm = new URL("../../../crates/rime-wasm/pkg/", import.meta.url);
const modules = new Map();

async function wasm(directory) {
  const pkg = directory === undefined ? currentWasm : pathToFileURL(`${directory}/`);
  const loaded = modules.get(pkg.href);
  if (loaded !== undefined) return loaded;
  const module = await import(new URL("rime_wasm.js", pkg).href);
  module.initSync({ module: readFileSync(new URL("rime_wasm_bg.wasm", pkg)) });
  modules.set(pkg.href, module);
  return module;
}

/** 登録済みのブラウザの端末鍵（IndexedDB の秘密）。製品の画面の外から、試験の書き手のためだけに読む。 */
export function readDeviceSecret(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("rime");
      request.onsuccess = () => {
        resolve(request.result);
      };
      request.onerror = () => {
        reject(request.error);
      };
    });
    const get = (store, key) =>
      new Promise((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).get(key);
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error);
        };
      });
    try {
      const current = await get("meta", "current_device_key");
      const row = await get("device_keys", current);
      return Array.from(row.bytes);
    } finally {
      db.close();
    }
  });
}

export async function writer(secret, wasmDirectory, stagingOrigin) {
  const module = await wasm(wasmDirectory);
  const key = module.DeviceKey.open(Uint8Array.from(secret));
  const base = Number(process.env["RIME_I6_C3_PORT_BASE"]);
  const origin = stagingOrigin ?? `https://127.0.0.1:${base}`;
  const upstream = stagingOrigin ?? `http://127.0.0.1:${base + 2}`;
  async function call(method, target, body) {
    const bytes =
      body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body));
    const authorization = key.signRequest({
      origin,
      method,
      target,
      body: bytes,
      key: key.publicKey,
      ts: BigInt(Math.floor(Date.now() / 1000)),
      nonce: randomBytes(16).toString("hex"),
    });
    const headers = { authorization };
    if (bytes.length > 0) headers["content-type"] = "application/json";
    if (target.startsWith("/v1/sync/")) headers["x-rime-protocol"] = "2";
    const response = await fetch(`${upstream}${target}`, {
      method,
      headers,
      redirect: "error",
      ...(bytes.length > 0 ? { body: bytes } : {}),
    });
    if (!response.ok) throw new Error(`${method} ${target}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  return {
    key: key.publicKey,
    call,
    async account() {
      return (await call("GET", "/v1/devices")).account_id;
    },
    /** 現在の head の後に、印のある記録を一件書く。 */
    async appendMarked(plaintext, rules = currentSyncRules().rules_id) {
      const account = await this.account();
      const { wraps } = await call("GET", "/v1/sync/keys/self");
      const epochKeys = module.openWrap(key, account, wraps.at(-1));
      try {
        const { head } = await call("GET", `/v1/sync/records/after/0`);
        const record = module.sealRecord(
          key,
          epochKeys,
          {
            after: head,
            created_at: Math.floor(Date.now() / 1000),
            unique_tags: [],
            rules_id: rules,
          },
          plaintext,
        );
        const reply = await call("POST", "/v1/sync/records", {
          op_id: randomBytes(32).toString("hex"),
          record,
        });
        if (reply.result !== "appended") throw new Error(`append: ${reply.result}`);
        return { seq: record.header.seq };
      } finally {
        epochKeys.free();
      }
    },
    free() {
      key.free();
    },
  };
}

/** サーバの保存（読み取りだけ）。公開済みのメンバー版と、メンバーの数の照合に使う。 */
export function storage(server) {
  const directory = dirname(server.kitPath("probe"));
  const db = new DatabaseSync(join(directory, "main.db"), { readOnly: true });
  return {
    /** 最新の checkpoint のメンバー版が、サーバのメンバーの版に追いついたか。 */
    published(account) {
      const counter = db
        .prepare("SELECT version FROM counters WHERE subject = unhex(?) AND kind = 2")
        .get(account);
      const epoch = db
        .prepare("SELECT max(member_version) AS v FROM sync_epochs WHERE account_id = unhex(?)")
        .get(account);
      return counter !== undefined && epoch?.v === counter.version;
    },
    devices() {
      return db
        .prepare(
          `SELECT name, state, kit_generation AS kit, lower(hex(device_key)) AS key FROM devices ORDER BY rowid`,
        )
        .all();
    },
    close() {
      db.close();
    },
  };
}

/**
 * L129 の失敗注入（試験だけ。docs/i6-log-repair.md の試験 3・7 と同じ注入をサーバの保存に直接書く）。N の公開の主 DB の
 * 取引を落とし（段階 U）、保守の再試行を回の版の不一致で構造的に失敗させて保留にする。
 */
export function holdFixture(server) {
  const directory = dirname(server.kitPath("probe"));
  const open = (name) => new DatabaseSync(join(directory, name), { timeout: 10_000 });
  const main = open("main.db");
  const local = open("local.db");
  return {
    /** 公開の記録の挿入を落とす（主 DB の取引は確定しない）。 */
    interruptPublication() {
      main.exec(`CREATE TRIGGER interrupt_publication BEFORE INSERT ON log_repair_publications
        BEGIN SELECT RAISE(ABORT, 'injected publication failure'); END;`);
    },
    allowPublication() {
      main.exec("DROP TRIGGER interrupt_publication");
    },
    interruptReconciliation() {
      local.exec(`CREATE TRIGGER interrupt_reconciliation BEFORE DELETE ON log_repair_publish_intents
        BEGIN SELECT RAISE(ABORT, 'injected reconciliation failure'); END;`);
    },
    allowReconciliation() {
      local.exec("DROP TRIGGER interrupt_reconciliation");
    },
    publications() {
      return main
        .prepare("SELECT hex(repair_id) AS id, seq FROM log_repair_publications ORDER BY seq")
        .all();
    },
    head() {
      const head = main.prepare("SELECT max(seq) AS seq FROM sync_entries").get()?.seq;
      if (typeof head !== "number") throw new TypeError("expected a published log head");
      return head;
    },
    expireKit(key, at) {
      const updated = main
        .prepare(
          "UPDATE devices SET revocation_at = ? WHERE device_key = unhex(?) AND state = 'revocation_pending'",
        )
        .run(at, key);
      if (updated.changes !== 1) throw new Error("expected a scheduled kit revocation");
    },
    activePairs(key) {
      return main
        .prepare(
          "SELECT purpose, hex(pair_id) AS pair FROM enrollments WHERE recipient = unhex(?) AND phase = 'active' ORDER BY purpose",
        )
        .all(key);
    },
    // Preserve the real enrollment and provenance. Set its effective head to the fixture's X.
    placeEnrollmentsAt(account, head, recipients) {
      const update = main.prepare(`UPDATE enrollments
         SET member_activation_seq = ?, member_activation_hash = unhex(?),
             member_activation_version = (SELECT version FROM counters WHERE kind = 2 AND subject = unhex(?))
         WHERE account_id = unhex(?) AND recipient = unhex(?) AND kind = 'reshare'
           AND member_activation_seq IS NOT NULL`);
      return recipients.map(
        (key) => update.run(head.seq, head.hash, account, account, key).changes,
      );
    },
    /** 公開 intent が残っている（段階 U）。 */
    pending() {
      return local.prepare("SELECT count(*) AS n FROM log_repair_publish_intents").get().n > 0;
    },
    breakRetries() {
      local.exec("UPDATE log_repair_rounds SET revoked = 0 WHERE ended = 0");
    },
    held() {
      return (
        local.prepare("SELECT count(*) AS n FROM log_repair_holds WHERE state = 'held'").get().n > 0
      );
    },
    restoreRound() {
      local.exec("UPDATE log_repair_rounds SET revoked = 1 WHERE ended = 0");
    },
    /**
     * 保留中の回の固定の期限を過去に移す（期限の後も保留が続く状態。実時間で 30 分を待つ代わり）。列と、回の照会が
     * 返す本文の両方を同じ値にする。
     */
    expireRound(ago = 60) {
      const at = Math.floor(Date.now() / 1000) - ago;
      const changed = local
        .prepare(
          `UPDATE log_repair_rounds SET expires_at = ?1,
             round = CAST(json_set(CAST(round AS TEXT), '$.expires_at', CAST(?1 AS INTEGER)) AS BLOB)
             WHERE ended = 0`,
        )
        .run(BigInt(at)).changes;
      if (changed !== 1) throw new Error("no open round");
    },
    /** 終わっていない回の世代（無ければ undefined）。 */
    openGeneration() {
      return this.openRound()?.generation;
    },
    openRound() {
      return local
        .prepare(
          "SELECT hex(repair_id) AS id, generation, expires_at FROM log_repair_rounds WHERE ended = 0",
        )
        .get();
    },
    /** 回が終わり、公開 intent も保留も残っていない（中止の副 DB の取引）。 */
    cancelled() {
      const rounds = local
        .prepare("SELECT count(*) AS n FROM log_repair_rounds WHERE ended = 0")
        .get().n;
      const holds = local.prepare("SELECT count(*) AS n FROM log_repair_holds").get().n;
      return rounds === 0 && holds === 0 && !this.pending();
    },
    close() {
      main.close();
      local.close();
    },
  };
}
