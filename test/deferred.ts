// Runtime-neutral test helper shared by client and server suites; keep it free of React and Node imports.

/** A promise with its settle functions, for holding async work at a chosen point. */
export const deferred = <T = void>() => Promise.withResolvers<T>();
