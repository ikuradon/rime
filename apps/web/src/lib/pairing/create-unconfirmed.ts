/**
 * The create's publication was recorded, so its PUT may have gone out, but no answer this device
 * could verify came back (a time limit, an unreadable response). Whether the relay holds the
 * commitment is unknown; the recorded publication keeps counting it (architecture 4.5.2).
 */
export class CreateUnconfirmed extends Error {
  constructor(cause: unknown) {
    super("create unconfirmed", { cause });
    this.name = "CreateUnconfirmed";
  }
}
