// Renders client components with real React and no DOM, for Vitest suites.
import { act, type ReactElement } from "react";
import { createRoot, type TestInstance } from "test-renderer";
import { onTestFinished } from "vitest";

export type HostElement<P = unknown> = {
  type: string;
  props: P;
};

const actEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };

function inAct(run: () => void): void {
  const previous = actEnv.IS_REACT_ACT_ENVIRONMENT;
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(run);
  } finally {
    actEnv.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

function copyHost<P>(instance: TestInstance): HostElement<P> {
  return { type: instance.type, props: { ...instance.props } as P };
}

/**
 * Mounts a React component into a test-renderer root and unmounts it when the current test ends.
 * Only rendering and unmounting run inside `act`, so event handlers keep React's normal scheduling.
 */
export function createView<P = unknown>() {
  let uncaught: { error: unknown } | undefined;
  // Save background errors (from updates outside `act`) instead of throwing here: React defers
  // throws from `onUncaughtError` via `setTimeout`, which fake timers can pause.
  const root = createRoot({
    onUncaughtError(error) {
      uncaught ??= { error };
    },
  });
  let lastElement: ReactElement | null = null;
  let mounted = true;

  const checkError = (): void => {
    if (!uncaught) return;
    const { error } = uncaught;
    uncaught = undefined;
    throw error;
  };

  const snapshot = (): HostElement<P>[] =>
    mounted ? root.container.queryAll(() => true).map((instance) => copyHost<P>(instance)) : [];

  const render = (element: ReactElement): HostElement<P>[] => {
    checkError();
    lastElement = element;
    inAct(() => root.render(element));
    return snapshot();
  };

  const hosts = (): HostElement<P>[] => {
    checkError();
    const element = lastElement;
    if (mounted && element) inAct(() => root.render(element));
    return snapshot();
  };

  const unmount = (): void => {
    if (!mounted) return;
    mounted = false;
    lastElement = null;
    inAct(() => root.unmount());
    checkError();
  };

  onTestFinished(unmount);
  return { render, hosts, unmount };
}
