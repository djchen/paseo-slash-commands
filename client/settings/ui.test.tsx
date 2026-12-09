import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Button, type Theme } from "./ui";

const { platform } = vi.hoisted(() => ({ platform: { OS: "web" } }));

vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("react-native", () => ({
  Platform: platform,
  Pressable: "Pressable",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
}));

const theme = { colors: {} } as Theme;

function pressable(props: Partial<Parameters<typeof Button>[0]> = {}) {
  const element = Button({ theme, label: "Save", onPress: () => {}, ...props }) as ReactElement<
    Record<string, unknown>
  >;
  expect(element.type).toBe("Pressable");
  return element.props;
}

beforeEach(() => {
  platform.OS = "web";
});

describe("Button", () => {
  it("forwards its ref to the Pressable", () => {
    const ref = { current: null };
    expect(pressable({ ref }).ref).toBe(ref);
  });

  it("applies minHeight with a centered label", () => {
    expect((pressable({ minHeight: 44 }).style as unknown[]).at(-1)).toEqual({
      minHeight: 44,
      justifyContent: "center",
    });
    expect((pressable().style as unknown[]).at(-1)).toBeUndefined();
  });

  it("points aria-describedby at describedBy on web", () => {
    expect(pressable({ describedBy: ":desc:" })["aria-describedby"]).toBe(":desc:");
  });

  it("omits aria-describedby without describedBy", () => {
    expect(pressable()).not.toHaveProperty("aria-describedby");
  });

  it.each(["ios", "android"])("omits aria-describedby on %s", (os) => {
    platform.OS = os;
    expect(pressable({ describedBy: ":desc:" })).not.toHaveProperty("aria-describedby");
  });
});
