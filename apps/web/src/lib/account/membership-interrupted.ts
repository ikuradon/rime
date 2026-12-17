/**
 * The permission log could not be published even after the retries, so the replacement was not
 * finished here. It says nothing about why: the kit page can run the same step again.
 */
export class MembershipPublishInterrupted extends Error {
  constructor(options?: ErrorOptions) {
    super("membership_publish_interrupted", options);
  }
}
