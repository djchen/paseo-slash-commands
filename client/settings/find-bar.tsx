import { TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import {
  Platform,
  Text,
  View,
  type GestureResponderEvent,
  type NativeSyntheticEvent,
  type TextInput as NativeTextInput,
  type TextInputSelectionChangeEventData,
} from "react-native";
import { previewLabel } from "../../shared/commands";
import { useLiveRegion } from "../live-region";
import { adjustOffset, findMatches, matchContext, matchIndexAt, type Match } from "./template-find";
import { HoverPressable, IconButton, StatusRegion, useStyles, type Theme } from "./ui";

/**
 * The selection methods a TextInput's ref has: React Native's `setSelection`, or on web the
 * textarea's own `setSelectionRange` (react-native-web refs are the DOM node).
 */
type Selectable = {
  focus(): void;
  blur?(): void;
  setSelection?(start: number, end: number): void;
  setSelectionRange?(start: number, end: number): void;
};

/**
 * Focuses the input and selects `[start, end)`. With `reveal`, scrolls a web textarea to `start`:
 * Chromium scrolls on `focus()` only for a collapsed caret and ignores `focus()` when the textarea
 * already has focus; `blur()` is a no-op when another control holds focus.
 */
function focusRange(input: NativeTextInput | null, start: number, end: number, reveal = false) {
  const target = input as unknown as Selectable | null;
  if (!target) return;
  if (target.setSelection) {
    target.focus();
    target.setSelection(start, end);
  } else if (reveal && target.setSelectionRange) {
    target.blur?.();
    target.setSelectionRange(start, start);
    target.focus();
    target.setSelectionRange(start, end);
  } else {
    target.focus();
    target.setSelectionRange?.(start, end);
  }
}

/**
 * Whether a web press came from a mouse, pen or touch: their clicks count presses in `detail`, while
 * keyboard and assistive-technology activations report 0. Native presses count as not pointer.
 */
function isPointerPress(event?: GestureResponderEvent): boolean {
  const detail = (event?.nativeEvent as { detail?: unknown } | undefined)?.detail;
  return Platform.OS === "web" && typeof detail === "number" && detail > 0;
}

/** The quote's accessible name: the label replaces its text, so include the (capped) excerpt. */
function quoteLabel(context: ReturnType<typeof matchContext>): string {
  const excerpt = previewLabel(`${context.before}${context.match}${context.after}`.trim());
  const label = `Go to match on line ${context.line}`;
  return excerpt ? `${label}: ${excerpt}` : label;
}

/** The open find bar: its query and where the current match starts. */
interface FindState {
  query: string;
  /** The current match is the first one starting here or later, wrapping around. */
  at: number;
  /** The template `at` is an offset into; edits since then shift `at` with the text. */
  template: string;
  matches: Match[];
  /**
   * Set by template edits so typing in the template while the bar is open doesn't announce match
   * counts or line numbers; cleared by opening, searching, and stepping.
   */
  silent: boolean;
  /** True only when reopening with a remembered query; cleared on blur so later edits don't overwrite it. */
  selectOnFocus: boolean;
}

/** Web selection offsets refer to the textarea's LF-only value, even for an unedited file. */
function inputText(template: string): string {
  return Platform.OS === "web" ? template.replace(/\r\n?/g, "\n") : template;
}

/** Anchor to the previous match so inserting an earlier occurrence keeps the same match in view. */
function retarget(state: FindState, template: string, selection?: Match): FindState {
  const current = state.matches[matchIndexAt(state.matches, state.at)];
  return {
    ...state,
    at: adjustOffset(state.template, template, current?.start ?? state.at, selection),
    template,
    matches: findMatches(template, state.query),
    silent: true,
  };
}

/** The count text and screen-reader announcement for the current match state. */
function findStatus(
  query: string,
  index: number,
  total: number,
  context: ReturnType<typeof matchContext> | null,
): { count: string; announcement: string | null } {
  if (query && context) {
    const count = `${index + 1} of ${total}`;
    return { count, announcement: `Match ${count}, line ${context.line}` };
  }
  if (query) return { count: "No matches", announcement: "No matches" };
  return { count: "", announcement: null };
}

/**
 * The template's find bar, opened by Find in template. Matches can't be shown in the template while
 * the find field has focus (browsers draw no selection in an unfocused textarea), so the bar quotes
 * the current match; going to it selects it in the template, as clicking or tapping Previous/Next
 * does. Keyboard presses leave focus on the button, where a second Enter can't replace the match.
 */
export function useTemplateFind(draft: string, compact = false) {
  const templateInput = useRef<NativeTextInput>(null);
  const findInput = useRef<NativeTextInput>(null);
  const selection = useRef<Match | undefined>(undefined);
  // Reopening offers the last query, selected, as browsers do.
  const lastQuery = useRef("");
  const [previous, setFind] = useState<FindState | null>(null);
  const template = useMemo(() => inputText(draft), [draft]);
  // A reload replaces the draft without an input event or a usable selection.
  const find = previous && previous.template !== template ? retarget(previous, template) : previous;
  if (find !== previous) setFind(find);
  const open = find !== null;
  const query = find?.query ?? "";
  const matches = find?.matches ?? [];
  const index = find ? matchIndexAt(matches, find.at) : -1;
  const current = matches[index];
  const context = useMemo(
    () => (current ? matchContext(template, current, compact) : null),
    [template, current, compact],
  );
  const { count, announcement } = findStatus(query, index, matches.length, context);
  const spoken = find?.silent ? "" : announcement;
  const liveReady = useLiveRegion(spoken, !open);
  const resetSelection = useCallback(() => {
    selection.current = undefined;
  }, []);
  const onTemplateChange = useCallback((text: string) => {
    const before = selection.current;
    setFind((state) => state && retarget(state, inputText(text), before));
  }, []);

  const openFind = () => {
    if (find) {
      if (find.silent) setFind((state) => (state ? { ...state, silent: false } : state));
      focusRange(findInput.current, 0, find.query.length);
    } else {
      setFind({
        query: lastQuery.current,
        at: selection.current?.start ?? 0,
        template,
        matches: findMatches(template, lastQuery.current),
        silent: false,
        selectOnFocus: lastQuery.current.length > 0,
      });
    }
  };

  /** Puts the cursor in the template on `match`, selected, with the bar left open. */
  const reveal = (match: Match) => {
    selection.current = match;
    focusRange(templateInput.current, match.start, match.end, true);
  };

  /**
   * Keyboard steps read the latest state, so repeated presses before a render each move one match.
   * Pointer steps also select the match in the template, so they step from this render, which React
   * commits between discrete clicks.
   */
  const step = (delta: 1 | -1, event?: GestureResponderEvent) => {
    if (isPointerPress(event)) {
      if (!find || matches.length <= 1) return;
      const next = matches[(index + delta + matches.length) % matches.length]!;
      setFind((state) => state && { ...state, at: next.start, silent: false });
      reveal(next);
      return;
    }
    setFind((state) => {
      if (!state || state.matches.length <= 1) return state;
      const all = state.matches;
      const from = matchIndexAt(all, state.at);
      const next = all[(from + delta + all.length) % all.length]!.start;
      return { ...state, at: next, silent: false };
    });
  };

  const goToMatch = () => {
    if (current) reveal(current);
  };

  /** Closes the bar and returns focus to the template without moving its selection. */
  const close = () => {
    if (find) setFind(null);
    templateInput.current?.focus();
  };

  return {
    open,
    openFind,
    templateRef: templateInput,
    onTemplateChange,
    onTemplateSelectionChange(event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) {
      selection.current = event.nativeEvent.selection;
    },
    resetSelection,
    bar: find
      ? {
          query,
          count,
          context,
          liveText: liveReady ? (spoken ?? "") : "",
          findInput,
          canStep: matches.length > 1,
          selectOnFocus: find.selectOnFocus,
          clearSelectOnFocus: () =>
            setFind((state) => (state?.selectOnFocus ? { ...state, selectOnFocus: false } : state)),
          setQuery: (text: string) => {
            lastQuery.current = text;
            setFind(
              (state) =>
                state && {
                  ...state,
                  query: text,
                  matches: findMatches(state.template, text),
                  silent: false,
                },
            );
          },
          step,
          goToMatch,
          close,
        }
      : null,
  };
}

export type TemplateFind = ReturnType<typeof useTemplateFind>;

/** The find bar above the template, while open. */
export function FindBar({ theme, find }: { theme: Theme; find: TemplateFind }) {
  const styles = useStyles(theme);
  const { bar } = find;
  if (!bar) return null;
  const { context } = bar;
  return (
    <View style={[styles.panel, { padding: 6, gap: 2 }]}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        <TextInput
          ref={bar.findInput as RefObject<NativeTextInput>}
          autoFocus
          selectTextOnFocus={bar.selectOnFocus}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Find text"
          placeholder="Find"
          placeholderTextColor={theme.colors.foregroundMuted}
          clearButtonMode={Platform.OS === "ios" ? "while-editing" : undefined}
          style={[styles.input, { flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0 }]}
          value={bar.query}
          onChangeText={bar.setQuery}
          onBlur={bar.clearSelectOnFocus}
        />
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 4,
            marginLeft: "auto",
            maxWidth: "100%",
          }}
        >
          <Text style={[styles.muted, { minWidth: 80, textAlign: "center" }]}>{bar.count}</Text>
          <IconButton
            theme={theme}
            name="ChevronUp"
            label="Previous match"
            disabled={!bar.canStep}
            onPress={(event) => bar.step(-1, event)}
          />
          <IconButton
            theme={theme}
            name="ChevronDown"
            label="Next match"
            disabled={!bar.canStep}
            onPress={(event) => bar.step(1, event)}
          />
          <IconButton theme={theme} name="X" label="Close find" onPress={bar.close} />
        </View>
      </View>
      {context ? (
        <HoverPressable
          theme={theme}
          accessibilityLabel={quoteLabel(context)}
          onPress={bar.goToMatch}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6, borderRadius: 6 }}
        >
          {() => (
            <Text numberOfLines={1} style={styles.muted}>
              {`Line ${context.line}: `}
              <Text style={styles.mono}>
                {context.before}
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  {context.match}
                </Text>
                {context.after}
              </Text>
            </Text>
          )}
        </HoverPressable>
      ) : null}
      <StatusRegion text={bar.liveText} />
    </View>
  );
}
