import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test } from "vite-plus/test";
import UnverifiedClient from "./UnverifiedClient.svelte";

afterEach(cleanup);

const client = "cd".repeat(32);

test("claims are always shown with 未検証, the short key and the full key to compare", () => {
  render(UnverifiedClient, { meta: { name: "Notes", host: "example.com" }, client });
  expect(screen.getByText("未検証のアプリ")).toBeTruthy();
  expect(screen.getByText("『Notes』")).toBeTruthy();
  expect(screen.getByText(/未検証のサイト/u)).toBeTruthy();
  expect(screen.getByText("example.com")).toBeTruthy();
  expect(screen.getByText(/^C cdcdcdcd…/u)).toBeTruthy();
  expect(screen.getByText(client)).toBeTruthy();
});

test("markup in a claimed name stays text", () => {
  render(UnverifiedClient, { meta: { name: "<img src=x onerror=alert(1)>", host: null }, client });
  expect(document.querySelector("img")).toBeNull();
  expect(screen.getByText("『<img src=x onerror=alert(1)>』")).toBeTruthy();
});

test("a name made only of zero-width characters is shown as no name", () => {
  render(UnverifiedClient, { meta: { name: "​‍⁠﻿", host: null }, client });
  expect(screen.queryByText(/『/u)).toBeNull();
  expect(screen.getByText(/^C cdcdcdcd…/u)).toBeTruthy();
});

test("a name with a zero-width character inside carries a visible notice", () => {
  render(UnverifiedClient, { meta: { name: "Ex​ample", host: null }, client });
  expect(screen.getByText("目に見えない文字を含む名前")).toBeTruthy();
  expect(screen.getByText(/^『Ex.*ample』$/u)).toBeTruthy();
});

test("a plain name has no invisible-character notice", () => {
  render(UnverifiedClient, { meta: { name: "Example", host: null }, client });
  expect(screen.queryByText("目に見えない文字を含む名前")).toBeNull();
});
