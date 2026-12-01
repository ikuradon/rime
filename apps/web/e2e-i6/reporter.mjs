/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-assignment, typescript/no-unsafe-argument, typescript/no-unsafe-call -- Standalone Playwright reporter. */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const diagnostics = join(process.env["CARGO_TARGET_DIR"], "i6-c3/diagnostics");

export default class C3Reporter {
  #steps = new Map();
  #trace = [
    {
      type: "context-options",
      version: 8,
      origin: "testRunner",
      browserName: "chromium",
      options: {},
      title: "C3 runner stages",
      sdkLanguage: "javascript",
      platform: process.platform,
      monotonicTime: performance.now(),
      wallTime: Date.now(),
    },
  ];

  #publishTrace(name) {
    // Build the ZIP outside the upload directory. If the process is killed
    // during compression, the previously published snapshot stays readable.
    const temporary = mkdtempSync(join(dirname(diagnostics), "runner-trace-"));
    try {
      writeFileSync(
        join(temporary, "runner.trace"),
        this.#trace.map((event) => JSON.stringify(event)).join("\n") + "\n",
      );
      execFileSync("zip", ["-q", name, "runner.trace"], { cwd: temporary });
      renameSync(join(temporary, name), join(diagnostics, name));
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  onBegin() {
    this.#publishTrace("trace-runner.zip");
  }

  onTestBegin(test) {
    process.stdout.write(`C3: starting ${test.title}\n`);
  }

  onStepBegin(test, _result, step) {
    // Only the fixed scenario steps are printed. Playwright action titles and
    // errors can contain pasted values or the contents of network requests.
    if (step.category !== "test.step") return;
    const callId = `c3-step-${this.#trace.length}`;
    this.#steps.set(step, callId);
    this.#trace.push({
      type: "before",
      callId,
      startTime: performance.now(),
      apiName: step.title,
      class: "Test",
      method: "step",
    });
    // Publish the matching trace before making a stage visible to CI or the cancellation test.
    this.#publishTrace("trace-runner.zip");
    appendFileSync(
      join(diagnostics, "stages.log"),
      `${new Date().toISOString()} ${test.title} | ${step.title}\n`,
    );
    process.stdout.write(`C3: ${step.title}\n`);
  }

  onStepEnd(_test, _result, step) {
    const callId = this.#steps.get(step);
    if (callId === undefined) return;
    this.#steps.delete(step);
    this.#trace.push({ type: "after", callId, endTime: performance.now() });
    this.#publishTrace("trace-runner.zip");
  }

  onTestEnd(test, result) {
    const location = result.error?.location;
    const source = location === undefined ? "" : ` at ${basename(location.file)}:${location.line}`;
    process.stdout.write(`C3: ${result.status} (${result.duration} ms) ${test.title}${source}\n`);
  }

  onEnd(result) {
    process.stdout.write(`C3: overall ${result.status} (${result.duration} ms)\n`);
    if (result.status !== "timedout") return;
    // A global deadline can stop Playwright before it packages the browser
    // trace. Preserve the runner's own step events in the same viewer format.
    for (const callId of this.#steps.values()) {
      this.#trace.push({
        type: "after",
        callId,
        endTime: performance.now(),
        error: { name: "TimeoutError", message: "The C3 runner reached its deadline" },
      });
    }
    this.#publishTrace("trace-deadline.zip");
  }
}
