// F9 の作り直す状態（docs/i6-log-repair.md「権限と一回性」）。P を上限にし、自動許可・保留・短時間許可を閉じ、
// block と確定済みの履歴は残す。書いた候補は通常の読み手で読み直せる。
import { expect, it } from "vite-plus/test";
import { readCheckpoint } from "./checkpoint.ts";
import { repairedCheckpoint, repairedState } from "./repair-state.ts";
import { emptySharedState } from "./shared-state.ts";
import { emptyState, type State } from "./state.ts";
import { updateRequired } from "./wire.ts";
import { emptyPolicyState } from "./policy-record.ts";

const head = { seq: 9, hash: "09".repeat(32) };
const connected = "c1".repeat(32);
const blocked = "c2".repeat(32);
const later = "c3".repeat(32);

function previous(): State {
  const state = emptyState();
  state.clients.set(connected, {
    connected: true,
    connectionSeq: 2,
    blocked: false,
    blockSeq: 0,
    permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] },
    permissionSeq: 2,
    narrowingSeq: 2,
    permissionsV2: { signKinds: [1], crypto: [] },
  });
  state.clients.set(blocked, {
    connected: false,
    connectionSeq: 1,
    blocked: true,
    blockSeq: 3,
    permissions: { methods: [], kinds: [] },
    permissionSeq: 1,
    narrowingSeq: 3,
  });
  state.secrets.add("5e".repeat(32));
  state.shared = emptySharedState();
  return state;
}

it("closes every permission and keeps blocks, including a readable block from the range", () => {
  const state = repairedState(previous(), new Map([[later, 8]]), head);
  expect(state.clients.get(connected)).toEqual({
    connected: false,
    connectionSeq: 2,
    blocked: false,
    blockSeq: 0,
    permissions: { methods: [], kinds: [] },
    permissionSeq: 2,
    narrowingSeq: 9,
  });
  expect(state.clients.get(blocked)).toMatchObject({ blocked: true, blockSeq: 3 });
  expect(state.clients.get(later)).toMatchObject({ blocked: true, blockSeq: 8, connected: false });
  expect(state.secrets.size).toBe(0);
  expect(state.pending.size).toBe(0);
  expect(state.requests.size).toBe(0);
});

it("does not change P's state", () => {
  const source = previous();
  repairedState(source, new Map(), head);
  expect(source.clients.get(connected)?.connected).toBe(true);
  expect(source.secrets.size).toBe(1);
});

it("writes a candidate that the ordinary checkpoint reader accepts", () => {
  const plain = repairedCheckpoint(repairedState(previous(), new Map([[later, 8]]), head), 2);
  const read = readCheckpoint(
    { state: plain, provisionalCount: 0, provisionalAt: () => {} },
    head,
    undefined,
    undefined,
    3,
  );
  expect([...read.clients.keys()].toSorted()).toEqual([connected, blocked, later].toSorted());
  expect(read.clients.get(connected)?.permissions).toEqual({ methods: [], kinds: [] });
  expect(read.secrets.size).toBe(0);
});

it("stops when P has a policy this client cannot write", () => {
  const source = previous();
  source.shared = { ...emptySharedState(), policy: emptyPolicyState() };
  expect(() => repairedState(source, new Map(), head)).toThrow(updateRequired);
});
