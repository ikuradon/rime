/**
 * The permission log could not be published even after the retries, so this step was not finished here.
 * It says nothing about why. `receipt` is the 4.7 receipt (the kit is already retired, so the user resumes on the
 * WebApp's recovery page); `replacement` is the replacement kit (the kit page can run the step again).
 */
export class MembershipPublishInterrupted extends Error {
  constructor(
    readonly step: "receipt" | "replacement",
    options?: ErrorOptions,
  ) {
    super("membership_publish_interrupted", options);
  }
}
