import { errorMessage } from "../shared/errors";

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** The process or system is out of file descriptors: a failure of the read, not of one file. */
export function isFdLimitError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EMFILE" || code === "ENFILE";
}

const REASONS: Record<string, string> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOENT: "not found",
  ENOTDIR: "a file is where a folder should be",
  EISDIR: "is a folder",
  ELOOP: "too many symlinks",
  ENOSPC: "disk full",
  EDQUOT: "disk quota exceeded",
  EROFS: "read-only file system",
  EIO: "I/O error",
  EEXIST: "already exists",
  ENOTSUP: "not supported",
  EOPNOTSUPP: "not supported",
  ENOSYS: "not supported",
  EMFILE: "too many open files",
  ENFILE: "too many open files",
};

/**
 * A short reason for a file-system error, without the errno prefix or paths, and without a final
 * period. Errors without a code (our own messages) pass through unchanged.
 */
export function describeFsError(error: unknown): string {
  const code = errorCode(error);
  if (code === undefined) return errorMessage(error);
  return REASONS[code] ?? `error ${code}`;
}

/** A file-system failure already described for users; entry points still say what failed. */
export class FsFailure extends Error {}

/** The user-facing reason when `error` is a file-system failure, or undefined for our own errors. */
export function fsFailureReason(error: unknown): string | undefined {
  if (error instanceof FsFailure) return error.message;
  return errorCode(error) === undefined ? undefined : describeFsError(error);
}
