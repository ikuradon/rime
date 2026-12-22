import {
  currentStores,
  observeCurrentDevice,
  sameActiveDevice,
  sameCurrentDevice,
  type CurrentDeviceRef,
} from "./current-device.ts";
import { onSuccess, transact, write, type DbSource } from "./db.ts";
import { recoveryBrowserKey } from "./recipient-reservation.ts";
import { STORES } from "./schema.ts";

/**
 * 復旧の後の「失くした端末はどれか」の問い（docs/architecture.md 4.7）。復旧したブラウザであることは、既にある復旧の
 * 印（`recovery-browser`）が示す。ここで足すのは答えの行だけで、行が無ければ「まだ答えていない」とみなす（途中で
 * 止まっても、忘れずにもう一度たずねる）。答えはこの端末鍵に結び付け、次の復旧の後は改めてたずねる。
 */
export interface RecoveryFollowup {
  /** この問いが属する、復旧した端末。 */
  ref: CurrentDeviceRef;
  answered: boolean;
}

function answerKey(origin: string): string {
  return `recovery-answered:${origin}`;
}

function belongsTo(value: unknown, key: string): boolean {
  return (
    typeof value === "object" && value !== null && "deviceKey" in value && value.deviceKey === key
  );
}

/** このブラウザの現在の端末が、復旧を終えたものなら、その問いの状態。違えば `undefined`。 */
export async function recoveryFollowup(
  source: DbSource,
  origin: string,
): Promise<RecoveryFollowup | undefined> {
  const ref = await observeCurrentDevice(source, origin);
  if (ref === undefined || ref.reserved || ref.account === undefined) return undefined;
  return transact<RecoveryFollowup | undefined>(
    source,
    currentStores,
    "readonly",
    undefined,
    (tx, done) => {
      const visit = (): void => {
        const meta = tx.objectStore(STORES.meta);
        onSuccess<unknown>(meta.get(recoveryBrowserKey(origin)), (marker) => {
          if (!belongsTo(marker, ref.key)) return;
          onSuccess<unknown>(meta.get(answerKey(origin)), (answer) => {
            done({ ref, answered: belongsTo(answer, ref.key) });
          });
        });
      };
      sameCurrentDevice(tx, source, ref, visit, true);
    },
  );
}

/**
 * 答えたことを保存する。その間にこのブラウザの端末が替わった・失効したら、保存せず `false`。今の端末に結び付いた設定を
 * `meta` に一行だけ書くので、範囲と照合が同じ `notification-settings` の書き込みを使う（通知の設定の行には触れない）。
 */
export function answerRecovery(source: DbSource, { ref }: RecoveryFollowup): Promise<boolean> {
  return write<boolean>(source, "notification-settings", false, (tx, done) => {
    sameActiveDevice(tx, source, ref, () => {
      tx.objectStore(STORES.meta).put({ deviceKey: ref.key }, answerKey(ref.origin));
      done(true);
    });
  });
}
