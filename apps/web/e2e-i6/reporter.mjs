/* oxlint-disable typescript/no-unsafe-member-access, typescript/no-unsafe-assignment, typescript/no-unsafe-argument, typescript/no-unsafe-call -- Standalone Playwright reporter. */
import { basename } from "node:path";

export default class C3Reporter {
  onTestBegin(test) {
    process.stdout.write(`C3: starting ${test.title}\n`);
  }

  onStepBegin(_test, _result, step) {
    // Only the fixed scenario steps are printed. Playwright action titles and
    // errors can contain pasted values or the contents of network requests.
    if (step.category === "test.step") process.stdout.write(`C3: ${step.title}\n`);
  }

  onTestEnd(test, result) {
    const location = result.error?.location;
    const source = location === undefined ? "" : ` at ${basename(location.file)}:${location.line}`;
    process.stdout.write(`C3: ${result.status} (${result.duration} ms) ${test.title}${source}\n`);
  }

  onEnd(result) {
    process.stdout.write(`C3: overall ${result.status} (${result.duration} ms)\n`);
  }
}
