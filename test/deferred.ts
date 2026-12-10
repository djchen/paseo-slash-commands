// Runtime-neutral test helper shared by client and server suites; keep it free of React and Node imports.

/** A promise with its settle functions, for holding async work at a chosen point. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
