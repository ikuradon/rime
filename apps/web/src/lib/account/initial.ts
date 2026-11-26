import type {
  CreateAccountRequest,
  CreateAccountResponse,
  DeviceList,
  EnrollmentReply,
  EnrollmentTicket,
  KeyPurpose,
  TransferInfo,
  TransferList,
  TakeoverTicket,
} from "@rime/api-types";
import { ApiFailure, DurableRequests, opId, type ApiClient } from "../api/index.ts";
import {
  bindDeviceKeyToAccount,
  createShareStore,
  requestPersistentStorage,
  saveDeviceKey,
  type DbSource,
  type PersistentStorage,
} from "../storage/index.ts";
import {
  decode,
  encode,
  invalidReply,
  message,
  messages,
  start,
  StorageCheck,
} from "./protocol.ts";
import type { AccountWasm, DeviceKey, EnrollmentResult } from "./wasm.ts";

export interface ActivePair {
  pairId: string;
  groupKey: string;
}

export async function rememberDevice(source: DbSource, key: DeviceKey): Promise<void> {
  const bytes = key.export();
  try {
    await saveDeviceKey(source, key.publicKey, bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function createAccount(
  source: DbSource,
  api: ApiClient,
  key: DeviceKey,
  operation: string,
  name: string,
  invite?: string,
): Promise<string> {
  if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
  await rememberDevice(source, key);
  const requests = new DurableRequests(source, api);
  const reply = await requests.post<CreateAccountResponse>(
    operation,
    "/v1/accounts",
    () =>
      ({
        op_id: operation,
        device_key: key.publicKey,
        device_name: name,
        ...(invite === undefined ? {} : { invite_code: invite }),
      }) satisfies CreateAccountRequest,
  );
  if (typeof reply?.account_id !== "string" || !/^[0-9a-f]{64}$/u.test(reply.account_id))
    invalidReply();
  await bindDeviceKeyToAccount(source, key.publicKey, reply.account_id);
  await requests.complete(operation);
  return reply.account_id;
}

type Imported = ReturnType<AccountWasm["importNsec"]>;

/** Keep the attempt across retries. A lost DKG handle requires cancelling its unfinished enrollment. */
export class InitialEnrollment {
  private readonly requests: DurableRequests;
  private readonly round1 = opId();
  private readonly round2 = opId();
  private readonly storageCheck = new StorageCheck();
  private ticket?: EnrollmentTicket;
  private dkg?: ReturnType<AccountWasm["DkgSession"]["start"]>;
  private result?: EnrollmentResult;
  private imported?: Imported;
  private takeover?: { op: string; expires: number; proof: string };
  private running = false;

  constructor(
    private readonly wasm: AccountWasm,
    private readonly source: DbSource,
    private readonly api: ApiClient,
    private readonly accountId: string,
    private readonly purpose: KeyPurpose,
    readonly operation: string,
    private readonly kind: "dkg" | "import" = "dkg",
  ) {
    if (kind === "import" && purpose !== "user") throw new ApiFailure("invalid_request");
    this.requests = new DurableRequests(source, api);
  }

  get enrollmentId(): string | undefined {
    return this.ticket?.enrollment_id;
  }

  async activate(nsec?: string): Promise<ActivePair> {
    if (this.running) throw new ApiFailure("conflict");
    this.running = true;
    try {
      const ticket = (this.ticket ??= await start(
        this.requests,
        this.operation,
        this.kind === "dkg" ? { kind: "dkg", purpose: this.purpose } : { kind: "import" },
      ));
      if (
        ticket.account_id !== this.accountId ||
        ticket.purpose !== this.purpose ||
        ticket.start.kind !== this.kind
      ) {
        invalidReply();
      }
      const id = ticket.enrollment_id;
      const result =
        this.kind === "dkg" ? await this.completeDkg(id) : await this.completeImport(id, nsec);
      const pairId = await this.storageCheck.activate(
        this.wasm,
        this.requests,
        id,
        result,
        createShareStore(this.source),
      );
      const share = result.share;
      try {
        return { pairId, groupKey: share.publicKey };
      } finally {
        share.free();
        await this.clearRequests();
      }
    } finally {
      this.running = false;
    }
  }

  private async completeDkg(id: string): Promise<EnrollmentResult> {
    if (this.result) return this.result;
    const dkg = (this.dkg ??= this.wasm.DkgSession.start(this.purpose, this.accountId, id));
    const first = await message(
      this.requests,
      id,
      this.round1,
      () => ({
        step: "dkg_round1",
        device_package: encode(dkg.round1()),
      }),
      "dkg_round1",
    );
    const second = await message(
      this.requests,
      id,
      this.round2,
      () => ({
        step: "dkg_round2",
        device_package: encode(dkg.round2(decode(first.server_package))),
      }),
      "dkg_round2",
    );
    this.result = dkg.finish(decode(second.server_package));
    return this.result;
  }

  private async completeImport(id: string, nsec: string | undefined): Promise<EnrollmentResult> {
    if (!this.imported) {
      if (nsec === undefined) throw new ApiFailure("invalid_request");
      const expires = this.api.now() + 15 * 60 - 5;
      this.imported = this.wasm.importNsec(
        nsec,
        this.accountId,
        id,
        this.api.origin,
        BigInt(expires),
      );
      this.takeover = { op: opId(), expires, proof: encode(this.imported.takeover) };
    }
    const imported = this.imported;
    await message(
      this.requests,
      id,
      this.round1,
      () => ({
        step: "import_shares",
        for_server: encode(imported.forServer),
      }),
      "accepted",
    );
    return imported;
  }

  /** Call after key_in_use and after the owner has approved a takeover. */
  requestTakeover(nsec?: string): Promise<TakeoverTicket> {
    const id = this.enrollmentId;
    if (id === undefined || !this.takeover) throw new ApiFailure("invalid_request");
    if (this.takeover.expires <= this.api.now() && nsec !== undefined) {
      const expires = this.api.now() + 15 * 60 - 5;
      const fresh = this.wasm.importNsec(
        nsec,
        this.accountId,
        id,
        this.api.origin,
        BigInt(expires),
      );
      try {
        this.takeover = { op: opId(), expires, proof: encode(fresh.takeover) };
      } finally {
        fresh.free();
      }
    }
    const { op, proof, expires } = this.takeover;
    return this.requests.post(op, `/v1/enrollments/${id}/takeover`, () => ({
      op_id: op,
      proof,
      expires_at: expires,
    }));
  }

  async cancel(): Promise<void> {
    if (this.running) throw new ApiFailure("conflict");
    if (this.enrollmentId !== undefined) await cancelEnrollment(this.api, this.enrollmentId);
    await this.storageCheck.clear(this.requests);
    await this.clearRequests();
  }

  private async clearRequests(): Promise<void> {
    await this.requests.complete(this.operation);
    await this.requests.complete(this.round1);
    await this.requests.complete(this.round2);
    if (this.takeover) await this.requests.complete(this.takeover.op);
  }

  free(): void {
    this.dkg?.free();
    this.result?.free();
    this.imported?.free();
  }
}

export async function accountReady(
  api: ApiClient,
  account: string,
  storage?: PersistentStorage,
): Promise<boolean> {
  const list = await devices(api);
  if (
    list.account_id !== account ||
    !list.devices.some(
      (device) => device.device_key === api.signer?.publicKey && device.state === "active",
    )
  ) {
    invalidReply();
  }
  return requestPersistentStorage(storage);
}

export function devices(api: ApiClient): Promise<DeviceList> {
  return api.request("GET", "/v1/devices");
}

export async function cancelEnrollment(api: ApiClient, id: string): Promise<void> {
  const reply = await api.request<EnrollmentReply>("POST", messages(id), {
    step: "cancel",
  });
  if (reply?.step !== "cancelled") invalidReply();
}

export function transfers(api: ApiClient): Promise<TransferList> {
  return api.request("GET", "/v1/transfers");
}

export function transferStatus(api: ApiClient, enrollment: string): Promise<TransferInfo> {
  return api.request("GET", `/v1/enrollments/${enrollment}/transfer`);
}

export function completeTransfer(api: ApiClient, enrollment: string): Promise<TransferInfo> {
  return api.request("POST", `/v1/enrollments/${enrollment}/transfer/complete`, {});
}

export function cancelTransfer(api: ApiClient, transfer: string): Promise<TransferInfo> {
  return api.request("POST", `/v1/transfers/${transfer}/cancel`, {});
}
