// Test-only helpers shared by the client suites. Kept outside the packed client/ folder. Apart from
// the runtime-neutral ./deferred re-export, imports are type-only so each suite's own vi.mock blocks
// stay in charge of react and the Paseo SDK. Server suites import ./deferred directly.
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
  nodes: readonly { props: P }[],
  label: string,
): P {
  return nodes.find(({ props }) => props.accessibilityLabel === label)!.props;
}

export { deferred } from "./deferred";

/** Merges a style or a (nested) style array, as React Native does. Mocked theme styles are `{}`. */
export function flatStyle(style: unknown): Record<string, unknown> {
  return Array.isArray(style)
    ? Object.assign({}, ...style.map(flatStyle))
    : ((style || {}) as Record<string, unknown>);
}

const isElement = <P>(node: unknown): node is ReactElement<P> =>
  typeof node === "object" && node !== null && "$$typeof" in node && "props" in node;

const REACT_MEMO = Symbol.for("react.memo");

/**
 * The render function of a `React.memo` type, or null for other types. Throws for memo shapes these
 * helpers can't simulate faithfully (custom comparators, non-function inner types such as
 * `forwardRef`) rather than silently treating them as host elements or comparing shallowly.
 */
const memoType = <P>(type: unknown): ((props: P) => ReactNode) | null => {
  if (
    typeof type !== "object" ||
    type === null ||
    !("$$typeof" in type) ||
    type.$$typeof !== REACT_MEMO
  ) {
    return null;
  }
  if (!("type" in type) || typeof type.type !== "function") {
    throw new Error("Test helpers support memoized function components only");
  }
  if ("compare" in type && type.compare != null) {
    throw new Error("Test helpers do not support custom memo comparators");
  }
  return type.type as (props: P) => ReactNode;
};

const componentType = <P>(type: unknown): ((props: P) => ReactNode) | null =>
  typeof type === "function" ? (type as (props: P) => ReactNode) : memoType<P>(type);

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.is(a[key], b[key]));
}

const childPath = (parent: string, child: unknown, index: number) =>
  isElement(child) && child.key !== null
    ? `${parent}/k:${String(child.key)}`
    : `${parent}/${index}`;

/**
 * Flattens a rendered tree into its host elements in document order, calling function and memo
 * components with their props. `renderChildren` resolves children that aren't nodes (say, render
 * functions).
 */
export function elements<P extends { children?: unknown }>(
  node: ReactNode,
  renderChildren: (children: P["children"]) => ReactNode = (children) => children as ReactNode,
): ReactElement<P>[] {
  if (!isElement<P>(node)) return [];
  const render = componentType<P>(node.type);
  if (render) return elements(render(node.props), renderChildren);
  const children = [renderChildren(node.props.children)].flat(Infinity as 1);
  return [node, ...children.flatMap((child) => elements(child as ReactNode, renderChildren))];
}

/**
 * Like `elements`, but honors `React.memo` by reusing the previous host elements when a memoized
 * child's props are shallowly `Object.is`-equal at the same tree path. Calls `onRender` each time
 * a memoized component actually runs.
 */
export function createMemoElements<P extends { children?: unknown }>(
  renderChildren: (children: P["children"]) => ReactNode = (children) => children as ReactNode,
  onRender?: (type: unknown, props: Record<string, unknown>) => void,
) {
  const cache = new Map<
    string,
    { type: unknown; props: Record<string, unknown>; nodes: ReactElement<P>[] }
  >();

  const walk = (node: ReactNode, path: string): ReactElement<P>[] => {
    if (!isElement<P>(node)) return [];
    const memoInner = memoType<P>(node.type);
    if (memoInner) {
      const props = node.props as Record<string, unknown>;
      const cached = cache.get(path);
      if (cached && cached.type === node.type && shallowEqual(cached.props, props))
        return cached.nodes;
      onRender?.(node.type, props);
      const nodes = walk(memoInner(node.props), `${path}/0`);
      cache.set(path, { type: node.type, props, nodes });
      return nodes;
    }
    if (typeof node.type === "function")
      return walk((node.type as (props: P) => ReactNode)(node.props), `${path}/0`);
    const children = [renderChildren(node.props.children)].flat(Infinity as 1);
    return [
      node,
      ...children.flatMap((child, index) =>
        walk(child as ReactNode, childPath(path, child, index)),
      ),
    ];
  };

  return (node: ReactNode) => walk(node, "0");
}
