/* oxlint-disable eslint/max-lines-per-function -- One journey over two releases. */
// t550: the two steps of release-files.mjs against a real HTTP server, over two releases.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "release-files.mjs");
const assets = "/_app/immutable/assets";
const oldWasm = `${assets}/rime_wasm_bg.old.wasm`;
const newWasm = `${assets}/rime_wasm_bg.new.wasm`;
const oldChunk = "/_app/immutable/chunks/old.js";
const types = new Map([
  [".wasm", "application/wasm"],
  [".js", "text/javascript"],
  [".json", "application/json"],
]);

/** @param {string} directory @param {Record<string, string>} files */
function write(directory, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
}

/** @param {string[]} args @returns {Promise<{ code: unknown, output: string }>} */
const run = (...args) =>
  new Promise((done) => {
    execFile(process.execPath, [script, ...args], (error, stdout, stderr) => {
      done({ code: error === null ? 0 : error.code, output: stdout + stderr });
    });
  });

void test("a new release holds the files of the last one, and the check sees every way to lose them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-files-"));
  const [site, build, kept] = [join(root, "site"), join(root, "build"), join(root, "kept")];
  // What the host does wrong for the old WASM file, or for a file that does not exist.
  let wrong = "";
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://host").pathname;
    if (wrong === "down") {
      response.writeHead(503).end();
      return;
    }
    const file = join(site, path);
    const old = path === oldWasm;
    if (!existsSync(file) || (old && wrong === "removed")) {
      const html = wrong === "html for missing";
      response.writeHead(html ? 200 : 404, { "content-type": "text/html" }).end("<!doctype html>");
      return;
    }
    if (old && wrong === "html") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
      return;
    }
    const immutable = path.startsWith("/_app/immutable/") && !(old && wrong === "header");
    response.writeHead(200, {
      "content-type":
        old && wrong === "type" ? "application/octet-stream" : types.get(extname(path)),
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
    response.end(old && wrong === "content" ? "other" : readFileSync(file));
  });
  await new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      done(null);
    });
  });
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const listening = server.address();
  assert.ok(typeof listening === "object" && listening !== null);
  const address = `http://127.0.0.1:${listening.port}`;

  // The host swaps the whole site.
  const publish = () => {
    rmSync(site, { recursive: true, force: true });
    cpSync(build, site, { recursive: true });
    rmSync(build, { recursive: true });
  };

  write(build, { [oldWasm]: "old wasm", [oldChunk]: "old chunk" });
  const forgotten = await run("bundle", kept, address, build);
  assert.equal(forgotten.code, 1, "no list, and nobody said that this is the first release");
  wrong = "down";
  const down = await run("bundle", "--first", kept, address, build);
  assert.equal(down.code, 1, "a host in trouble may have a release");
  wrong = "";
  const used = join(root, "used");
  write(used, { [newWasm]: "another release" });
  const notNew = await run("bundle", "--first", used, address, build);
  assert.equal(notNew.code, 1);
  assert.match(notNew.output, /is not empty/u);
  const started = await run("bundle", "--first", kept, address, build);
  assert.equal(started.code, 0, started.output);
  publish();
  const behind = join(root, "behind");
  cpSync(kept, behind, { recursive: true });

  write(build, { [newWasm]: "new wasm", [oldChunk]: "another chunk" });
  const again = await run("bundle", "--first", join(root, "empty"), address, build);
  assert.equal(again.code, 1);
  assert.match(again.output, /there may be a release/u);
  const clash = await run("bundle", kept, address, build);
  assert.equal(clash.code, 1);
  assert.match(clash.output, /chunks\/old\.js: same name, other content/u);
  assert.equal(readFileSync(join(build, oldChunk), "utf8"), "another chunk", "not overwritten");

  rmSync(build, { recursive: true });
  write(build, { [newWasm]: "new wasm" });
  const damaged = join(root, "damaged");
  cpSync(kept, damaged, { recursive: true });
  write(damaged, { [oldWasm]: "other" });
  const changed = await run("bundle", damaged, address, build);
  assert.equal(changed.code, 1);
  assert.ok(changed.output.includes(`${oldWasm}: the kept file is missing or changed`));

  const bundled = await run("bundle", kept, address, build);
  assert.equal(bundled.code, 0, bundled.output);
  assert.equal(readFileSync(join(build, oldChunk), "utf8"), "old chunk", "not only the WASM");
  cpSync(build, join(root, "output"), { recursive: true });
  publish();

  write(build, { [newWasm]: "new wasm" });
  const outdated = await run("bundle", behind, address, build);
  assert.equal(outdated.code, 1);
  assert.ok(outdated.output.includes(`${newWasm} is published but not kept`));

  const check = () => run("check", address, join(root, "output"));
  const passed = await check();
  assert.equal(passed.code, 0, passed.output);
  /** @type {[string, string][]} */
  const faults = [
    ["removed", `${oldWasm}: status 404`],
    ["html", `${oldWasm}: content-type text/html`],
    ["html for missing", "a file that does not exist answers 200, not 404"],
    ["type", `${oldWasm}: content-type application/octet-stream`],
    ["header", `${oldWasm}: cache-control no-cache`],
    ["content", `${oldWasm}: other content`],
  ];
  for (const [name, expected] of faults) {
    wrong = name;
    // oxlint-disable-next-line eslint/no-await-in-loop -- The server has one fault at a time.
    const { code, output } = await check();
    assert.equal(code, 1, name);
    assert.ok(output.includes(expected), `${name}: ${output}`);
  }
});
