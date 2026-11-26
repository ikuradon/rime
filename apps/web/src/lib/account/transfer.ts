import type { TransferInfo, TransferList } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { checked, isTransfer, isTransfers } from "./responses.ts";

export async function transfers(api: ApiClient): Promise<TransferList> {
  return checked(await api.request("GET", "/v1/transfers"), isTransfers);
}

export async function transferStatus(api: ApiClient, enrollment: string): Promise<TransferInfo> {
  return checked(await api.request("GET", `/v1/enrollments/${enrollment}/transfer`), isTransfer);
}

export async function completeTransfer(api: ApiClient, enrollment: string): Promise<TransferInfo> {
  return checked(
    await api.request("POST", `/v1/enrollments/${enrollment}/transfer/complete`, {}),
    isTransfer,
  );
}

export async function cancelTransfer(api: ApiClient, transfer: string): Promise<TransferInfo> {
  return checked(await api.request("POST", `/v1/transfers/${transfer}/cancel`, {}), isTransfer);
}
