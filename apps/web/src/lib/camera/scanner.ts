import type { DecodeReply, DecodeRequest } from "./qr.worker.ts";

/** 画面に出す理由。内容（映像・文字列）は含めない。 */
export type ScanFailure = "denied" | "no-device" | "busy" | "unsupported" | "failed";

export interface WorkerLike {
  addEventListener(type: "message", listener: (event: MessageEvent<DecodeReply>) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  postMessage(message: DecodeRequest, transfer: Transferable[]): void;
  terminate(): void;
}

export interface Frame {
  width: number;
  height: number;
  pixels: ArrayBuffer;
}

export interface ScanDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> | undefined;
  /** 同一 origin の静的ファイルから module worker を起動する。 */
  createWorker(): WorkerLike;
  /** video の現在のフレーム。まだ読めなければ null。 */
  grab(video: HTMLVideoElement): Frame | null;
  /** 次の読み取りまで待つ。返した関数で取り消す。 */
  schedule(run: () => void): () => void;
}

export interface ScanHandlers {
  onText(text: string): void;
  onFailure(reason: ScanFailure): void;
}

const MAX_WIDTH = 640;

function canvasGrab(video: HTMLVideoElement): Frame | null {
  const { videoWidth, videoHeight } = video;
  if (videoWidth === 0 || videoHeight === 0) return null;
  const scale = Math.min(1, MAX_WIDTH / videoWidth);
  const width = Math.round(videoWidth * scale);
  const height = Math.round(videoHeight * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null) return null;
  context.drawImage(video, 0, 0, width, height);
  return { width, height, pixels: context.getImageData(0, 0, width, height).data.buffer };
}

export function browserDeps(): ScanDeps {
  return {
    getUserMedia: (constraints) =>
      window.isSecureContext && navigator.mediaDevices !== undefined
        ? navigator.mediaDevices.getUserMedia(constraints)
        : undefined,
    // Vite が本番出力で同一 origin の独立した JS ファイルにする（設計 4.5.1）。
    createWorker: () =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Worker は WorkerLike の上位互換
      new Worker(new URL("./qr.worker.ts", import.meta.url), { type: "module" }),
    grab: canvasGrab,
    schedule: (run) => {
      const timer = setTimeout(run, 120);
      return () => {
        clearTimeout(timer);
      };
    },
  };
}

export function classifyFailure(error: unknown): ScanFailure {
  // DOMException は realm によって Error を継承しない（jsdom など）。名前だけを見る。
  const name =
    typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no-device";
  if (name === "NotReadableError" || name === "AbortError") return "busy";
  return "failed";
}

/**
 * 一回の読み取り。呼び出すのは利用者の操作の後だけ。成功・取消・離脱・失敗のどれでも
 * track と worker を終え、権限要求中に stop されたら、後から届いた stream もすぐ止める。
 */
export class QrScan {
  #deps: ScanDeps;
  #handlers: ScanHandlers;
  #state: "idle" | "running" | "stopped" = "idle";
  #stream: MediaStream | undefined;
  #worker: WorkerLike | undefined;
  #cancelTimer: (() => void) | undefined;
  #pending = false;
  #sequence = 0;

  constructor(deps: ScanDeps, handlers: ScanHandlers) {
    this.#deps = deps;
    this.#handlers = handlers;
  }

  get active(): boolean {
    return this.#state === "running";
  }

  async start(video: HTMLVideoElement): Promise<void> {
    if (this.#state !== "idle") return;
    this.#state = "running";
    let stream: MediaStream;
    try {
      const request = this.#deps.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      if (request === undefined) {
        this.#fail("no-device");
        return;
      }
      stream = await request;
    } catch (error) {
      this.#fail(classifyFailure(error));
      return;
    }
    if (this.#state !== "running") {
      // 許可の応答が離脱・取消の後に届いた。
      stopAll(stream);
      return;
    }
    this.#stream = stream;
    for (const track of stream.getTracks()) {
      track.addEventListener("ended", () => {
        this.#fail("failed");
      });
    }
    try {
      video.muted = true;
      video.setAttribute("playsinline", "");
      video.srcObject = stream;
      await video.play();
      if (this.#state !== "running") return;
      const worker = this.#deps.createWorker();
      this.#worker = worker;
      worker.addEventListener("message", (event) => {
        this.#onReply(event.data);
      });
      worker.addEventListener("error", () => {
        this.#fail("failed");
      });
      this.#loop(video);
    } catch {
      this.#fail("failed");
    }
  }

  #loop(video: HTMLVideoElement): void {
    this.#cancelTimer = this.#deps.schedule(() => {
      if (this.#state !== "running") return;
      // タイマーの中の例外（Canvas の読み出し・worker への転送・再スケジュール）も失敗として止める。
      try {
        this.#tick(video);
        this.#loop(video);
      } catch {
        this.#fail("failed");
      }
    });
  }

  #tick(video: HTMLVideoElement): void {
    if (this.#pending) return;
    const frame = this.#deps.grab(video);
    if (frame === null || this.#worker === undefined) return;
    this.#pending = true;
    this.#sequence += 1;
    this.#worker.postMessage({ id: this.#sequence, ...frame }, [frame.pixels]);
  }

  #onReply(reply: DecodeReply): void {
    this.#pending = false;
    // 二重検出: 最初の一件で止め、以降の応答は捨てる。
    if (this.#state !== "running" || reply.text === null || reply.text === "") return;
    this.stop();
    this.#handlers.onText(reply.text);
  }

  #fail(reason: ScanFailure): void {
    if (this.#state === "stopped") return;
    this.stop();
    this.#handlers.onFailure(reason);
  }

  /** 取消・離脱・成功で呼ぶ。何度呼んでもよい。 */
  stop(): void {
    this.#state = "stopped";
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
    if (this.#worker !== undefined) {
      this.#worker.terminate();
      this.#worker = undefined;
    }
    if (this.#stream !== undefined) {
      stopAll(this.#stream);
      this.#stream = undefined;
    }
  }
}

function stopAll(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}
