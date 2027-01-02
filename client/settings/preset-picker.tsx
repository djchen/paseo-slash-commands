import { FlatList, Icon, Modal, ProviderIcon, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, type Ref } from "react";
import {
  Platform,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type FlatList as NativeFlatList,
  type TextInput as NativeTextInput,
} from "react-native";
import type { PresetField } from "../../shared/commands";
import { useLiveRegion } from "../live-region";
import { rowMetrics } from "../picker";
import {
  PRESET_FIELD_TITLES,
  filterOptions,
  highlightedIndex,
  optionKey,
  stepHighlight,
  type PresetOption,
} from "./preset-model";
import {
  ROW_INSET,
  StatusRegion,
  interfaceScale,
  useStyles,
  type KeyEvent,
  type Theme,
} from "./ui";

/** Native touch targets; options are at least this tall. */
const OPTION_MIN_HEIGHT = 44;

/** An option's accessible name: its label, whether it's unattended, its hint, and whether the host lacks it. */
function optionLabel(option: PresetOption): string {
  return [
    option.label,
    option.unattended ? "unattended" : undefined,
    option.hint,
    option.missing ? "not on this host" : undefined,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * A preset field's picker: a host `Modal` (a dialog on wide layouts, a sheet on compact ones),
 * since Settings surfaces can't anchor a popover. Options are single-choice radios. Model adds a
 * filter field. `onPick` gets `undefined` for Don't change (or No preset).
 */
export function PresetPicker({
  theme,
  field,
  options,
  value,
  note,
  onPick,
  onClose,
}: {
  theme: Theme;
  field: PresetField;
  options: readonly PresetOption[];
  value: string | undefined;
  /** A muted line above the options, e.g. why thinking levels can't be listed. */
  note: string | null;
  onPick(value: string | undefined): void;
  onClose(): void;
}) {
  const styles = useStyles(theme);
  const title = PRESET_FIELD_TITLES[field];
  const isModel = field === "model";
  return (
    <Modal
      title={title}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content
        scrollable={!isModel}
        contentContainerStyle={isModel ? { paddingBottom: 16 } : undefined}
      >
        {note ? <Text style={styles.muted}>{note}</Text> : null}
        {isModel ? (
          <ModelOptions
            theme={theme}
            title={title}
            options={options}
            value={value}
            onPick={onPick}
          />
        ) : (
          <ListOptions
            theme={theme}
            field={field}
            title={title}
            options={options}
            value={value}
            onPick={onPick}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}

/** Provider, Mode, and Thinking: a host-scrolled radio group with roving focus. */
function ListOptions({
  theme,
  field,
  title,
  options,
  value,
  onPick,
}: {
  theme: Theme;
  field: PresetField;
  title: string;
  options: readonly PresetOption[];
  value: string | undefined;
  onPick(value: string | undefined): void;
}) {
  const checked = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const nodes = useRef<(View | null)[]>([]);
  // The focused option's key, not its position: the options can change while the picker is open.
  const focused = useRef(optionKey(options[checked]?.value));
  // Initial focus only.
  const initialChecked = useRef(checked);
  // Set when the focus frame found nothing to focus: a sheet can mount its content a frame later.
  const focusPending = useRef(false);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const frame = requestAnimationFrame(() => {
      const node = nodes.current[initialChecked.current];
      if (node) node.focus();
      else focusPending.current = true;
    });
    return () => {
      cancelAnimationFrame(frame);
      focusPending.current = false;
    };
  }, []);
  const move = (index: number) => {
    const target = Math.min(Math.max(index, 0), options.length - 1);
    nodes.current[target]?.focus();
  };
  const onKeyDown = (event: KeyEvent) => {
    const { key, shiftKey, altKey, ctrlKey, metaKey } = event;
    if (shiftKey || altKey || ctrlKey || metaKey) return;
    const found = options.findIndex((option) => optionKey(option.value) === focused.current);
    const index = found < 0 ? checked : found;
    if (key === "ArrowDown") move(index + 1);
    else if (key === "ArrowUp") move(index - 1);
    else if (key === "Home") move(0);
    else if (key === "End") move(options.length - 1);
    // Pressable activates on Enter; Space isn't a key press for a radio there. A focused option
    // that's no longer listed picks nothing.
    else if (key === " " || key === "Spacebar") {
      if (found >= 0) onPick(options[found]!.value);
    } else return;
    event.preventDefault();
  };
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={title}
      style={{ marginHorizontal: -ROW_INSET }}
      {...(Platform.OS === "web" ? ({ onKeyDown } as object) : {})}
    >
      {options.map((option, index) => (
        <OptionRow
          key={optionKey(option.value)}
          ref={(node: View | null) => {
            nodes.current[index] = node;
            if (node && index === checked && focusPending.current) {
              focusPending.current = false;
              node.focus();
            }
          }}
          theme={theme}
          field={field}
          option={option}
          checked={index === checked && option.value === value}
          tabbable={index === checked}
          onFocus={() => {
            focused.current = optionKey(option.value);
          }}
          onPress={() => onPick(option.value)}
        />
      ))}
    </View>
  );
}

/** Model: a pinned filter field above a virtualized list, with a highlight Enter picks. */
// oxlint-disable-next-line complexity -- one render owns the filter, highlight, and announcements
function ModelOptions({
  theme,
  title,
  options,
  value,
  onPick,
}: {
  theme: Theme;
  title: string;
  options: readonly PresetOption[];
  value: string | undefined;
  onPick(value: string | undefined): void;
}) {
  const styles = useStyles(theme);
  const web = Platform.OS === "web";
  // `key` is null until an arrow key picks a highlight; the query's first match is worked out
  // each render, so it follows the options as they change.
  const [search, setSearch] = useState<{ query: string; key: string | null }>(() => ({
    query: "",
    key: options.some((option) => option.value === value) ? optionKey(value) : null,
  }));
  const { query } = search;
  // Arrow keys re-render without changing the filter.
  const filtered = useMemo(() => filterOptions(options, query), [options, query]);
  const highlighted = highlightedIndex(filtered, search.key, query);
  const highlightedOption = filtered[highlighted];
  const { fontScale } = useWindowDimensions();
  const metrics = rowMetrics(interfaceScale(theme), fontScale, 1, OPTION_MIN_HEIGHT);
  const input = useRef<NativeTextInput>(null);
  const list = useRef<NativeFlatList<PresetOption>>(null);

  // Each query highlights its first match; Don't change is first in the unfiltered list.
  const updateQuery = (next: string) => setSearch({ query: next, key: null });

  useEffect(() => {
    if (!web) return;
    // The opener can take focus back in the same commit as autoFocus.
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [web]);
  useEffect(() => {
    if (highlighted < 0) return;
    try {
      list.current?.scrollToIndex({ index: highlighted, viewPosition: 0.5, animated: false });
    } catch {
      // Before the list's first layout there's nothing to scroll.
    }
    // Re-scroll when the filter query changes even if the highlighted index stays the same.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above
  }, [highlighted, query]);

  const noMatches = query.trim() !== "" && filtered.length <= 1;
  let announcement = "";
  if (noMatches) announcement = `No models match ${query.trim()}.`;
  else if (highlightedOption)
    announcement = `${optionLabel(highlightedOption)}, ${highlighted + 1} of ${filtered.length}`;
  const liveReady = useLiveRegion(announcement);

  return (
    <>
      <TextInput
        ref={input}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Filter models"
        placeholder="Filter models"
        placeholderTextColor={theme.colors.foregroundMuted}
        clearButtonMode={Platform.OS === "ios" ? "while-editing" : undefined}
        style={styles.input}
        value={query}
        onChangeText={updateQuery}
        blurOnSubmit={false}
        submitBehavior="submit"
        onKeyPress={(event) => {
          const { key, isComposing, shiftKey, altKey, ctrlKey, metaKey } =
            event.nativeEvent as unknown as KeyEvent;
          if (isComposing || shiftKey || altKey || ctrlKey || metaKey) return;
          if (key !== "ArrowDown" && key !== "ArrowUp") return;
          event.preventDefault();
          setSearch((current) => ({
            ...current,
            key: stepHighlight(
              // A text change can be queued ahead of this keypress.
              current.query === query ? filtered : filterOptions(options, current.query),
              current.key,
              key === "ArrowDown" ? 1 : -1,
              current.query,
            ),
          }));
        }}
        onSubmitEditing={(event) => {
          const { isComposing } = event.nativeEvent as typeof event.nativeEvent & {
            isComposing?: boolean;
          };
          if (!isComposing && !noMatches && highlightedOption) onPick(highlightedOption.value);
        }}
      />
      <StatusRegion text={liveReady ? announcement : ""} />
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={title}
        style={{ flex: 1, minHeight: 0, marginHorizontal: -ROW_INSET }}
      >
        <FlatList
          ref={list}
          data={filtered}
          extraData={highlighted}
          // As in the command picker: fixed rows (getItemLayout) scroll to unrendered ones.
          windowSize={5}
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
          keyExtractor={(option) => optionKey(option.value)}
          getItemLayout={(_, index) => ({
            length: metrics.row,
            offset: metrics.row * index,
            index,
          })}
          renderItem={({ item: option, index }) => (
            <OptionRow
              theme={theme}
              field="model"
              option={option}
              checked={option.value === value}
              highlighted={!noMatches && index === highlighted}
              metrics={metrics}
              onPress={() => onPick(option.value)}
            />
          )}
        />
        {noMatches ? (
          <Text style={[styles.muted, { paddingHorizontal: ROW_INSET }]}>
            No models match {query.trim()}.
          </Text>
        ) : null}
      </View>
    </>
  );
}

function OptionRow({
  theme,
  ref,
  field,
  option,
  checked,
  highlighted = false,
  tabbable,
  metrics,
  onFocus,
  onPress,
}: {
  theme: Theme;
  ref?: Ref<View>;
  field: PresetField;
  option: PresetOption;
  checked: boolean;
  highlighted?: boolean;
  /** Roving focus: whether Tab reaches this option; undefined leaves the default. */
  tabbable?: boolean;
  /** A fixed row height (the Model list); otherwise at least 44. */
  metrics?: ReturnType<typeof rowMetrics>;
  onFocus?(): void;
  onPress(): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  const iconName = option.missing ? "TriangleAlert" : option.icon;
  const warning = option.missing || option.unattended;
  const iconColor = warning ? colors.statusWarning : colors.foregroundMuted;
  return (
    <Pressable
      ref={ref}
      accessibilityRole="radio"
      accessibilityLabel={optionLabel(option)}
      accessibilityState={{ checked }}
      // react-native-web reads aria-checked, not accessibilityState.checked.
      aria-checked={checked}
      {...(tabbable === undefined ? {} : { tabIndex: tabbable ? 0 : -1 })}
      onFocus={onFocus}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        ...(metrics
          ? { height: metrics.row }
          : { minHeight: OPTION_MIN_HEIGHT, paddingVertical: 6 }),
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: ROW_INSET,
        borderRadius: 6,
        backgroundColor: highlighted || pressed || hovered ? colors.surface2 : "transparent",
      })}
    >
      {field === "provider" && option.value !== undefined ? (
        <ProviderIcon provider={option.value} size={16} />
      ) : null}
      {iconName ? <Icon name={iconName} size={14} color={iconColor} /> : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          numberOfLines={1}
          style={[
            styles.text,
            metrics ? { lineHeight: metrics.title } : null,
            warning ? { color: colors.statusWarning } : null,
          ]}
        >
          {option.label}
        </Text>
        {option.hint || option.missing ? (
          // Mode descriptions wrap; the Model list's fixed rows can't grow.
          <Text
            numberOfLines={metrics ? 1 : undefined}
            style={[styles.muted, metrics ? { lineHeight: metrics.detail } : null]}
          >
            {option.missing ? "Not on this host" : option.hint}
          </Text>
        ) : null}
      </View>
      {checked ? <Icon name="Check" size={16} color={colors.foreground} /> : null}
    </Pressable>
  );
}
