// Matched by shape rather than by importing Paseo's client internals into the plugin bundle.
const CONNECTION_CODES = new Set(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"]);
const HOST_DISCONNECTED = "Paseo host is disconnected:";

/**
 * True for errors meaning the host couldn't be reached or didn't answer in time: Paseo's
 * `DaemonConnectionError` (connection lost or request timeout) and the host runtime's
 * disconnected-channel error. A rejected request is not a connection error.
 */
export function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message.startsWith(HOST_DISCONNECTED)) return true;
  const code = (error as { code?: unknown }).code;
  return (
    error.name === "DaemonConnectionError" && typeof code === "string" && CONNECTION_CODES.has(code)
  );
}
