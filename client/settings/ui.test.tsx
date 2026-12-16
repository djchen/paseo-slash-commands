import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Button,
  HoverPressable,
  IconButton,
  fontSizes,
  interfaceScale,
  useStyles,
  type Theme,
} from "./ui";
import { flatStyle } from "../../test/fixtures";

const { platform } = vi.hoisted(() => ({ platform: { OS: "web" } }));

vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useMemo: (factory: () => unknown) => factory(),
}));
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

  it("uses accessibilityLabel in place of the visible label", () => {
    expect(pressable({ accessibilityLabel: "Delete /review" }).accessibilityLabel).toBe(
      "Delete /review",
    );
    expect(pressable().accessibilityLabel).toBe("Save");
  });
});

describe("IconButton", () => {
  const props = (expanded?: boolean) => {
    const element = IconButton({
      theme,
      name: "Ellipsis",
      label: "More actions for /review",
      onPress: () => {},
      expanded,
    }) as ReactElement<Record<string, unknown>>;
    expect(element.type).toBe(HoverPressable);
    return element.props;
  };

  it.each([true, false])("forwards expanded=%s to HoverPressable", (expanded) => {
    expect(props(expanded).expanded).toBe(expanded);
  });

  it("leaves expanded undefined by default, so aria-expanded is omitted", () => {
    expect(props().expanded).toBeUndefined();
  });
});

describe("Interface size", () => {
  const sized = { colors: {}, fontSize: { base: 18, sm: 15 } } as Theme;
  // useMemo is mocked, so the hook can run outside a component.
  const useTextSizes = (host: Theme) => {
    const styles = useStyles(host);
    const label = (
      Button({ theme: host, label: "Save", onPress: () => {} }) as ReactElement<{
        children: ReactElement<{ style: unknown }>;
      }>
    ).props.children;
    return {
      text: styles.text.fontSize,
      title: styles.title.fontSize,
      heading: styles.heading.fontSize,
      input: flatStyle(styles.input).fontSize,
      muted: styles.muted.fontSize,
      danger: styles.danger.fontSize,
      warning: styles.warning.fontSize,
      success: styles.success.fontSize,
      button: flatStyle(label.props.style).fontSize,
    };
  };

  it("uses the host's base and secondary sizes", () => {
    expect(useTextSizes(sized)).toEqual({
      text: 18,
      title: 18,
      heading: 18,
      input: 18,
      muted: 15,
      danger: 15,
      warning: 15,
      success: 15,
      button: 15,
    });
    expect(interfaceScale(sized)).toBe(18 / 14);
  });

  it("falls back to 14 and 13 without theme.fontSize", () => {
    expect(fontSizes(theme)).toEqual({ base: 14, sm: 13 });
    expect(useTextSizes(theme)).toEqual({
      text: 14,
      title: 14,
      heading: 14,
      input: 14,
      muted: 13,
      danger: 13,
      warning: 13,
      success: 13,
      button: 13,
    });
    expect(interfaceScale(theme)).toBe(1);
  });
});
