import type { EnrollmentTicket, KeyPurpose, TakeoverTicket } from "@rime/api-types";
import { ApiFailure, DurableRequests, jsonBytes, opId, type ApiClient } from "../api/index.ts";
import { createShareStore, limitRegistration, type DbSource } from "../storage/index.ts";
import {
  decode,
  encode,
  invalidReply,
  message,
  messages,
  start,
  StorageCheck,
} from "./protocol.ts";
import { retryPost } from "../api/durable.ts";
import { checked, expectStep, isTakeover } from "./responses.ts";
import { wasmCall, type AccountWasm, type EnrollmentMaterial } from "./wasm.ts";

export interface ActivePair {
  pairId: string;
  groupKey: string;
}

interface TakeoverProof {
  op: string;
  expires: number;
  proof: string;
}

/** Keep the attempt across retries. A lost DKG handle requires cancelling its unfinished enrollment. */
export class InitialEnrollment {
  private readonly requests: DurableRequests;
  private readonly round1 = opId();
  private readonly round2 = opId();
  private readonly storageCheck = new StorageCheck();
  private ticket?: EnrollmentTicket;
  private dkg: ReturnType<AccountWasm["DkgSession"]["start"]> | undefined;
  private material: EnrollmentMaterial | undefined;
  private secondPackage: string | undefined;
  private importBytes: Uint8Array | undefined;
  private takeover: TakeoverProof | undefined;
  private running = false;
  private abandoned = false;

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

  /** 登録を始めて ID を得る（再送しても同じ）。画面が ID を先に保存して、再読み込みのあとに状態を取り直せるようにする。 */
  begin(): Promise<EnrollmentTicket> {
    return this.getTicket();
  }

  async activate(nsec?: string): Promise<ActivePair> {
    if (this.running) throw new ApiFailure("conflict");
    if (this.abandoned) throw new ApiFailure("enrollment_closed");
    this.running = true;
    try {
      const { enrollment_id: id } = await this.getTicket();
      const result =
        this.kind === "dkg" ? await this.completeDkg(id) : await this.completeImport(id, nsec);
      const pairId = await this.storageCheck.activate(
        this.wasm,
        this.requests,
        id,
        result,
        createShareStore(this.source),
      );
      await this.clearRequests();
      return { pairId, groupKey: result.share.publicKey };
    } finally {
      this.running = false;
    }
  }

  private async getTicket(): Promise<EnrollmentTicket> {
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
    if (this.ticket === ticket)
      limitRegistration(this.source, this.api.millisecondsUntil(ticket.expires_at));
    return ticket;
  }

  /** Recover the ticket of a saved start operation after a reload. */
  async resume(): Promise<EnrollmentTicket | undefined> {
    if (this.ticket) return this.ticket;
    return (await this.requests.has(this.operation)) ? this.getTicket() : undefined;
  }

  private async completeDkg(id: string): Promise<EnrollmentMaterial> {
    if (this.material) return this.material;
    const dkg = (this.dkg ??= wasmCall(() =>
      this.wasm.DkgSession.start(this.purpose, this.accountId, id),
    ));
    const first = await message(
      this.requests,
      id,
      this.round1,
      () => ({
        step: "dkg_round1",
        device_package: encode(wasmCall(() => dkg.round1())),
      }),
      "dkg_round1",
    );
    const firstPackage = decode(first.server_package);
    this.secondPackage ??= encode(wasmCall(() => dkg.round2(firstPackage), "invalid_response"));
    const second = expectStep(
      await this.requests.postPrivate(this.round2, messages(id), {
        step: "dkg_round2",
        device_package: this.secondPackage,
      }),
      "dkg_round2",
    );
    const secondPackage = decode(second.server_package);
    const result = wasmCall(() => dkg.finish(secondPackage), "invalid_response");
    this.material = { share: result.share, binding: result.binding };
    result.free();
    this.secondPackage = undefined;
    return this.material;
  }

  private prepareImport(id: string, nsec: string): EnrollmentMaterial {
    const expires = this.api.now() + 15 * 60 - 5;
    const imported = wasmCall(() =>
      this.wasm.importNsec(nsec, this.accountId, id, this.api.origin, BigInt(expires)),
    );
    try {
      const server = wasmCall(() => imported.forServer);
      try {
        this.takeover = { op: opId(), expires, proof: encode(wasmCall(() => imported.takeover)) };
        this.importBytes = jsonBytes({ step: "import_shares", for_server: encode(server) });
        return { share: imported.share, binding: imported.binding };
      } finally {
        server.fill(0);
      }
    } finally {
      imported.free();
    }
  }

  private async completeImport(id: string, nsec: string | undefined): Promise<EnrollmentMaterial> {
    if (!this.material) {
      if (nsec === undefined) throw new ApiFailure("invalid_request");
      this.material = this.prepareImport(id, nsec);
    }
    const bytes = this.importBytes;
    if (bytes) {
      const reply = expectStep(await retryPost(this.api, messages(id), bytes), "accepted");
      if (reply.pair_id !== this.material.share.pairId) invalidReply();
      bytes.fill(0);
      this.importBytes = undefined;
    }
    return this.material;
  }

  /** Call after key_in_use and after the owner has approved a takeover. */
  async requestTakeover(nsec?: string): Promise<TakeoverTicket> {
    if (this.running) throw new ApiFailure("conflict");
    if (this.abandoned) throw new ApiFailure("enrollment_closed");
    this.running = true;
    try {
      return await this.requestTransfer(nsec);
    } finally {
      this.running = false;
    }
  }

  private async requestTransfer(nsec: string | undefined): Promise<TakeoverTicket> {
    const id = this.enrollmentId;
    const saved = this.takeover;
    if (id === undefined || !saved) throw new ApiFailure("invalid_request");
    // An already accepted op can be replayed even after its proof expires.
    try {
      return await this.submitTakeover(id, saved);
    } catch (error) {
      if (
        !(error instanceof ApiFailure) ||
        error.code !== "bad_request" ||
        saved.expires > this.api.now() ||
        nsec === undefined
      )
        throw error;
    }
    const expires = this.api.now() + 15 * 60 - 5;
    const fresh = wasmCall(() =>
      this.wasm.importNsec(nsec, this.accountId, id, this.api.origin, BigInt(expires)),
    );
    try {
      await this.requests.complete(saved.op);
      this.takeover = { op: opId(), expires, proof: encode(wasmCall(() => fresh.takeover)) };
      return await this.submitTakeover(id, this.takeover);
    } finally {
      fresh.free();
    }
  }

  private async submitTakeover(
    id: string,
    { op, proof, expires }: TakeoverProof,
  ): Promise<TakeoverTicket> {
    return checked(
      await this.requests.postPrivate(op, `/v1/enrollments/${id}/takeover`, {
        op_id: op,
        proof,
        expires_at: expires,
      }),
      isTakeover,
    );
  }

  async abandon(): Promise<void> {
    if (this.running) throw new ApiFailure("conflict");
    this.running = true;
    this.abandoned = true;
    try {
      // Cancellation can be retried with the public ticket even if the RPC fails.
      this.free();
      const ticket = await this.resume().catch(ignoreClosed);
      if (ticket) {
        const target = messages(ticket.enrollment_id);
        await cancelEnrollment(this.api, ticket.enrollment_id).catch(ignoreClosed);
        await this.requests.forgetTarget(target);
        await this.requests.forgetTarget(`/v1/enrollments/${ticket.enrollment_id}/takeover`);
      }
      await this.clearRequests();
    } finally {
      this.running = false;
    }
  }

  cancel(): Promise<void> {
    return this.abandon();
  }

  private async clearRequests(): Promise<void> {
    await this.requests.complete(this.operation);
    await this.requests.complete(this.round1);
    await this.requests.complete(this.round2);
    if (this.takeover) await this.requests.complete(this.takeover.op);
  }

  free(): void {
    this.importBytes?.fill(0);
    this.importBytes = undefined;
    this.secondPackage = undefined;
    this.takeover = undefined;
    this.dkg?.free();
    this.dkg = undefined;
    this.material?.share.free();
    this.material?.binding.free();
    this.material = undefined;
  }
}

function ignoreClosed(error: unknown): null {
  if (error instanceof ApiFailure && ["enrollment_closed", "not_found"].includes(error.code))
    return null;
  throw error;
}

export async function cancelEnrollment(api: ApiClient, id: string): Promise<void> {
  expectStep(await api.request("POST", messages(id), { step: "cancel" }), "cancelled");
}
