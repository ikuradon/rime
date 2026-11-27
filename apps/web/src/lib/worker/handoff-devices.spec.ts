import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { accountId, job, jobId } from "./handler-support.ts";
import { CountingServer } from "./handoff-e2e-server.ts";
import { rig } from "./handoff-e2e-support.ts";
import { jobLockName, type Approval } from "../ui/confirm-contract.ts";

const allow = {
  kind: "allow",
  permissions: { methods: ["get_public_key"], kinds: [] },
} satisfies Approval;
const tick = () => vi.advanceTimersByTimeAsync(10);

function twoDevices(stopAfterDecision = false) {
  const server = new CountingServer();
  const clock = { now: 1000 };
  const a = rig(
    { askDeadline: 1900 },
    { shared: { device: "A", server, clock }, hangAfterDecision: stopAfterDecision },
  );
  const b = rig({ askDeadline: 1900 }, { shared: { device: "B", server, clock } });
  a.controller.start();
  b.controller.start();
  return { a, b, server, clock };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("the competing device clears its notice and the owner's approval reaches the client", async () => {
  const { a, b, server } = twoDevices();
  const owner = a.handler.handle(job);
  await tick();
  await b.handler.handle(job);
  expect(a.controller.state.phase).toBe("ready");
  expect(b.controller.state.phase).toBe("waiting");
  expect(a.notificationLog).toEqual(["show", "ask"]);
  expect(b.notificationLog).toEqual(["show", "close"]);
  expect(b.notifications.size).toBe(0);
  expect(b.channel.sentBySw.map((message) => message.type)).toEqual(["approval.released"]);
  a.controller.decide(allow);
  await owner;
  expect(await server.clientReply).toEqual(allow);
  expect(server).toMatchObject({ claims: 2, decisions: 1, completes: 1 });
  expect(a.notifications.size).toBe(0);
});

it("after the owner stops, redelivery lets the competing device claim and ask anew", async () => {
  const { a, b, server, clock } = twoDevices(true);
  void a.handler.handle(job);
  await tick();
  await b.handler.handle(job);
  expect(b.notifications.size).toBe(0);
  a.controller.decide(allow);
  await tick();
  expect(a.controller.state.phase).toBe("accepted");
  expect(server.decisions).toBe(0);
  a.locks.forceRelease(jobLockName(accountId, jobId));
  a.restartSw();
  clock.now += 29;
  expect(server.canRedeliver(clock.now)).toBe(false);
  clock.now += 1;
  expect(server.canRedeliver(clock.now)).toBe(true);
  const retry = b.handler.handle(job);
  await tick();
  expect(b.notificationLog).toEqual(["show", "close", "show", "ask"]);
  expect(b.controller.state.phase).toBe("ready");
  b.controller.decide(allow);
  await retry;
  expect(await server.clientReply).toEqual(allow);
  expect(server).toMatchObject({ claims: 3, decisions: 1, completes: 1, releases: 0 });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(a.controller.state.phase).toBe("done");
  expect(b.notifications.size).toBe(0);
});
