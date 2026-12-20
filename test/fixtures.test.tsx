import { createElement, forwardRef, memo } from "react";
import { describe, expect, it } from "vitest";
import { createMemoElements, elements } from "./fixtures";

const Plain = () => createElement("view");

describe("memo test helpers", () => {
  it("walks memoized function components", () => {
    const Memoized = memo(Plain);
    expect(elements(createElement(Memoized)).map((node) => node.type)).toEqual(["view"]);
    expect(createMemoElements()(createElement(Memoized)).map((node) => node.type)).toEqual([
      "view",
    ]);
  });

  it("rejects custom memo comparators", () => {
    const Custom = memo(Plain, () => true);
    expect(() => createMemoElements()(createElement(Custom))).toThrow(/custom memo comparators/);
    expect(() => elements(createElement(Custom))).toThrow(/custom memo comparators/);
  });

  it("rejects memoized non-function components", () => {
    const Wrapped = memo(forwardRef(Plain));
    expect(() => createMemoElements()(createElement(Wrapped))).toThrow(/function components only/);
    expect(() => elements(createElement(Wrapped))).toThrow(/function components only/);
  });
});
