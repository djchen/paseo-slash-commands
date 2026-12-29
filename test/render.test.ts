import { createElement, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { describe, expect, it } from "vitest";
import { createView } from "./render";

describe("createView", () => {
  it("flushes pending updates in hosts() without re-rendering an unchanged component", () => {
    let external = "initial";
    let subscribed = "v1";
    const listeners = new Set<() => void>();
    let renders = 0;

    function Probe() {
      renders++;
      const value = useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => subscribed,
      );
      return createElement("Probe", { external, value });
    }

    const view = createView<{ external: string; value: string }>();
    expect(view.render(createElement(Probe))[0]?.props).toEqual({
      external: "initial",
      value: "v1",
    });
    expect(renders).toBe(1);

    // Without a React update, hosts() must bail out rather than re-rendering the component.
    external = "changed";
    expect(view.hosts()[0]?.props).toEqual({ external: "initial", value: "v1" });
    expect(renders).toBe(1);

    // A store notification scheduled outside `act` flushes when hosts() runs.
    subscribed = "v2";
    for (const listener of listeners) listener();
    expect(view.hosts()[0]?.props).toEqual({ external: "changed", value: "v2" });
    expect(renders).toBe(2);

    // A follow-up hosts() call with no new updates stays at 2 renders.
    expect(view.hosts()[0]?.props).toEqual({ external: "changed", value: "v2" });
    expect(renders).toBe(2);
  });

  it.each([
    { where: "render", via: "hosts", thrown: new Error("boom in render") },
    { where: "effect", via: "hosts", thrown: new Error("boom in effect") },
    { where: "render", via: "render", thrown: new Error("boom before render") },
    { where: "render", via: "unmount", thrown: new Error("boom before unmount") },
    { where: "render", via: "hosts", thrown: null },
  ] as const)(
    "rethrows a background $where crash on $via ($thrown)",
    async ({ where, via, thrown }) => {
      let trigger: (() => void) | undefined;
      let onUnmount: (() => void) | undefined;
      const unmounted = new Promise<void>((resolve) => {
        onUnmount = resolve;
      });

      function Crashing() {
        const [crash, setCrash] = useState(false);
        trigger = () => setCrash(true);
        useLayoutEffect(
          () => () => {
            onUnmount?.();
          },
          [],
        );
        useEffect(() => {
          if (crash && where === "effect") throw thrown;
        }, [crash]);
        if (crash && where === "render") throw thrown;
        return createElement("Box");
      }

      const view = createView();
      expect(view.render(createElement(Crashing))).toHaveLength(1);

      trigger!();
      // Wait until React commits the background crash and unmounts the tree outside `act`.
      await unmounted;

      const check = () => {
        if (via === "hosts") view.hosts();
        else if (via === "render") view.render(createElement(Crashing));
        else view.unmount();
      };
      if (thrown === null) {
        let caught: unknown = "not-thrown";
        try {
          check();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeNull();
      } else {
        expect(check).toThrow(thrown);
      }

      // The error is cleared once surfaced, so teardown succeeds without throwing a second time.
      expect(() => view.unmount()).not.toThrow();
    },
  );

  it.each(["in the background", "inside hosts()"])(
    "keeps the tree empty after a crash %s until the next render()",
    async (where) => {
      let mounts = 0;
      let trigger: (() => void) | undefined;
      let onUnmount: (() => void) | undefined;
      const unmounted = new Promise<void>((resolve) => {
        onUnmount = resolve;
      });

      function Crashing() {
        const [crash, setCrash] = useState(false);
        trigger = () => setCrash(true);
        useLayoutEffect(() => {
          mounts++;
          return () => onUnmount?.();
        }, []);
        if (crash) throw new Error("boom");
        return createElement("Box");
      }

      const view = createView();
      view.render(createElement(Crashing));
      trigger!();
      // Without this wait, hosts() flushes the crashing update itself.
      if (where === "in the background") await unmounted;
      expect(() => view.hosts()).toThrow("boom");

      expect(view.hosts()).toEqual([]);
      expect(mounts).toBe(1);

      expect(view.render(createElement(Crashing))).toHaveLength(1);
      expect(view.hosts()).toHaveLength(1);
      expect(mounts).toBe(2);
    },
  );
});
