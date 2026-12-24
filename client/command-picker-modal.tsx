import {
  FlatList,
  Icon,
  Modal,
  ProviderIcon,
  Shortcut,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type FlatList as NativeFlatList,
  type TextInput as NativeTextInput,
} from "react-native";
import {
  collapseWhitespace,
  displayDescription,
  presetSummary,
  previewLabel,
  validPreset,
  type Command,
} from "../shared/commands";
import {
  applyingLabel,
  disarmHighlight,
  emptyCommandsMessage,
  firstHighlight,
  highlightIndex,
  parsedMatches,
  parsePickerQuery,
  PICKER_ACTION,
  pickerAnnouncement,
  pinnedLabel,
  presetLabel,
  reconcileHighlight,
  rowMetrics,
  startsUnpinned,
  stepHighlight,
  templateExcerpt,
  templateMatchLabel,
  type Highlight,
  type PickerQuery,
} from "./picker";
import { effectiveArgumentHint } from "../shared/template";
import { useLiveRegion } from "./live-region";
import {
  Button,
  HoverPressable,
  IconButton,
  describedByProps,
  interfaceScale,
  useStyles,
  ROW_INSET,
  StatusRegion,
  type KeyEvent,
  type Theme,
} from "./settings/ui";

const MANAGE_COMMANDS_LABEL = "Manage commands";
/** Matches the gap Paseo's modal content puts between its children. */
const LIST_FOOTER_GAP = 16;

// oxlint-disable-next-line complexity -- one render owns the picker's highlight, focus, and announcements
export function CommandPickerModal({
  onOpenChange,
  commands,
  catalogEmpty,
  message,
  appliesPresets = false,
  applyingName,
  onPick,
  onManageCommands,
  theme,
}: {
  /** `restoreFocus` is false when Paseo closed the picker because its panel was hidden. */
  onOpenChange(open: boolean, options: { restoreFocus: boolean }): void;
  commands: readonly Command[];
  /**
   * Whether the commands folder holds no files at all (rather than only invalid or reserved ones).
   * Only read when `commands` is empty.
   */
  catalogEmpty: boolean;
  /** The composer's text, which a pick replaces (and, without typed arguments, uses as arguments). */
  message: string;
  /**
   * Draft picks apply presets, so draft rows and announcements show them; a running agent's picks
   * don't, so its picker omits presets.
   */
  appliesPresets?: boolean;
  /**
   * The picked command whose preset is being applied. Until it's cleared, the picker shows progress
   * and can only be dismissed.
   */
  applyingName?: string;
  /** `args` is undefined for a plain pick, and the typed arguments (maybe empty) in arguments mode. */
  onPick(name: string, args?: string): void;
  /** Opens the plugin's settings; the caller closes the picker. */
  onManageCommands(): void;
  theme: Theme;
}) {
  const [search, setSearch] = useState<SearchState>(() => searchFor(commands, ""));
  const { query } = search;
  // The parse from the keystroke (or the last catalog update), so typing parses the query once.
  const parsedNow = search.parsedAgainst === commands;
  const parsed = parsedNow ? search.parsed : parsePickerQuery(commands, query);
  // Arguments mode's single row is memoized on its command, so typing arguments or an unrelated
  // render doesn't rerun the scroll effect (extraData still re-renders the row's arguments).
  const matches = useMemo(
    () => parsedMatches(parsed),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- see the comment above
    [parsed.mode === "args" ? parsed.command : parsed],
  );
  // A derived hint scans the whole template, so only when the command changes, not per keystroke.
  const argsCommand = parsed.mode === "args" ? parsed.command : null;
  const argumentHint = useMemo(
    () => (argsCommand ? effectiveArgumentHint(argsCommand) : ""),
    [argsCommand],
  );
  // Catalog updates keep the highlighted command by name; if it's gone, or the same query now
  // means search instead of arguments (or the reverse), Enter needs fresh navigation.
  const modeChanged = parsed.mode !== search.parsed.mode;
  const highlight = modeChanged
    ? disarmHighlight(matches, search.highlight)
    : reconcileHighlight(matches, search.highlight);
  if (!parsedNow || highlight !== search.highlight)
    setSearch({ query, parsed, parsedAgainst: commands, highlight });
  const highlighted = highlightIndex(matches, highlight);
  const applying = applyingName === undefined ? null : applyingLabel(applyingName);
  const busy = applying !== null;
  // While busy, losing the last command keeps the search and progress; the owner ends the pick.
  const isEmpty = commands.length === 0 && !busy;
  const hasMessage = message.trim() !== "";
  const web = Platform.OS === "web";
  const announcement = isEmpty
    ? null
    : (applying ??
      pickerAnnouncement(parsed, highlight, commands, {
        arrowKeys: web,
        hasMessage,
        appliesPresets,
      }));
  // Every query change highlights its first result, so a stale highlight isn't reported as lost.
  const updateQuery = (next: string) => {
    if (!busy) setSearch(searchFor(commands, next));
  };
  const pick = (name: string) => {
    if (!busy) onPick(name, parsed.mode === "args" ? parsed.args : undefined);
  };
  // Draft presets become future draft defaults, like manual settings changes. Intentionally no warning.
  let helper = helperText(parsed, argumentHint, hasMessage, web);
  if (!appliesPresets && commands.some((command) => command.preset)) {
    helper += " Presets skipped in existing agents.";
  }
  helper = applying ?? helper;
  const descriptionId = useId();
  const extraData = useMemo(() => ({ highlighted, parsed, busy }), [highlighted, parsed, busy]);

  const input = useRef<NativeTextInput>(null);
  const list = useRef<NativeFlatList<Command>>(null);
  const manage = useRef<View>(null);
  // Set when the focus frame found nothing to focus: a sheet can mount its content a frame later.
  const focusManagePending = useRef(false);
  const manageRef = useCallback((node: View | null) => {
    manage.current = node;
    if (node && focusManagePending.current) {
      focusManagePending.current = false;
      node.focus();
    }
  }, []);
  const emptyMessage = useRef<Text | null>(null);
  // Set when the last command disappears before a sheet has committed the message (compact
  // layouts portal their content a commit later), so the message takes focus as it attaches.
  const focusEmptyPending = useRef(false);
  const emptyMessageRef = useCallback((node: Text | null) => {
    emptyMessage.current = node;
    if (node && focusEmptyPending.current) {
      focusEmptyPending.current = false;
      node.focus();
    }
  }, []);
  const showedCommands = useRef(!isEmpty);
  const { fontScale, width } = useWindowDimensions();
  // Assumes the OS font scale multiplies the host's already-scaled sizes (unverified on native).
  const scale = interfaceScale(theme);
  const metrics = rowMetrics(scale, fontScale);
  const iconSize = Math.round(14 * scale);
  const rowHeight = metrics.row;
  const styles = useStyles(theme);
  const emptyText = catalogEmpty
    ? "No commands yet. Create one in Manage commands."
    : "None of your commands can run. Open Manage commands to see why.";
  useEffect(() => {
    if (isEmpty && showedCommands.current) {
      // On web, focus a non-action immediately, before the focus trap can move focus to Close.
      // Native announces the empty state instead (below).
      if (Platform.OS !== "web") return;
      if (emptyMessage.current) emptyMessage.current.focus();
      else focusEmptyPending.current = true;
      return () => {
        focusEmptyPending.current = false;
      };
    }
    if (!isEmpty) showedCommands.current = true;
    if (Platform.OS !== "web") return;
    // The Command Center can restore focus to its opener in the same commit as autoFocus.
    const frame = requestAnimationFrame(() => {
      const target = input.current ?? manage.current;
      if (target) target.focus();
      else focusManagePending.current = isEmpty;
    });
    return () => {
      cancelAnimationFrame(frame);
      focusManagePending.current = false;
    };
  }, [isEmpty]);
  // Focus stays in the search field throughout. The empty state has no status.
  const liveReady = useLiveRegion(announcement, isEmpty);
  // Native screen readers lose the search field (and its status region) with nothing taking focus
  // when the last command disappears, and a live region doesn't announce what it mounts with, so
  // say why it went away, and again if the reason changes. Opening empty stays silent.
  const emptyStatus = isEmpty ? emptyText : null;
  const announcedEmpty = useRef(emptyStatus);
  useEffect(() => {
    if (emptyStatus === announcedEmpty.current) return;
    announcedEmpty.current = emptyStatus;
    if (Platform.OS !== "web" && emptyStatus !== null)
      AccessibilityInfo.announceForAccessibility(emptyStatus);
  }, [emptyStatus]);
  // A clicked row is disabled while focused, which drops focus out of a compact sheet (it has no
  // focus trap), so return it to the search field: Escape and Shift+Tab to Close work from there.
  useEffect(() => {
    if (busy && Platform.OS === "web") input.current?.focus();
  }, [busy]);
  // Until the list's first layout, FlatList takes its height as 0, so centering the first row would
  // scroll half a row past it. Its onLayout records the height before calling ours. A layout shorter
  // than a row (before the footer hides) scrolls the first row partly out of view, so re-center as
  // the height changes until it fits a row. Later resizes keep the user's scroll position unless
  // it would hide the highlight (below). The empty state unmounts the list, so the next one waits
  // for its own layout.
  const [centeredHeight, setCenteredHeight] = useState(0);
  const [listHeight, setListHeight] = useState(0);
  if (isEmpty && centeredHeight !== 0) setCenteredHeight(0);
  // Without room for a result row and the footer (a short window or large text), the results win:
  // Manage commands is unlikely to be wanted there, and a squeezed list hides every result. The
  // footer's estimate (button, divider, and gap) holds until it reports its own height.
  const [listArea, setListArea] = useState<number | null>(null);
  const [footerHeight, setFooterHeight] = useState((web ? 36 : 44) + 5);
  if (isEmpty && listArea !== null) setListArea(null);
  const showFooter = listArea === null || listArea >= rowHeight + LIST_FOOTER_GAP + footerHeight;
  useLayoutEffect(() => {
    if (centeredHeight > 0 && highlighted >= 0) {
      list.current?.scrollToIndex({ index: highlighted, viewPosition: 0.5, animated: false });
    }
    // Re-center when the filtered list changes even if the highlighted index stays the same.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above
  }, [highlighted, matches, centeredHeight]);
  // A shorter window can leave the highlight outside the list, so scroll just far enough to show
  // it. Web only: native has no synchronous scroll offset, and its sheets resize at snap points.
  useLayoutEffect(() => {
    if (!web || highlighted < 0 || listHeight < rowHeight) return;
    const node = list.current?.getScrollableNode() as { scrollTop: number } | undefined;
    if (!node) return;
    const top = highlighted * rowHeight;
    const offset = node.scrollTop;
    const target = Math.min(top, Math.max(offset, top + rowHeight - listHeight));
    if (target !== offset) list.current?.scrollToOffset({ offset: target, animated: false });
    // Only a resize or a new row height (Interface size): a new highlight or matches already
    // re-centered above.
    // oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- deliberately resize-only (see above)
  }, [listHeight, rowHeight]);

  return (
    <Modal
      title="Slash Commands"
      // shortcut: window width approximates when Commands moves out of the toolbar and loses
      // its shortcut, until Paseo exposes whether the action is active.
      icon={
        width >= 800 ? (
          <View aria-hidden>
            <Shortcut action={PICKER_ACTION} />
          </View>
        ) : null
      }
      open
      onOpenChange={(next) =>
        // On web, Paseo also closes the modal when its panel is hidden (switching tabs, navigating),
        // after removing the content. Escape, the backdrop, and the close button leave the search
        // field (or the empty state's button) mounted. Native sheets unmount it on every dismissal,
        // so they always restore.
        onOpenChange(next, {
          restoreFocus: Platform.OS !== "web" || input.current !== null || manage.current !== null,
        })
      }
    >
      <Modal.Content
        // The list bounds itself; the empty state has no list, so let the host scroll it rather
        // than clip Manage commands in a short window.
        scrollable={isEmpty}
        // The pinned footer's button has its own padding, so the default 24px below it looks loose.
        contentContainerStyle={isEmpty ? undefined : { paddingBottom: 16 }}
      >
        {isEmpty ? (
          <View style={{ alignItems: "flex-start", gap: 12 }}>
            <Text
              ref={emptyMessageRef}
              nativeID={descriptionId}
              style={styles.muted}
              {...(web ? ({ tabIndex: -1 } as object) : {})}
            >
              {emptyText}
            </Text>
            <Button
              ref={manageRef}
              theme={theme}
              label={MANAGE_COMMANDS_LABEL}
              primary
              describedBy={descriptionId}
              // Pointer targets can be compact; keep native touch targets at 44pt, like the footer.
              // (Hit slop can't do this: touches beyond the parent's bounds never reach the button.)
              minHeight={web ? undefined : 44}
              onPress={onManageCommands}
            />
          </View>
        ) : (
          <>
            <View style={styles.stack}>
              <TextInput
                ref={input}
                autoFocus
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Search slash commands"
                // A changing hint isn't announced, but it's how screen reader users learn the rules.
                // react-native-web ignores accessibilityHint; aria-describedby gives a live
                // description there.
                accessibilityHint={web ? undefined : helper}
                {...describedByProps(descriptionId)}
                placeholder="Search, or /name arguments"
                placeholderTextColor={theme.colors.foregroundMuted}
                clearButtonMode={Platform.OS === "ios" ? "while-editing" : undefined}
                style={styles.input}
                value={query}
                // Read-only on web, so the field keeps focus and Escape still reaches the dialog.
                editable={!busy}
                onChangeText={updateQuery}
                blurOnSubmit={false}
                submitBehavior="submit"
                onKeyPress={(event) => {
                  const { key, isComposing, shiftKey, altKey, ctrlKey, metaKey } =
                    event.nativeEvent as KeyEvent;
                  // Modified keys keep their usual meaning, such as Shift+Tab or Shift+ArrowUp to select text.
                  // While busy, Tab only moves focus.
                  if (busy || isComposing || shiftKey || altKey || ctrlKey || metaKey) return;
                  if (key === "Tab") {
                    // Completes the highlighted name so arguments can follow; otherwise Tab moves focus.
                    // Not repeatable: `/name ` is already arguments mode.
                    const command = matches[highlighted];
                    if (!web || parsed.mode !== "search" || !command) return;
                    event.preventDefault();
                    updateQuery(`/${command.name} `);
                    return;
                  }
                  if (key !== "ArrowDown" && key !== "ArrowUp") return;
                  event.preventDefault();
                  setSearch((current) => ({
                    ...current,
                    highlight: stepHighlight(
                      matches,
                      reconcileHighlight(matches, current.highlight),
                      key === "ArrowDown" ? 1 : -1,
                    ),
                  }));
                }}
                onSubmitEditing={(event) => {
                  const { isComposing } = event.nativeEvent as typeof event.nativeEvent & {
                    isComposing?: boolean;
                  };
                  const command = matches[highlighted];
                  if (!isComposing && command) pick(command.name);
                }}
              />
              <Text nativeID={descriptionId} style={styles.muted}>
                {helper}
              </Text>
            </View>
            <StatusRegion text={liveReady ? announcement : ""} />
            <View
              // Fills what the search leaves, whether or not the footer shows, so its height decides that.
              style={{
                flex: 1,
                minHeight: 0,
                gap: LIST_FOOTER_GAP,
                marginHorizontal: -ROW_INSET,
              }}
              onLayout={(event) => setListArea(event.nativeEvent.layout.height)}
            >
              <FlatList
                ref={list}
                data={matches}
                extraData={extraData}
                // Five screens of rows, not FlatList's default 21: getItemLayout's fixed rows let
                // scrollToIndex reach rows that aren't rendered yet.
                windowSize={5}
                style={{ flex: 1, minHeight: 0 }}
                onLayout={(event) => {
                  const { height } = event.nativeEvent.layout;
                  setCenteredHeight((previous) => (previous >= rowHeight ? previous : height));
                  setListHeight(height);
                }}
                keyboardShouldPersistTaps="handled"
                keyExtractor={({ name }) => name}
                getItemLayout={(_, index) => ({
                  length: rowHeight,
                  offset: rowHeight * index,
                  index,
                })}
                ListEmptyComponent={
                  parsed.mode === "search" && !busy ? (
                    <Text style={[styles.muted, { paddingHorizontal: ROW_INSET }]}>
                      {emptyCommandsMessage(parsed)}
                    </Text>
                  ) : null
                }
                renderItem={({ item: command, index }) => {
                  const { name, description } = command;
                  const showPreset = appliesPresets && command.preset !== undefined;
                  const detailLines = showPreset ? 1 : 2;
                  const detail = rowDetail(command, parsed, query, detailLines);
                  const title = (
                    <Text
                      style={[
                        styles.title,
                        { lineHeight: metrics.title },
                        command.pinned ? { flexShrink: 1, minWidth: 0 } : null,
                      ]}
                      numberOfLines={1}
                    >
                      /{name}
                    </Text>
                  );
                  return (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        height: rowHeight,
                        borderRadius: 6,
                        backgroundColor:
                          index === highlighted ? theme.colors.surface2 : "transparent",
                        // Inside the fixed height, so getItemLayout and scrolling are unchanged.
                        ...(startsUnpinned(parsed, index)
                          ? {
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.colors.border,
                              borderTopLeftRadius: 0,
                              borderTopRightRadius: 0,
                            }
                          : {}),
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={
                          rowLabel(name, description, parsed) +
                          templateMatchLabel(parsed, command) +
                          pinnedLabel(command) +
                          presetLabel(command, appliesPresets)
                        }
                        accessibilityState={{ disabled: busy }}
                        disabled={busy}
                        onPress={() => pick(name)}
                        style={{
                          opacity: busy ? 0.5 : 1,
                          flex: 1,
                          minWidth: 0,
                          height: "100%",
                          justifyContent: "center",
                          paddingHorizontal: ROW_INSET,
                        }}
                      >
                        {command.pinned ? (
                          // oxlint-disable-next-line react/jsx-max-depth -- row markup carries the a11y the element-tree tests cover
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 5,
                              minWidth: 0,
                            }}
                          >
                            {title}
                            {/* oxlint-disable-next-line react/jsx-max-depth -- see above */}
                            <View aria-hidden style={{ flexShrink: 0 }}>
                              {/* oxlint-disable-next-line react/jsx-max-depth -- see above */}
                              <Icon
                                name="Pin"
                                size={iconSize}
                                color={theme.colors.foregroundMuted}
                              />
                            </View>
                          </View>
                        ) : (
                          title
                        )}
                        {detail ? (
                          // oxlint-disable-next-line react/jsx-max-depth -- see above
                          <Text
                            style={[styles.muted, { lineHeight: metrics.detail }]}
                            numberOfLines={detailLines}
                          >
                            {detail}
                          </Text>
                        ) : null}
                        {showPreset ? (
                          // oxlint-disable-next-line react/jsx-max-depth -- see above
                          <PresetRow
                            command={command}
                            lineHeight={metrics.detail}
                            iconSize={iconSize}
                            styles={styles}
                            theme={theme}
                          />
                        ) : null}
                      </Pressable>
                      {parsed.mode === "search" ? (
                        <IconButton
                          theme={theme}
                          name="ArrowRight"
                          label={`Add arguments to /${name}`}
                          // On web, Tab does this from the search field; keep the button out of the Tab order.
                          focusable={!web}
                          disabled={busy}
                          onPress={() => {
                            updateQuery(`/${name} `);
                            input.current?.focus();
                          }}
                        />
                      ) : null}
                    </View>
                  );
                }}
              />
              {showFooter ? (
                <View
                  style={{ gap: 4 }}
                  onLayout={(event) => setFooterHeight(event.nativeEvent.layout.height)}
                >
                  <View style={[styles.divider, { marginHorizontal: ROW_INSET }]} />
                  <HoverPressable
                    theme={theme}
                    accessibilityLabel={MANAGE_COMMANDS_LABEL}
                    disabled={busy}
                    onPress={onManageCommands}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      // Pointer targets can be compact; keep native touch targets at 44pt.
                      minHeight: web ? 36 : 44,
                      paddingHorizontal: ROW_INSET,
                      borderRadius: 6,
                    }}
                  >
                    {(active) => (
                      <>
                        {/* oxlint-disable-next-line react/jsx-max-depth -- footer markup, as for rows above */}
                        <Icon
                          name="Settings"
                          size={16}
                          color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
                        />
                        {/* oxlint-disable-next-line react/jsx-max-depth -- see above */}
                        <Text
                          style={[
                            styles.muted,
                            active ? { color: theme.colors.foreground } : undefined,
                          ]}
                        >
                          {MANAGE_COMMANDS_LABEL}
                        </Text>
                      </>
                    )}
                  </HoverPressable>
                </View>
              ) : null}
            </View>
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}

/** The search text, its parse against the `parsedAgainst` catalog, and the keyboard highlight. */
type SearchState = {
  query: string;
  parsed: PickerQuery;
  parsedAgainst: readonly Command[];
  highlight: Highlight;
};

/** A new query (or opening the picker) highlights its first result. */
function searchFor(commands: readonly Command[], query: string): SearchState {
  const parsed = parsePickerQuery(commands, query);
  return {
    query,
    parsed,
    parsedAgainst: commands,
    highlight: firstHighlight(parsedMatches(parsed)),
  };
}

/** The hint as the helper line shows it: capped so it can't crowd out the list, then ended with a period. */
function helperHint(hint: string): string {
  const shown = previewLabel(hint);
  return ".…!?".includes(shown.slice(-1)) ? shown : `${shown}.`;
}

/** The helper line below the search field: how arguments work in the current state. */
function helperText(parsed: PickerQuery, hint: string, hasMessage: boolean, web: boolean): string {
  if (parsed.mode === "args") {
    // Missing arguments expand to empty text, so commands run without them unless the template is
    // only placeholders. A hint lists the arguments without promising either way.
    const text = hint ? `Arguments: ${helperHint(hint)}` : "Arguments are optional.";
    return hasMessage ? `${text} Your message will be replaced.` : text;
  }
  if (hasMessage) return "Picking a command uses your message as its arguments.";
  return web ? "Press Tab to add arguments." : "Tap the arrow next to a command to add arguments.";
}

/**
 * Dedicated preset line at the bottom of a draft picker row. Only the model (or provider) shrinks
 * on narrow widths so mode and thinking tokens stay visible.
 */
function PresetRow({
  command,
  lineHeight,
  iconSize,
  styles,
  theme,
}: {
  command: Command;
  lineHeight: number;
  iconSize: number;
  styles: ReturnType<typeof useStyles>;
  theme: Theme;
}) {
  const preset = validPreset(command);
  if (!preset) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
        <View aria-hidden style={{ flexShrink: 0 }}>
          <Icon name="TriangleAlert" size={iconSize} color={theme.colors.statusDanger} />
        </View>
        <Text numberOfLines={1} style={[styles.danger, { lineHeight, flexShrink: 1, minWidth: 0 }]}>
          Preset has errors
        </Text>
      </View>
    );
  }
  const separatorStyle = [styles.muted, { lineHeight, flexShrink: 0 }];
  // Tokens don't shrink, so cap them to keep the provider/model visible: tighter when both share
  // the row, so neither pushes the other off a narrow screen.
  const maxWidth = preset.mode && preset.thinking ? ("35%" as const) : ("60%" as const);
  const tokenStyle = [styles.muted, { lineHeight, flexShrink: 0, maxWidth }];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
      <View aria-hidden style={{ flexShrink: 0 }}>
        <ProviderIcon
          provider={preset.provider}
          size={iconSize}
          color={theme.colors.foregroundMuted}
        />
      </View>
      {/* Native keeps both ends of a long ID; react-native-web ignores `ellipsizeMode` and cuts the end. */}
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        style={[styles.muted, { lineHeight, flexShrink: 1, minWidth: 0 }]}
      >
        {presetSummary({ provider: preset.provider, model: preset.model })}
      </Text>
      {(["mode", "thinking"] as const).map((field) =>
        preset[field] ? (
          <Fragment key={field}>
            <Text style={separatorStyle}>·</Text>
            <Text numberOfLines={1} style={tokenStyle}>
              {preset[field]}
            </Text>
          </Fragment>
        ) : null,
      )}
    </View>
  );
}

/**
 * The row's second line: the arguments while typing them, an excerpt around the match when only
 * the template matches the search, otherwise the description (if any).
 */
function rowDetail(command: Command, parsed: PickerQuery, query: string, lines: 1 | 2): string {
  if (parsed.mode === "args")
    return parsed.args ? `Arguments: ${collapseWhitespace(parsed.args)}` : "No arguments";
  if (parsed.templateOnly.has(command)) return templateExcerpt(command, query, lines);
  return collapseWhitespace(command.description);
}

/**
 * The row's accessible name: like the status message, it skips a description that repeats the
 * name. In arguments mode it names the arguments instead. Labels start with `/name` and then a
 * comma, if anything, which E2E locators rely on.
 */
function rowLabel(name: string, description: string, parsed: PickerQuery): string {
  if (parsed.mode === "args") {
    const args = collapseWhitespace(parsed.args);
    return args ? `/${name}, arguments: ${previewLabel(args)}` : `/${name}, no arguments`;
  }
  const shown = displayDescription(name, description);
  return shown === name ? `/${name}` : `/${name}, ${shown}`;
}
