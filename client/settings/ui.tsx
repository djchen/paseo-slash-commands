import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

export type Theme = PluginSurfaceProps["theme"];

const base = StyleSheet.create({
  button: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6, borderWidth: 1 },
  buttonText: { fontSize: 13, fontWeight: "500" },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  input: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14 },
});

export function useStyles(theme: Theme) {
  return useMemo(() => {
    const { colors } = theme;
    return {
      text: { color: colors.foreground, fontSize: 14 },
      title: { color: colors.foreground, fontSize: 14, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: 13 },
      danger: { color: colors.statusDanger, fontSize: 13 },
      warning: { color: colors.statusWarning, fontSize: 13 },
      success: { color: colors.statusSuccess, fontSize: 13 },
      heading: { fontSize: 14, fontWeight: "600" as const },
      mono: { fontFamily: "monospace" },
      input: [
        base.input,
        { backgroundColor: colors.surface2, borderColor: colors.border, color: colors.foreground },
      ],
      row: base.row,
      stack: { gap: 6 },
      item: { paddingVertical: 10, paddingHorizontal: 12, gap: 4 },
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
  const foreground = primary ? colors.accentForeground : danger ? colors.surface0 : colors.foreground;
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

export function Row({ children }: { children: ReactNode }) {
  return <View style={base.row}>{children}</View>;
}

export function Notes({ theme, errors = [], warnings = [] }: { theme: Theme; errors?: string[]; warnings?: string[] }) {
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
