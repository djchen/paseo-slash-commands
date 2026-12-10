import { describe, expect, it } from "vitest";
import { describeFsError, FsFailure, fsFailureReason } from "./fs-errors";

const errno = (code: string) =>
  Object.assign(new Error(`${code}: raw, open '/x/.paseo-1.tmp'`), { code });

describe("describeFsError", () => {
  it.each([
    ["EACCES", "permission denied"],
    ["EPERM", "permission denied"],
    ["ENOENT", "not found"],
    ["ENOTDIR", "a file is where a folder should be"],
    ["EISDIR", "is a folder"],
    ["ELOOP", "too many symlinks"],
    ["ENOSPC", "disk full"],
    ["EROFS", "read-only file system"],
    ["EIO", "I/O error"],
    ["EBUSY", "error EBUSY"],
  ])("maps %s without the path", (code, reason) => {
    expect(describeFsError(errno(code))).toBe(reason);
  });

  it("passes through errors without a code", () => {
    expect(describeFsError(new Error("/fix changed since you opened it."))).toBe(
      "/fix changed since you opened it.",
    );
    expect(describeFsError("plain")).toBe("plain");
  });
});

describe("fsFailureReason", () => {
  it("describes coded and already-described failures, not our own errors", () => {
    expect(fsFailureReason(errno("EACCES"))).toBe("permission denied");
    expect(fsFailureReason(new FsFailure("disk full; also …"))).toBe("disk full; also …");
    expect(fsFailureReason(new Error("Template required"))).toBeUndefined();
  });
});
