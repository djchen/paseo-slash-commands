import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState, type ReactNode, type Ref } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

export type Theme = PluginSurfaceProps["theme"];

/** `theme.fontSize.base` at Paseo's default Interface size. */
const DEFAULT_BASE = 14;
/** Without `theme.fontSize`, keep this plugin's own sizes (not the host's 12 px secondary text). */
const FALLBACK_SIZES = { base: DEFAULT_BASE, sm: 13 } as const;

/** Body and secondary text sizes, following Paseo's Interface size when the host reports it. */
export function fontSizes(theme: Theme): { base: number; sm: number } {
  const { fontSize } = theme;
  return fontSize ? { base: fontSize.base, sm: fontSize.sm } : FALLBACK_SIZES;
}

/**
 * The Interface size relative to Paseo's default, for line and field heights that should keep
 * their proportions. Control minimums, icons, padding, and gaps stay fixed, as in Paseo.
 */
export function interfaceScale(theme: Theme): number {
  return fontSizes(theme).base / DEFAULT_BASE;
}

/** Lets a live region register before its first message. */
export const ANNOUNCE_DELAY_MS = 100;
// Paseo's desktop web dialog stays mounted (aria-modal) through its exit animation
// (`WEB_EXIT_DURATION_MS` in app/src/components/adaptive-modal-sheet.tsx), and the plugin SDK's
// Modal reports no "closed" event, so wait past it before focusing or announcing behind it.
export const DIALOG_EXIT_MS = 250;

/** A web keyboard event as react-native-web passes it to key handlers. */
export type KeyEvent = {
  key: string;
  isComposing?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
};

/**
 * Picker rows and footers pad their text by this much and bleed their area out by it, so text lines
 * up with the title while highlights extend past it.
 */
export const ROW_INSET = 12;

/** Clipped rather than hidden, so web screen readers and TalkBack still read it. */
const visuallyHidden = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  overflow: "hidden",
} as const;

/** A visually hidden polite live region; mount it empty so later text is announced. */
export function StatusRegion({ text }: { text: string | null }) {
  return (
    <Text role="status" aria-live="polite" accessibilityLiveRegion="polite" style={visuallyHidden}>
      {text ?? ""}
    </Text>
  );
}

/**
 * Spread onto a control to point `aria-describedby` at the `nativeID` of text describing it, on
 * web only. It isn't in React Native's types; react-native-web passes it through.
 */
export function describedByProps(id: string | undefined): object {
  return Platform.OS === "web" && id ? { "aria-describedby": id } : {};
}

const base = StyleSheet.create({
  button: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6, borderWidth: 1 },
  buttonText: { fontWeight: "500" },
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
    const size = fontSizes(theme);
    return {
      ...base,
      text: { color: colors.foreground, fontSize: size.base },
      title: { color: colors.foreground, fontSize: size.base, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: size.sm },
      danger: { color: colors.statusDanger, fontSize: size.sm },
      warning: { color: colors.statusWarning, fontSize: size.sm },
      success: { color: colors.statusSuccess, fontSize: size.sm },
      heading: { fontSize: size.base, fontWeight: "600" as const },
      mono: { fontFamily: "monospace" },
      /** An empty value shown as its fallback, like a placeholder. */
      placeholder: { color: colors.foregroundMuted, fontStyle: "italic" as const },
      input: [
        base.input,
        {
          backgroundColor: colors.surface2,
          borderColor: colors.border,
          color: colors.foreground,
          fontSize: size.base,
        },
      ],
      stack: { gap: 6 },
      panel: {
        gap: 6,
        padding: 12,
        borderWidth: 1,
        borderRadius: 6,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      },
      divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
    };
  }, [theme]);
}

function buttonColors(
  colors: Theme["colors"],
  primary?: boolean,
  danger?: boolean,
  dangerText?: boolean,
) {
  if (primary) return { background: colors.accent, foreground: colors.accentForeground };
  if (danger) return { background: colors.statusDanger, foreground: colors.surface0 };
  if (dangerText) return { background: "transparent", foreground: colors.statusDanger };
  return { background: "transparent", foreground: colors.foreground };
}

/** Pressed controls dim slightly. */
const pressedOpacity = (pressed: boolean) => (pressed ? 0.75 : 1);

export function Button({
  theme,
  label,
  accessibilityLabel,
  onPress,
  disabled,
  primary,
  danger,
  dangerText,
  ref,
  describedBy,
  minHeight,
}: {
  theme: Theme;
  label: string;
  /** Replaces `label` for screen readers, e.g. to name what an action applies to. */
  accessibilityLabel?: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  /** Filled red, for the confirmation of a destructive action. */
  danger?: boolean;
  /** Red text on the plain button, for a destructive action that still asks to confirm. */
  dangerText?: boolean;
  ref?: Ref<View>;
  /** The `nativeID` of text describing the button; sets `aria-describedby` on web. */
  describedBy?: string;
  /** A taller touch target; the label stays vertically centered. */
  minHeight?: number;
}) {
  const { colors } = theme;
  const { background, foreground } = buttonColors(colors, primary, danger, dangerText);
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: !!disabled }}
      {...describedByProps(describedBy)}
      disabled={disabled}
      onPress={onPress}
      style={[
        base.button,
        {
          backgroundColor: background,
          borderColor: primary || danger ? background : colors.border,
          opacity: disabled ? 0.5 : 1,
        },
        minHeight === undefined ? undefined : { minHeight, justifyContent: "center" },
      ]}
    >
      <Text style={[base.buttonText, { color: foreground, fontSize: fontSizes(theme).sm }]}>
        {label}
      </Text>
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

function setRef<T>(ref: Ref<T> | undefined, node: T | null): void {
  if (typeof ref === "function") ref(node);
  else if (ref) ref.current = node;
}

/**
 * A borderless button that highlights on hover or press. `title` is the web tooltip and, unless
 * `accessibilityLabel` is given, the label. Omit `title` when visible text already says it, so
 * hovering doesn't repeat it; `accessibilityLabel` is then required. `children` gets whether the control is hovered or
 * pressed. `accessibilityHint` is passed through. `expanded` sets `aria-expanded` (omitted when
 * undefined) and keeps the hover fill while true.
 */
export function HoverPressable({
  theme,
  title,
  accessibilityLabel,
  accessibilityHint,
  disabled = false,
  focusable,
  expanded,
  onPress,
  style,
  children,
  ref,
}: (
  | { title: string; accessibilityLabel?: string }
  | { title?: undefined; accessibilityLabel: string }
) & {
  theme: Theme;
  accessibilityHint?: string;
  disabled?: boolean;
  /** Whether keyboard focus (web Tab order) or accessibility focus can reach the control. */
  focusable?: boolean;
  expanded?: boolean;
  onPress(): void;
  style: StyleProp<ViewStyle>;
  children(active: boolean): ReactNode;
  /** For moving focus to the control; the web tooltip keeps working. */
  ref?: Ref<View>;
}) {
  const { colors } = theme;
  const [hoverState, setHovered] = useState(false);
  // A disabled control may stop receiving hover-out events.
  if (disabled && hoverState) setHovered(false);
  const hovered = hoverState && !disabled;
  const titleRef = useWebTitleRef(title ?? "");
  const hasTitle = title !== undefined;
  const mergedRef = useCallback(
    (node: View | null) => {
      if (hasTitle) titleRef(node);
      setRef(ref, node);
    },
    [hasTitle, titleRef, ref],
  );
  return (
    <Pressable
      ref={hasTitle || ref ? mergedRef : undefined}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled }}
      // react-native-web reads aria-expanded, not accessibilityState.expanded.
      aria-expanded={expanded}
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
            backgroundColor: activePress || hovered || expanded ? colors.surface2 : "transparent",
            opacity: disabled ? 0.5 : pressedOpacity(activePress),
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
  expanded,
  hint,
  ref,
}: {
  theme: Theme;
  name: string;
  label: string;
  onPress(): void;
  disabled?: boolean;
  focusable?: boolean;
  danger?: boolean;
  /** Whether the menu or panel the button toggles is open; sets `aria-expanded`. */
  expanded?: boolean;
  /** Why the button is disabled, say: the accessibility hint, and the tooltip in place of the label. */
  hint?: string;
  ref?: Ref<View>;
}) {
  const { colors } = theme;
  const activeColor = danger ? colors.statusDanger : colors.foreground;
  return (
    <HoverPressable
      theme={theme}
      title={hint ?? label}
      accessibilityLabel={label}
      accessibilityHint={hint}
      disabled={disabled}
      focusable={focusable}
      expanded={expanded}
      onPress={onPress}
      style={base.iconButton}
      ref={ref}
    >
      {(active) => (
        <Icon name={name} size={16} color={active ? activeColor : colors.foregroundMuted} />
      )}
    </HoverPressable>
  );
}

export function Row({ children }: { children: ReactNode }) {
  return <View style={base.row}>{children}</View>;
}

const EMPTY_NOTES: readonly string[] = [];

export function Notes({
  theme,
  errors = EMPTY_NOTES,
  warnings = EMPTY_NOTES,
}: {
  theme: Theme;
  errors?: readonly string[];
  warnings?: readonly string[];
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
