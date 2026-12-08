import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";

export type Theme = PluginSurfaceProps["theme"];

const base = StyleSheet.create({
  button: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6, borderWidth: 1 },
  buttonText: { fontSize: 13, fontWeight: "500" },
  iconButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 6,
  },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  input: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  compactItem: { paddingVertical: 2, paddingHorizontal: 4 },
  compactRow: { flexDirection: "row", alignItems: "center" },
  compactEdit: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 5,
    paddingLeft: 8,
    paddingRight: 14,
    borderRadius: 6,
  },
  compactText: { flex: 1, minWidth: 0 },
  compactNotes: { paddingHorizontal: 8, paddingBottom: 8 },
  problemName: { flex: 1, minWidth: 0, paddingVertical: 8, paddingHorizontal: 8 },
});

export function useStyles(theme: Theme) {
  return useMemo(() => {
    const { colors } = theme;
    return {
      ...base,
      text: { color: colors.foreground, fontSize: 14 },
      title: { color: colors.foreground, fontSize: 14, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: 13 },
      danger: { color: colors.statusDanger, fontSize: 13 },
      warning: { color: colors.statusWarning, fontSize: 13 },
      success: { color: colors.statusSuccess, fontSize: 13 },
      heading: { fontSize: 14, fontWeight: "600" as const },
      mono: { fontFamily: "monospace" },
      /** An empty value shown as its fallback, like a placeholder. */
      placeholder: { color: colors.foregroundMuted, fontStyle: "italic" as const },
      input: [
        base.input,
        { backgroundColor: colors.surface2, borderColor: colors.border, color: colors.foreground },
      ],
      stack: { gap: 6 },
      divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    };
  }, [theme]);
}

export function Button({
  theme,
  label,
  onPress,
  disabled,
  primary,
  danger,
}: {
  theme: Theme;
  label: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
}) {
  const { colors } = theme;
  const background = primary ? colors.accent : danger ? colors.statusDanger : "transparent";
  const foreground = primary
    ? colors.accentForeground
    : danger
      ? colors.surface0
      : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        base.button,
        {
          backgroundColor: background,
          borderColor: primary || danger ? background : colors.border,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Text style={[base.buttonText, { color: foreground }]}>{label}</Text>
    </Pressable>
  );
}

/** Sets the native HTML `title` attribute on web hosts where React Native Web strips unknown props. */
function useWebTitleRef(title: string) {
  // Stable per title, so re-renders (e.g. on hover) don't detach and re-attach the ref.
  return useCallback(
    (node: View | null) => {
      const element = node as unknown as {
        setAttribute?(name: string, value: string): void;
      } | null;
      element?.setAttribute?.("title", title);
    },
    [title],
  );
}

/**
 * A borderless button that highlights on hover or press. `title` is the web tooltip and, unless
 * `accessibilityLabel` is given, the label. `children` gets whether the control is hovered or pressed.
 */
export function HoverPressable({
  theme,
  title,
  accessibilityLabel,
  disabled = false,
  focusable,
  onPress,
  style,
  children,
}: {
  theme: Theme;
  title: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  /** Whether keyboard focus (web Tab order) or accessibility focus can reach the control. */
  focusable?: boolean;
  onPress(): void;
  style: StyleProp<ViewStyle>;
  children(active: boolean): ReactNode;
}) {
  const { colors } = theme;
  const [hoverState, setHovered] = useState(false);
  // A disabled control may stop receiving hover-out events.
  if (disabled && hoverState) setHovered(false);
  const hovered = hoverState && !disabled;
  const titleRef = useWebTitleRef(title);
  return (
    <Pressable
      ref={titleRef}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled }}
      disabled={disabled}
      focusable={focusable}
      // react-native-web's Pressable ignores focusable={false} for the Tab order.
      tabIndex={focusable === false ? -1 : undefined}
      onPress={onPress}
      onHoverIn={() => setHovered(!disabled)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => {
        const activePress = pressed && !disabled;
        return [
          style,
          {
            backgroundColor: activePress || hovered ? colors.surface2 : "transparent",
            opacity: disabled ? 0.5 : activePress ? 0.75 : 1,
          },
        ];
      }}
    >
      {({ pressed }) => children(!disabled && (pressed || hovered))}
    </Pressable>
  );
}

export function IconButton({
  theme,
  name,
  label,
  onPress,
  disabled = false,
  focusable,
  danger,
}: {
  theme: Theme;
  name: string;
  label: string;
  onPress(): void;
  disabled?: boolean;
  focusable?: boolean;
  danger?: boolean;
}) {
  const { colors } = theme;
  return (
    <HoverPressable
      theme={theme}
      title={label}
      disabled={disabled}
      focusable={focusable}
      onPress={onPress}
      style={base.iconButton}
    >
      {(active) => (
        <Icon
          name={name}
          size={16}
          color={
            active ? (danger ? colors.statusDanger : colors.foreground) : colors.foregroundMuted
          }
        />
      )}
    </HoverPressable>
  );
}

export function Row({ children }: { children: ReactNode }) {
  return <View style={base.row}>{children}</View>;
}

export function Notes({
  theme,
  errors = [],
  warnings = [],
}: {
  theme: Theme;
  errors?: string[];
  warnings?: string[];
}) {
  const styles = useStyles(theme);
  if (errors.length === 0 && warnings.length === 0) return null;
  return (
    <View style={styles.stack}>
      {errors.map((note) => (
        <Text key={`e:${note}`} style={styles.danger}>
          {note}
        </Text>
      ))}
      {warnings.map((note) => (
        <Text key={`w:${note}`} style={styles.warning}>
          {note}
        </Text>
      ))}
    </View>
  );
}
