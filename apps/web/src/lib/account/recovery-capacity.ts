import type { DeviceInfo } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { devices } from "./devices.ts";
import { BrowserSlotsFull, failure } from "./recovery-state.ts";
import { cancelRevocation, revokeDevice } from "./revocation.ts";

// The server uses rime_core::sync::MAX_BROWSERS for admission.
export const MAX_RECOVERY_BROWSERS = 128;

export class RecoveryCapacity {
  private blocked: { recipient: string; browsers: DeviceInfo[] } | undefined;

  constructor(
    private readonly account: string,
    private readonly kit: string,
  ) {}

  private async roster(api: ApiClient, recipient: string) {
    const list = await devices(api);
    if (list.account_id !== this.account) failure();
    const kit = list.devices.find((entry) => entry.device_key === this.kit);
    if (
      kit?.kind !== "recovery_kit" ||
      (kit.state !== "active" &&
        !(kit.state === "revocation_pending" && (kit.revocation_at ?? 0) > api.now()))
    ) {
      throw new ApiFailure("forbidden");
    }
    const slots = list.devices.filter(
      (entry) =>
        entry.device_key !== recipient &&
        entry.kind === "browser" &&
        (entry.state === "active" || entry.state === "enrolling"),
    );
    // Enrolling rows do not expose their deadlines. Only inspect this count
    // after the server actually rejected an enrollment.
    const browsers = slots.filter((entry) => entry.state === "active");
    return { kit, full: slots.length >= MAX_RECOVERY_BROWSERS, browsers };
  }

  async rejectAdmission(api: ApiClient, cause: unknown, recipient: string): Promise<never> {
    if (!(cause instanceof ApiFailure && cause.code === "conflict" && cause.status === 409))
      throw cause;
    const { full, browsers } = await this.roster(api, recipient);
    if (!full || browsers.length === 0) throw cause;
    this.blocked = { recipient, browsers };
    throw new BrowserSlotsFull(browsers);
  }

  async revokeLostBrowser(api: ApiClient, key: string): Promise<boolean> {
    const blocked = this.blocked;
    if (blocked === undefined) failure();
    this.requireBrowser(blocked.browsers, key);
    let roster = await this.roster(api, blocked.recipient);
    if (roster.full && roster.kit.state === "revocation_pending") {
      this.requireBrowser(roster.browsers, key);
      await cancelRevocation(api, this.kit);
      roster = await this.roster(api, blocked.recipient);
    }
    if (roster.full) {
      this.requireBrowser(roster.browsers, key);
      if (roster.kit.state !== "active") failure();
      if ((await revokeDevice(api, key)).state !== "revoked") failure();
    }
    this.blocked = undefined;
    return roster.full;
  }

  private requireBrowser(browsers: DeviceInfo[], key: string): void {
    if (!browsers.some((entry) => entry.device_key === key)) failure();
  }
}
