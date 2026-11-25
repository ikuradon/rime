/**
 * Types shared between the Rime WebApp and `rime-server`.
 *
 * Only the health check exists for now; the real API is defined together
 * with the server implementation.
 */

/** Body of `GET /healthz`. */
export type HealthzResponse = "ok";
