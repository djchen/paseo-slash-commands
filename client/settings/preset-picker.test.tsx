import { createElement, type ComponentProps, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PresetOption } from "./preset-model";
import { PresetPicker } from "./preset-picker";
import { PresetPill } from "./preset-pill";
import type { Theme } from "./ui";
import { flatStyle } from "../../test/fixtures";
import { createView, hostTree, type HostElement } from "../../test/render";

vi.mock("@getpaseo/plugin/client/ui", () => ({
  // A component, so rows render inside the list as they do in the app.
  FlatList: ({
    data,
    renderItem,
  }: {
    data: PresetOption[];
    renderItem(info: { item: PresetOption; index: number }): ReactNode;
  }) =>
    createElement(
      "FlatList",
      null,
      data.map((item, index) =>
        createElement("Row", { key: item.value ?? "" }, renderItem({ item, index })),
      ),
    ),
  Icon: "Icon",
  Modal: Object.assign(
    ({ children }: { children?: ReactNode }) => createElement("Modal", null, children),
    { Content: "ModalContent" },
  ),
  ProviderIcon: "ProviderIcon",
  TextInput: "TextInput",
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: "web" },
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1, height: 800 }),
}));

type UiProps = {
  name?: string;
  color?: string;
  style?: unknown;
  numberOfLines?: number;
  accessibilityRole?: string;
  accessibilityLabel?: string;
};
type Host = HostElement<UiProps>;

const colors = {
  foreground: "foreground",
  foregroundMuted: "muted",
  statusWarning: "warning",
  statusDanger: "danger",
  surface2: "surface2",
};
const theme = { colors } as unknown as Theme;

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

/** A Pressable's style is a function of its state. */
const pressableStyle = ({ props }: Host) =>
  flatStyle((props.style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
const icons = (host: Host) =>
  hostTree(host)
    .filter(({ type }) => type === "Icon")
    .map(({ props }) => [props.name, props.color]);
const texts = (host: Host) =>
  hostTree(host)
    .filter(({ type }) => type === "Text")
    .map(({ props, children }) => ({
      text: children.join(""),
      color: flatStyle(props.style).color,
      lines: props.numberOfLines,
    }));

describe("PresetPicker", () => {
  const rows = (field: "mode" | "model", options: PresetOption[]) =>
    createView<UiProps>()
      .render(
        <PresetPicker
          theme={theme}
          field={field}
          options={options}
          value={undefined}
          note={null}
          onPick={vi.fn()}
          onClose={vi.fn()}
        />,
      )
      .filter(({ props }) => props.accessibilityRole === "radio");

  it("shows a mode's icon and its wrapping description", () => {
    const [row] = rows("mode", [
      { value: "plan", label: "Plan", hint: "Reads only", icon: "Shield" },
    ]);
    expect(row!.props.accessibilityLabel).toBe("Plan, Reads only");
    expect(icons(row!)).toEqual([["Shield", "muted"]]);
    expect(texts(row!)).toEqual([
      { text: "Plan", color: "foreground", lines: 1 },
      { text: "Reads only", color: "muted", lines: undefined },
    ]);
    expect(pressableStyle(row!)).toMatchObject({ minHeight: 44, paddingVertical: 6 });
    expect(pressableStyle(row!)).not.toHaveProperty("height");
  });

  it("colors an unattended mode's icon and names it only for screen readers", () => {
    const [described, plain] = rows("mode", [
      { value: "a", label: "Bypass", hint: "No prompts", icon: "ShieldAlert", unattended: true },
      { value: "b", label: "Full", icon: "ShieldOff", unattended: true },
    ]);
    expect(described!.props.accessibilityLabel).toBe("Bypass, unattended, No prompts");
    expect(icons(described!)).toEqual([["ShieldAlert", "warning"]]);
    expect(texts(described!).map(({ text, color }) => [text, color])).toEqual([
      ["Bypass", "foreground"],
      ["No prompts", "muted"],
    ]);
    expect(plain!.props.accessibilityLabel).toBe("Full, unattended");
    expect(texts(plain!)).toEqual([{ text: "Full", color: "foreground", lines: 1 }]);
  });

  it("keeps the alert and warning text for a mode the host lacks", () => {
    const [row] = rows("mode", [{ value: "gone", label: "gone", missing: true }]);
    expect(row!.props.accessibilityLabel).toBe("gone, not on this host");
    expect(icons(row!)).toEqual([["TriangleAlert", "warning"]]);
    expect(texts(row!).map(({ text, color }) => [text, color])).toEqual([
      ["gone", "warning"],
      ["Not on this host", "muted"],
    ]);
  });

  it("keeps the virtualized Model rows one line each at a fixed height", () => {
    const [row] = rows("model", [{ value: "m", label: "M", hint: "No thinking" }]);
    expect(texts(row!).map(({ lines }) => lines)).toEqual([1, 1]);
    const style = pressableStyle(row!);
    expect(style.height).toEqual(expect.any(Number));
    expect(style).not.toHaveProperty("minHeight");
    expect(style).not.toHaveProperty("paddingVertical");
  });
});

describe("PresetPill", () => {
  type PillProps = Partial<ComponentProps<typeof PresetPill>>;
  /** The pill's border, its icons before the chevron, and its value's color. */
  const look = (props: PillProps) => {
    const [pill] = createView<UiProps>().render(
      <PresetPill
        theme={theme}
        title="Mode"
        value="Value"
        accessibilityLabel="Preset mode: Value"
        compact={false}
        onPress={vi.fn()}
        {...props}
      />,
    );
    const [title, value, ...extra] = texts(pill!);
    expect([title!.text, value!.text, extra]).toEqual(["Mode", "Value", []]);
    expect(value!.lines).toBe(1);
    return {
      border: pressableStyle(pill!).borderColor,
      icons: icons(pill!).filter(([name]) => name !== "ChevronDown"),
      value: value!.color,
    };
  };

  it.each<[string, PillProps, ReturnType<typeof look>]>([
    ["neutral", {}, { border: "muted", icons: [], value: "foreground" }],
    [
      "a mode's icon",
      { icon: "Shield" },
      { border: "muted", icons: [["Shield", "muted"]], value: "foreground" },
    ],
    [
      "unattended",
      { icon: "ShieldAlert", unattended: true },
      { border: "warning", icons: [["ShieldAlert", "warning"]], value: "foreground" },
    ],
    [
      "a warning, over unattended",
      { tone: "warning", icon: "Shield", unattended: true },
      { border: "warning", icons: [["TriangleAlert", "warning"]], value: "warning" },
    ],
    [
      "an error, over unattended",
      { tone: "error", icon: "Shield", unattended: true },
      { border: "danger", icons: [["TriangleAlert", "danger"]], value: "foreground" },
    ],
  ])("shows %s", (_, props, expected) => {
    expect(look(props)).toEqual(expected);
  });
});
