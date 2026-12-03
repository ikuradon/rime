/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/strict-boolean-expressions -- Standalone test fixture uses the same server replies as writer.mjs. */
// C6 の試験専用。新しく作った試験アカウントで使う。製品のビルドに入らない。
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { chromium } from "@playwright/test";
import { currentSyncRules } from "../../../packages/api-types/src/sync-rules.ts";
import { readDeviceSecret, writer } from "./writer.mjs";

const address = new URL(process.env["RIME_C6_WEB_ORIGIN"] ?? "");
if (address.protocol !== "https:" || address.href !== address.origin + "/")
  throw new Error("RIME_C6_WEB_ORIGIN must be the HTTPS origin of the disposable C6 deployment");
const terminal = createInterface({ input: stdin, output: stdout });
try {
  const browser = await chromium.launch({ channel: "chromium", headless: false });
  try {
    const page = await browser.newPage();
    await page.goto(address.origin);
    const answer = await terminal.question(
      "C6 専用の新しいアカウントで端末とキットを準備してください。準備後、C6 と入力すると試験用の X と H を書きます。\n",
    );
    if (answer === "C6") await createIncident(page);
    await terminal.question("Enter で試験用 PC ブラウザを閉じます。\n");
  } finally {
    await browser.close();
  }
} finally {
  terminal.close();
}

async function createIncident(page) {
  if (new URL(page.url()).origin !== address.origin)
    throw new Error("Open the fresh device's WebApp page before preparing X");
  const secret = await readDeviceSecret(page);
  try {
    const author = await writer(secret, undefined, address.origin);
    try {
      const info = await author.call("GET", "/v1/server");
      const current = currentSyncRules();
      if (info.api_version !== 2 || info.rules_id !== current.rules_id)
        throw new Error("C6 build and server rules differ");
      const { devices } = await author.call("GET", "/v1/devices");
      const active = devices.filter(
        ({ state }) => state === "active" || state === "revocation_pending",
      );
      if (
        devices.length !== 4 ||
        active.filter(({ kind }) => kind === "browser").length !== 2 ||
        active.filter(({ kind }) => kind === "recovery_kit").length !== 2 ||
        !active.some(({ device_key: key }) => key === author.key)
      )
        throw new Error("C6 needs the new PC browser, paired iPhone, and two eligible kits");
      const { records } = await author.call("GET", "/v1/sync/records/after/0");
      const epoch = records.findLast(({ kind }) => kind === "checkpoint");
      if (epoch === undefined) throw new Error("Wait for the membership checkpoint on the PC");
      const { wraps } = await author.call("GET", `/v1/sync/checkpoints/${epoch.header.seq}/wraps`);
      const recipients = new Set(wraps.map(({ recipient_key: key }) => String(key)));
      if (!active.every(({ device_key: key }) => recipients.has(key)))
        throw new Error("Wait for the latest membership checkpoint on the PC Devices page");
      const x = await author.appendMarked(Uint8Array.of(0x7b));
      const h = await author.appendMarked(Uint8Array.of(0x7b));
      stdout.write(`C6: X=${x.seq}, H=${h.seq}\n`);
    } finally {
      author.free();
    }
  } finally {
    secret.fill(0);
  }
}
