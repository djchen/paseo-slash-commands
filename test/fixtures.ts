// Test-only helpers shared by the client and server suites. Kept outside the packed client/ folder;
// imports must stay type-only so server suites load no React or Paseo SDK code and each client
// suite's own vi.mock blocks stay in charge of them.
import type { ReactElement, ReactNode } from "react";
import type { Command } from "../shared/commands";

/** A runnable command at revision "r". */
export function cmd(name: string, template = "Do it", description = ""): Command {
  return { name, fileName: `${name}.md`, revision: "r", description, template, warnings: [] };
}

/** A runnable command, as the picker suites use. */
export const pickerCmd = (name: string, description = ""): Command =>
  cmd(name, undefined, description);

/** The props of the first element with the given accessibility label. */
export function controlIn<P extends { accessibilityLabel?: string }>(
  nodes: ReactElement<P>[],
  label: string,
): P {
  return nodes.find(({ props }) => props.accessibilityLabel === label)!.props;
}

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

const isElement = <P>(node: unknown): node is ReactElement<P> =>
  typeof node === "object" && node !== null && "$$typeof" in node && "props" in node;

/**
 * Flattens a rendered tree into its host elements in document order, calling function components
 * with their props. `renderChildren` resolves children that aren't nodes (say, render functions).
 */
export function elements<P extends { children?: unknown }>(
  node: ReactNode,
  renderChildren: (children: P["children"]) => ReactNode = (children) => children as ReactNode,
): ReactElement<P>[] {
  if (!isElement<P>(node)) return [];
  if (typeof node.type === "function")
    return elements((node.type as (props: P) => ReactNode)(node.props), renderChildren);
  const children = [renderChildren(node.props.children)].flat(Infinity as 1);
  return [node, ...children.flatMap((child) => elements(child as ReactNode, renderChildren))];
}
