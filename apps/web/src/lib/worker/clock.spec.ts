import { describe, expect, it } from "vite-plus/test";
import { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";

describe("ServerClock", () => {
  it("is unknown until the server's time is taken, then shifts by the device's skew", () => {
    const clock = new ServerClock();
    expect(clock.known).toBe(false);
    const local = Math.floor(Date.now() / 1000);
    clock.set(local + 600, Date.now());
    expect(clock.known).toBe(true);
    expect(clock.now()).toBeGreaterThanOrEqual(local + 599);
    expect(clock.now()).toBeLessThanOrEqual(local + 601);
  });

  it("is the api's clock too, so the signer, the hub and the job deadline agree", () => {
    const clock = new ServerClock();
    clock.set(Math.floor(Date.now() / 1000) - 600, Date.now());
    const api = new ClockedApi(
      clock,
      "https://rime.example",
      1,
      undefined,
      undefined,
      "https://rime.example",
    );
    expect(api.now()).toBe(clock.now());
  });

  it("taking the server time through the api updates the shared clock", async () => {
    const clock = new ServerClock();
    const server = Math.floor(Date.now() / 1000) + 3600;
    const reply = {
      api_version: 1,
      server_time: server,
      server_version: "x",
      vapid_public_key: "k",
      relay_url: "wss://r",
      registration: "open",
    };
    const api = new ClockedApi(
      clock,
      "https://rime.example",
      1,
      undefined,
      () => Promise.resolve(Response.json(reply)),
      "https://rime.example",
    );
    await api.server();
    expect(clock.known).toBe(true);
    expect(Math.abs(clock.now() - server)).toBeLessThanOrEqual(1);
  });
});
