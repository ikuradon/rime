// Replaces only the page's account boot (`account-flow.ts` `boot`) in the Chromium landing fixture
// (`test-confirmation-click.mjs --push-drop-landing`, R1d-2 body). Everything else is the product API 2 build: the
// root layout, the approval watcher, the banner and band, and the confirmation page. The account and device are the
// ones the worker fixture (`test-confirmation-session.ts`) saves its waiting approval for. There is no server: the
// only request answered is the job outcome, from the form the worker saved (as the fixture worker's own outcome).
import type { DeviceList, JobOutcome } from "@rime/api-types";
import type { Account, Boot } from "../src/lib/ui/account-flow.ts";
import type { Runtime } from "../src/lib/ui/runtime.ts";
import { SharedMailbox } from "../src/lib/worker/shared-mailbox.ts";

const account = "c".repeat(64);
const device = "e".repeat(64);
const unavailable = () => Promise.reject(new Error("the landing fixture page has no server"));

export function boot(rt: Runtime): Promise<Boot> {
  const mailbox = new SharedMailbox(rt.db);
  const request = async (method: string, path: string): Promise<JobOutcome> => {
    const job = /^\/v1\/jobs\/([0-9a-f]{64})\/outcome$/u.exec(path)?.[1];
    if (method !== "GET" || job === undefined) return unavailable();
    const row = await mailbox.read({ account, device, job });
    if (row?.phase !== "ready") return unavailable();
    return {
      state: "awaiting_approval",
      job_id: job,
      approval: { fence: row.fence, deadline: row.deadline },
      session_applied: false,
    };
  };
  const api = {
    protocol: 2,
    origin: location.origin,
    now: () => Math.floor(Date.now() / 1000),
    request,
    withSignal: () => api,
    withRequestTimeout: () => api,
    interruptOnAbort: () => api,
  };
  const list: DeviceList = {
    account_id: account,
    user_key: "1".repeat(64),
    signer_key: "2".repeat(64),
    devices: [
      {
        device_key: device,
        name: "fixture",
        kind: "browser",
        state: "active",
        created_at: 1_790_000_000,
        pairs: [],
      },
    ],
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fixture fills only what the landing path reads
  const ready = {
    rt,
    key: { publicKey: device, free: () => {} },
    api,
    accountId: account,
    identity: { accountId: account },
    log: {},
  } as unknown as Account;
  return Promise.resolve({ kind: "ready", account: ready, list });
}
