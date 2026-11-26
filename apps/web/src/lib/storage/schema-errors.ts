/**
 * The database was upgraded by a newer version of the app than the code that
 * is running. Reload the page (or let the new Service Worker take over); this
 * code must not touch the stores.
 */
export class SchemaOutdatedError extends Error {
  constructor() {
    super("the stored data is newer than this version of the app; reload to update");
    this.name = "SchemaOutdatedError";
  }
}
