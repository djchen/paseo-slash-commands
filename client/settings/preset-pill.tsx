import { Icon } from "@getpaseo/plugin/client/ui";
import type { Ref } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { describedByProps, useStyles, type Theme } from "./ui";

/** Fixed across Interface sizes, like Paseo's control minimums. */
const PILL_HEIGHT = 40;
/** Native touch targets grow to 44 pt; react-native-web ignores hitSlop. */
const HIT_SLOP = (44 - PILL_HEIGHT) / 2;

/**
 * A preset field's pill: a muted field name, then its value. Opens the field's picker. `tone`
 * colors the border (and adds a decorative ⚠); `describedBy` points at the note that explains it.
 * Without a `tone`, `icon` shows the mode's own icon, and `unattended` colors it and the border.
 */
export function PresetPill({
  theme,
  ref,
  title,
  value,
  accessibilityLabel,
  unset = false,
  tone,
  icon,
  unattended = false,
  disabled = false,
  expanded,
  compact,
  describedBy,
  onPress,
}: {
  theme: Theme;
  ref?: Ref<View>;
  /** The short field name; omitted for + Add preset. */
  title?: string;
  value: string;
  accessibilityLabel: string;
  /** Dashed: the field isn't set. */
  unset?: boolean;
  tone?: "warning" | "error";
  /** The mode's Paseo icon name. */
  icon?: string;
  /** The mode runs without asking; not a problem, so the value keeps its color. */
  unattended?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  compact: boolean;
  describedBy?: string;
  onPress(): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  let border = colors.foregroundMuted;
  if (tone === "error") border = colors.statusDanger;
  else if (tone === "warning" || unattended) border = colors.statusWarning;
  // A neutral border is the muted color, so the icon always matches it.
  const iconName = tone ? "TriangleAlert" : icon;
  const valueColor = tone === "warning" ? colors.statusWarning : colors.foreground;
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, expanded }}
      // react-native-web reads aria-expanded, not accessibilityState.expanded.
      aria-expanded={expanded}
      {...describedByProps(describedBy)}
      disabled={disabled}
      hitSlop={Platform.OS === "web" ? undefined : HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: PILL_HEIGHT,
        maxWidth: compact ? "100%" : 320,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 14,
        borderRadius: PILL_HEIGHT / 2,
        borderWidth: 1,
        // A text color, so it clears the 3:1 non-text minimum on every theme.
        borderColor: border,
        borderStyle: unset ? "dashed" : "solid",
        backgroundColor: pressed && !disabled ? colors.surface2 : "transparent",
        opacity: disabled ? 0.5 : 1,
      })}
    >
      {title ? <Text style={styles.muted}>{title}</Text> : null}
      {iconName ? <Icon name={iconName} size={14} color={border} /> : null}
      <Text
        numberOfLines={1}
        style={[
          styles.text,
          { flexShrink: 1, color: unset && title ? colors.foregroundMuted : valueColor },
        ]}
      >
        {value}
      </Text>
      {title ? <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} /> : null}
    </Pressable>
  );
}
