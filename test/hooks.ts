// Order-based react hook mocks shared by the Settings suites. Each suite spreads `hookMocks` into its
// own vi.mock("react") and keeps its own useEffect and useRef, whose scheduling differs. No react
// import: vi.mock factories load this module while react is being mocked.

type Deps = readonly unknown[] | undefined;

/** Each useState's value, by call order. Clear it between tests; seed it to preset state. */
export const hookStates: unknown[] = [];
/** Each useMemo's and useCallback's cached value, by call order. Clear it between tests. */
export const memos: { deps: Deps; source: string; value: unknown }[] = [];
const stateSetters: ((next: unknown) => void)[] = [];
let stateIndex = 0;
let memoIndex = 0;

/** Resets the call order, as a new React render does. */
export function startRender(): void {
  stateIndex = 0;
  memoIndex = 0;
}

export const sameDeps = (a: Deps, b: Deps) =>
  a !== undefined &&
  b !== undefined &&
  a.length === b.length &&
  a.every((dep, index) => Object.is(dep, b[index]));

/** The cached value at this call's index, or `create()`'s when the deps or the source changed. */
function memoized<T>(fn: () => unknown, deps: Deps, create: () => T): T {
  const index = memoIndex++;
  const previous = memos[index];
  const source = String(fn);
  if (previous && previous.source === source && sameDeps(previous.deps, deps))
    return previous.value as T;
  const value = create();
  memos[index] = { deps, source, value };
  return value;
}

export const hookMocks = {
  useCallback: <T extends () => unknown>(callback: T, deps?: Deps) =>
    memoized(callback, deps, () => callback),
  useMemo: <T>(factory: () => T, deps?: Deps) => memoized(factory, deps, factory),
  useState: (initial: unknown) => {
    const index = stateIndex++;
    // Like React, call a lazy initializer once and keep the setter stable across renders.
    if (index === hookStates.length)
      hookStates.push(typeof initial === "function" ? initial() : initial);
    const setter = (stateSetters[index] ??= (next) => {
      hookStates[index] = typeof next === "function" ? next(hookStates[index]) : next;
    });
    return [hookStates[index], setter];
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
};
