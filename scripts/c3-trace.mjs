/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-argument, typescript/no-unsafe-return -- Playwright JSON lines are reduced to a fixed set of fields. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const diagnostics = resolve("target/i6-c3/diagnostics");
const raw = resolve("target/i6-c3/results");
const actionName = /^(?:[a-zA-Z]+\.)?[a-zA-Z]+$/u;

function sanitize(line) {
  const event = JSON.parse(line);
  switch (event.type) {
    case "context-options":
      return {
        type: event.type,
        version: event.version,
        origin: event.origin,
        browserName: "chromium",
        options: {},
        sdkLanguage: "javascript",
        platform: event.platform,
        monotonicTime: event.monotonicTime,
        wallTime: event.wallTime,
      };
    case "before": {
      const name = event.apiName ?? event.method ?? event.title;
      return {
        type: event.type,
        callId: event.callId,
        startTime: event.startTime,
        apiName: actionName.test(name) ? name : "step",
        class: event.class,
        method: event.method,
      };
    }
    case "after":
      return {
        type: event.type,
        callId: event.callId,
        endTime: event.endTime,
        ...(event.error === undefined
          ? {}
          : { error: { name: "Error", message: "See C3 stages" } }),
      };
    default:
      return null;
  }
}

const files = (
  existsSync(raw) ? readdirSync(raw, { recursive: true, withFileTypes: true }) : []
).filter((entry) => entry.isFile() && entry.name === "trace.zip");
for (const [index, file] of files.entries()) {
  const source = join(file.parentPath, file.name);
  const directory = mkdtempSync(join(diagnostics, "trace-"));
  try {
    const entries = execFileSync("unzip", ["-Z1", source], { encoding: "utf8" }).split("\n");
    const traces = entries.filter((name) => /^(?:test|\d+-trace|trace)\.trace$/u.test(name));
    for (const name of traces) {
      const lines = execFileSync("unzip", ["-p", source, name], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      })
        .trim()
        .split("\n")
        .filter(Boolean);
      const sanitized = lines
        .map((line) => sanitize(line))
        .filter(Boolean)
        .map((event) => JSON.stringify(event));
      writeFileSync(join(directory, name), sanitized.join("\n") + "\n");
    }
    if (traces.length > 0) {
      execFileSync("zip", ["-q", join(diagnostics, `trace-${index + 1}.zip`), ...traces], {
        cwd: directory,
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
// This suite only publishes the reduced action trace and fixed stage names.
rmSync(raw, { recursive: true, force: true });
const runner = join(diagnostics, "runner.trace");
if (existsSync(runner)) {
  execFileSync("zip", ["-q", "trace-deadline.zip", "runner.trace"], { cwd: diagnostics });
  rmSync(runner);
}
