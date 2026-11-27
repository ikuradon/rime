/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 偽の video と偽のカメラで状態遷移を数える */
import { describe, expect, test, vi } from "vite-plus/test";
import { FakeWorker, fakeCamera } from "./fake-camera.ts";
import { classifyFailure, QrScan, type ScanFailure } from "./scanner.ts";

function setup() {
  const camera = fakeCamera({ manual: true });
  const texts: string[] = [];
  const failures: ScanFailure[] = [];
  const scan = new QrScan(camera.deps, {
    onText: (text) => {
      texts.push(text);
    },
    onFailure: (reason) => {
      failures.push(reason);
    },
  });
  const play = vi.fn<() => Promise<void>>().mockResolvedValue();
  const video = {
    muted: false,
    srcObject: null as MediaStream | null,
    setAttribute: vi.fn<() => void>(),
    play,
  };
  return { scan, camera, texts, failures, video, element: video as unknown as HTMLVideoElement };
}

describe("QrScan", () => {
  test("asks for the rear camera without audio and decodes through a worker", async () => {
    const { scan, camera, video, element, texts } = setup();
    await scan.start(element);
    expect(camera.requests).toEqual([
      { video: { facingMode: { ideal: "environment" } }, audio: false },
    ]);
    expect(video.srcObject).toBe(camera.stream);
    expect(video.muted).toBe(true);
    camera.ticks[0]?.();
    expect(camera.workers[0]?.posted).toEqual([1]);
    camera.workers[0]?.detect("hello");
    expect(texts).toEqual(["hello"]);
  });

  test("success stops every track and terminates the worker", async () => {
    const { scan, camera, element } = setup();
    await scan.start(element);
    camera.ticks[0]?.();
    camera.workers[0]?.detect("x");
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers[0]?.terminated).toBe(1);
    expect(scan.active).toBe(false);
  });

  test("a second detection after the first is ignored", async () => {
    const { scan, camera, element, texts } = setup();
    await scan.start(element);
    camera.ticks[0]?.();
    camera.workers[0]?.detect("first");
    camera.workers[0]?.detect("second");
    expect(texts).toEqual(["first"]);
  });

  test("frames without a code keep scanning; only one frame is in flight", async () => {
    const { scan, camera, element, texts } = setup();
    await scan.start(element);
    camera.ticks[0]?.();
    camera.ticks[1]?.();
    expect(camera.workers[0]?.posted).toEqual([1]);
    camera.workers[0]?.detect(null);
    camera.ticks[2]?.();
    expect(camera.workers[0]?.posted).toEqual([1, 2]);
    expect(texts).toEqual([]);
  });

  test("cancel stops tracks and the worker, and a repeated cancel is harmless", async () => {
    const { scan, camera, element, texts, failures } = setup();
    await scan.start(element);
    scan.stop();
    scan.stop();
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers[0]?.terminated).toBe(1);
    expect(texts).toEqual([]);
    expect(failures).toEqual([]);
  });

  test("leaving while the permission prompt is open still stops the late stream", async () => {
    const { scan, camera, element, video, texts } = setup();
    const grant = camera.hold();
    const started = scan.start(element);
    scan.stop();
    grant();
    await started;
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers).toHaveLength(0);
    expect(video.srcObject).toBeNull();
    expect(texts).toEqual([]);
  });

  test("a second start while running does not open a second stream", async () => {
    const { scan, camera, element } = setup();
    await Promise.all([scan.start(element), scan.start(element)]);
    expect(camera.requests).toHaveLength(1);
  });

  test("a start after stop does nothing", async () => {
    const { scan, camera, element } = setup();
    scan.stop();
    await scan.start(element);
    expect(camera.requests).toHaveLength(0);
  });

  test("a denied permission reports the reason and opens nothing", async () => {
    const { scan, camera, element, failures } = setup();
    camera.deny("NotAllowedError");
    await scan.start(element);
    expect(failures).toEqual(["denied"]);
    expect(camera.workers).toHaveLength(0);
  });

  test("an insecure context or missing mediaDevices is reported as no camera", async () => {
    const { scan, camera, element, failures } = setup();
    camera.unavailable();
    await scan.start(element);
    expect(failures).toEqual(["no-device"]);
  });

  test("a track that ends (lock screen, unplug) fails the scan and stops everything", async () => {
    const { scan, camera, element, failures } = setup();
    await scan.start(element);
    camera.tracks[0]?.dispatchEvent(new Event("ended"));
    expect(failures).toEqual(["failed"]);
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers[0]?.terminated).toBe(1);
  });

  test("a worker error fails the scan and stops everything", async () => {
    const { scan, camera, element, failures } = setup();
    await scan.start(element);
    camera.workers[0]?.fail();
    expect(failures).toEqual(["failed"]);
    expect(camera.allStopped()).toBe(true);
  });

  test("a video that cannot play fails the scan and stops the tracks", async () => {
    const { scan, camera, element, failures, video } = setup();
    video.play.mockRejectedValue(new Error("x"));
    await scan.start(element);
    expect(failures).toEqual(["failed"]);
    expect(camera.allStopped()).toBe(true);
  });
});

describe("a failure inside the frame timer", () => {
  test.each([
    [
      "the frame read throws",
      (camera: ReturnType<typeof fakeCamera>) => {
        camera.deps.grab = () => {
          throw new Error("canvas");
        };
      },
    ],
    [
      "posting to the worker throws",
      (camera: ReturnType<typeof fakeCamera>) => {
        camera.deps.createWorker = () => {
          const worker = new FakeWorker();
          worker.postMessage = () => {
            throw new Error("clone");
          };
          camera.workers.push(worker);
          return worker;
        };
      },
    ],
  ])("%s: stops every track and the worker and reports once", async (_name, inject) => {
    const { scan, camera, element, failures, texts } = setup();
    inject(camera);
    await scan.start(element);
    camera.ticks[0]?.();
    camera.ticks[0]?.();
    expect(failures).toEqual(["failed"]);
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers[0]?.terminated).toBe(1);
    expect(scan.active).toBe(false);
    expect(texts).toEqual([]);
  });

  test("a throwing reschedule is also a failure", async () => {
    const { scan, camera, element, failures } = setup();
    await scan.start(element);
    camera.deps.schedule = () => {
      throw new Error("timer");
    };
    camera.ticks[0]?.();
    expect(failures).toEqual(["failed"]);
    expect(camera.allStopped()).toBe(true);
    expect(camera.workers[0]?.terminated).toBe(1);
  });
});

test("classifyFailure maps the getUserMedia errors", () => {
  expect(classifyFailure(new DOMException("", "NotAllowedError"))).toBe("denied");
  expect(classifyFailure(new DOMException("", "NotFoundError"))).toBe("no-device");
  expect(classifyFailure(new DOMException("", "NotReadableError"))).toBe("busy");
  expect(classifyFailure(new Error("x"))).toBe("failed");
});
