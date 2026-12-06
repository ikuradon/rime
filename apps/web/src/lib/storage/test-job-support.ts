import type { Connection } from "./connection.ts";
import { observeCurrentDevice } from "./current-device.ts";
import { fenceJob, withJobWriter, type JobWriter } from "./job-writer.ts";
import { SharedMailbox } from "./shared-mailbox.ts";
import { bytes, seedAccount, seedDevice } from "./test-support.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";

export const approvalFixtureOrigin = "https://rime.example";

export async function seedCurrentAccount(
  db: Connection,
  device: string,
  account: string,
): Promise<void> {
  await seedDevice(db, device, bytes(1));
  await seedAccount(db, device, account);
}

export function approvalFixture(db: Connection, origin = approvalFixtureOrigin) {
  const mailbox = new SharedMailbox(db);
  return {
    read: mailbox.read.bind(mailbox),
    submit: mailbox.submit.bind(mailbox),
    list: mailbox.list.bind(mailbox),
    project: (
      ...[account, device, outcome, pending, accepted, signal]: Parameters<SharedMailbox["project"]>
    ) =>
      runTestJob(db, origin, account, outcome.job_id, (writer) =>
        mailbox.project(account, device, outcome, pending, accepted, signal, origin, writer),
      ),
    /** The projection right after this device deferred a `connect` with this secret tag. */
    projectTagged: (
      account: string,
      device: string,
      outcome: Parameters<SharedMailbox["project"]>[2],
      pending: Parameters<SharedMailbox["project"]>[3],
      connectTag: string,
    ) =>
      runTestJob(db, origin, account, outcome.job_id, (writer) =>
        mailbox.project(
          account,
          device,
          outcome,
          pending,
          undefined,
          new AbortController().signal,
          origin,
          writer,
          undefined,
          connectTag,
        ),
      ),
  };
}

export function legacyApprovalFixture(db: Connection, account: string, job: string) {
  const mailbox = new ApprovalMailbox(db);
  // Use the mailbox's normal origin selection for both its readers and its worker.
  const run = <T>(action: (writer: JobWriter) => Promise<T>) =>
    withJobWriter(testLocks, account, job, async (writer) => {
      if (
        writer === null ||
        !(await mailbox.bindJob(writer, account, new AbortController().signal))
      )
        throw new Error("test mailbox has no active device");
      return action(writer);
    });
  return {
    run,
    publish: (message: Parameters<ApprovalMailbox["publish"]>[0]) =>
      run((writer) => mailbox.publish(message, undefined, writer)),
    take: (...[ids, attempt]: Parameters<ApprovalMailbox["take"]>) =>
      run((writer) => mailbox.take(ids, attempt, undefined, writer)),
    end: (...[reply, attempt]: Parameters<ApprovalMailbox["end"]>) =>
      run((writer) => mailbox.end(reply, attempt, undefined, writer)),
    decide: mailbox.decide.bind(mailbox),
    get: mailbox.get.bind(mailbox),
    read: mailbox.read.bind(mailbox),
  };
}

const testLocks = {
  request<T>(
    _name: string,
    _options: { ifAvailable: true },
    use: (lock: object | null) => Promise<T>,
  ): Promise<T> {
    return use({});
  },
};

export function runTestJob<T>(
  db: Connection,
  origin: string,
  account: string,
  job: string,
  action: (writer: JobWriter) => Promise<T>,
): Promise<T> {
  return withJobWriter(testLocks, account, job, async (writer) => {
    const signal = new AbortController().signal;
    const current = await observeCurrentDevice(db, origin, { account }, signal);
    if (writer === null || current === undefined || !(await fenceJob(db, writer, current, signal)))
      throw new Error("test job has no active device");
    return action(writer);
  });
}
