/* oxlint-disable typescript/no-unsafe-type-assertion -- only the fields connectOutbound reads before creating a job */
import { expect, test, vi } from "vite-plus/test";
import type { PermissionLog } from "../sync/index.ts";
import { shortKey } from "../ui/client-meta.ts";
import type { ConversationContext } from "./conversation.ts";
import { connectOutbound, outboundDisplay } from "./outbound.ts";

const client = "ab".repeat(32);
const uri = (extra = "") =>
  `nostrconnect://${client}?relay=wss%3A%2F%2Frelay.example&secret=s&name=Example${extra}`;

function contextFor(protocol: 1 | 2) {
  const outbound = vi.fn<() => Promise<never>>(() => Promise.reject(new Error("must not start")));
  const context = { jobs: { api: { protocol }, outbound } } as unknown as ConversationContext;
  return { context, outbound };
}

test.each([
  [2, { permissions: { methods: ["get_public_key" as const], kinds: [] } }],
  [1, { template: "basic" as const }],
  [2, { template: "everything" as never }],
])(
  "API %i refuses a grant of the other version before starting any job",
  async (protocol, grant) => {
    const { context, outbound } = contextFor(protocol as 1 | 2);
    await expect(
      connectOutbound(context, "cd".repeat(32), {} as PermissionLog, uri(), grant),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(outbound).not.toHaveBeenCalled();
  },
);

test("the shared history display names the app by its key and keeps only the canonical claims", () => {
  expect(outboundDisplay(client, null)).toEqual({ appName: shortKey(client), method: "connect" });
  expect(
    outboundDisplay(client, " sign_event:1 ,bogus,sign_event:7,nip44_decrypt,sign_event"),
  ).toEqual({
    appName: shortKey(client),
    method: "connect",
    requestedPermissions: "sign_event:1,sign_event:7,nip44_decrypt",
  });
  // 空でない申告から有効な項目が無いときも、「申告あり（空）」として区別する。
  expect(outboundDisplay(client, "bogus").requestedPermissions).toBe(",");
});
