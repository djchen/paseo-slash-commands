import { errorText } from "./settings/names";

// Matched by shape rather than by importing Paseo's client internals into the plugin bundle.
const CONNECTION_CODES = new Set(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"]);
const HOST_DISCONNECTED = "Paseo host is disconnected:";
/**
 * `DaemonClient.close()` (a host connection switch or teardown) rejects in-flight requests with a
 * plain `Error`. Matched exactly so a reworded message fails safe (passed through unclassified).
 */
const CLIENT_CLOSED = "Daemon client closed";

/**
 * True for errors meaning the host couldn't be reached or didn't answer in time: Paseo's
 * `DaemonConnectionError` (connection lost or request timeout), the host runtime's
 * disconnected-channel error, and a closed client. A rejected request is not a connection error.
 */
export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message.startsWith(HOST_DISCONNECTED) || error.message === CLIENT_CLOSED) return true;
  const code = (error as { code?: unknown }).code;
  return (
    error.name === "DaemonConnectionError" && typeof code === "string" && CONNECTION_CODES.has(code)
  );
}

/**
 * Why a read from a host failed, for the user. Connection errors are reworded: Paseo's own message
 * for an offline host ends in the host's internal ID.
 */
export function readErrorText(error: unknown): string {
  return isConnectionError(error) ? "the host couldn't be reached" : errorText(error);
}

/**
 * True for connection errors Paseo raises before writing anything: the host runtime's
 * disconnected-channel error and the client's `Transport not connected`. Other losses, including
 * those without `outcome: "unknown"` (e.g. `WebSocket closed while draining`, or a client closed
 * with the request in flight), may follow a write.
 */
export function isUnsentError(error: unknown): boolean {
  if (!isConnectionError(error)) return false;
  const { message, code, outcome } = error as Error & { code?: unknown; outcome?: unknown };
  if (outcome === "unknown") return false;
  return (
    message.startsWith(HOST_DISCONNECTED) ||
    (code === "DAEMON_CONNECTION_LOST" && message === "Transport not connected")
  );
}

/**
 * Rejects with `message` unless `promise` settles within `ms`. The read itself isn't cancelled, so
 * only wrap reads: a late result must not reach a setter or a send.
 */
export function withTimeout<T>(promise: PromiseLike<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}
