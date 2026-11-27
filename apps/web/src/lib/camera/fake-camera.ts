/* oxlint-disable eslint/max-classes-per-file, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験用の偽のカメラ。実機の映像の代わりに、track と worker の終了を数える */
import type { DecodeReply, DecodeRequest } from "./qr.worker.ts";
import type { ScanDeps, WorkerLike } from "./scanner.ts";

export class FakeTrack extends EventTarget {
  stopped = 0;
  stop(): void {
    this.stopped += 1;
  }
}

export class FakeWorker implements WorkerLike {
  terminated = 0;
  posted: number[] = [];
  #target = new EventTarget();

  addEventListener(type: "message", listener: (event: MessageEvent<DecodeReply>) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  addEventListener(type: string, listener: (event: never) => void): void {
    this.#target.addEventListener(type, listener as EventListener);
  }

  postMessage(message: DecodeRequest): void {
    this.posted.push(message.id);
  }

  terminate(): void {
    this.terminated += 1;
  }

  /** 直近に送ったフレームの復号結果を返す。 */
  detect(text: string | null): void {
    const data: DecodeReply = { id: this.posted.at(-1) ?? 0, text };
    this.#target.dispatchEvent(Object.assign(new Event("message"), { data }));
  }

  fail(): void {
    this.#target.dispatchEvent(new Event("error"));
  }
}

export interface FakeCamera {
  deps: ScanDeps;
  tracks: FakeTrack[];
  workers: FakeWorker[];
  requests: MediaStreamConstraints[];
  stream: MediaStream;
  /** `manual` のとき、次の読み取りは `ticks` に溜まる。 */
  ticks: (() => void)[];
  /** 許可の応答を保留する。返した関数で許可（stream を返す）する。 */
  hold(): () => void;
  /** 次の getUserMedia を失敗させる。 */
  deny(name: string): void;
  /** `getUserMedia` が使えない（非 HTTPS・機器なし）状態にする。 */
  unavailable(): void;
  allStopped(): boolean;
}

type Mode = "grant" | "hold" | "unavailable" | { deny: string };

export function fakeCamera(options: { manual?: boolean } = {}): FakeCamera {
  const tracks = [new FakeTrack(), new FakeTrack()];
  const stream = { getTracks: () => tracks } as unknown as MediaStream;
  const workers: FakeWorker[] = [];
  const requests: MediaStreamConstraints[] = [];
  const ticks: (() => void)[] = [];
  let mode: Mode = "grant";
  let held: Promise<MediaStream> | undefined;
  return {
    tracks,
    workers,
    requests,
    stream,
    ticks,
    hold() {
      mode = "hold";
      const gate = Promise.withResolvers<MediaStream>();
      held = gate.promise;
      return () => {
        gate.resolve(stream);
      };
    },
    deny(name) {
      mode = { deny: name };
    },
    unavailable() {
      mode = "unavailable";
    },
    allStopped: () => tracks.every((track) => track.stopped > 0),
    deps: {
      getUserMedia(constraints) {
        requests.push(constraints);
        let response: Promise<MediaStream> | undefined;
        if (typeof mode === "object") response = Promise.reject(new DOMException("", mode.deny));
        else if (mode !== "unavailable") {
          response = mode === "hold" && held !== undefined ? held : Promise.resolve(stream);
        }
        return response;
      },
      createWorker() {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
      grab: () => ({ width: 1, height: 1, pixels: new ArrayBuffer(4) }),
      schedule(run) {
        if (options.manual === true) {
          ticks.push(run);
          return () => {
            ticks.length = 0;
          };
        }
        const timer = setTimeout(run, 5);
        return () => {
          clearTimeout(timer);
        };
      },
    },
  };
}
