/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- Standalone Playwright reporter. */
import { appendFileSync } from "node:fs";
import { basename, join } from "node:path";

// Only static test.step titles and timing metadata. No page snapshots, network bodies,
// locators, browser storage, error messages, or Playwright attachments are copied.
export default class Diagnostics {
  onTestBegin(test) {
    this.stages(test, "start");
  }

  onTestEnd(test, result) {
    this.stages(test, result.status, result.duration);
  }

  onStepBegin(test, _result, step) {
    if (step.category === "test.step") this.trace(test, step, "begin");
  }

  onStepEnd(test, _result, step) {
    if (step.category === "test.step") this.trace(test, step, step.error ? "failed" : "end");
  }

  stages(test, event, duration) {
    this.write("stages.jsonl", {
      file: basename(test.location.file),
      test: test.title,
      event,
      at: Date.now(),
      duration,
    });
  }

  trace(test, step, event) {
    this.write("step-trace.jsonl", {
      file: basename(test.location.file),
      test: test.title,
      step: step.title,
      event,
      start: step.startTime.getTime(),
      duration: step.duration,
    });
  }

  write(file, event) {
    const directory = process.env["RIME_F9_DIAGNOSTICS"];
    if (directory !== undefined)
      appendFileSync(join(directory, file), JSON.stringify(event) + "\n");
  }
}
