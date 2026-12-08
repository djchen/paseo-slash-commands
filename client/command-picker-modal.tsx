import { FlatList, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo, Platform, Pressable, Text, useWindowDimensions,
  type FlatList as NativeFlatList, type TextInput as NativeTextInput,
} from "react-native";
import { displayDescription, type Command } from "../shared/commands";
import {
  filterCommands, firstHighlight, highlightIndex, pickerAnnouncement, reconcileHighlight, stepHighlight,
  type Highlight,
} from "./picker";
import { useStyles, type Theme } from "./settings/ui";

// Clipped rather than hidden so web screen readers and Android TalkBack still read the live region.
const visuallyHidden = { position: "absolute", width: 1, height: 1, margin: -1, overflow: "hidden" } as const;

export function CommandPickerModal({
  open,
  onOpenChange,
  commands,
  onPick,
  theme,
}: {
  open: boolean;
  /** `restoreFocus` is false when Paseo closed the picker because its panel was hidden. */
  onOpenChange(open: boolean, options: { restoreFocus: boolean }): void;
  commands: readonly Command[];
  onPick(name: string): void;
  theme: Theme;
}) {
  const [search, setSearch] = useState<{ query: string; highlight: Highlight }>(() => ({
    query: "",
    highlight: firstHighlight(filterCommands(commands, "")),
  }));
  const { query } = search;
  const matches = useMemo(() => filterCommands(commands, query), [commands, query]);
  // Catalog updates keep the highlighted command by name; if it's gone, Enter needs fresh navigation.
  const highlight = reconcileHighlight(matches, search.highlight);
  if (highlight !== search.highlight) setSearch({ query, highlight });
  const highlighted = highlightIndex(matches, highlight);
  const announcement = pickerAnnouncement(matches, highlight, Platform.OS === "web");

  const input = useRef<NativeTextInput>(null);
  const list = useRef<NativeFlatList<Command>>(null);
  const { fontScale } = useWindowDimensions();
  const rowHeight = Math.ceil(56 * Math.max(1, fontScale));
  const styles = useStyles(theme);
  useEffect(() => {
    if (!open || Platform.OS !== "web") return;
    // The Command Center can restore focus to its opener in the same commit as autoFocus.
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);
  // Live regions announce changes, not content they mount with, so on web and Android the status
  // mounts empty and gets its first message once assistive tech has registered it (as React Aria's
  // announcer does). Focus stays in the search field throughout.
  const [liveReady, setLiveReady] = useState(Platform.OS === "ios");
  useEffect(() => {
    if (!open || Platform.OS === "ios") return;
    const timer = setTimeout(() => setLiveReady(true), 100);
    return () => clearTimeout(timer);
  }, [open]);
  useEffect(() => {
    // iOS ignores live regions; focus stays in the search field, so announce changes directly.
    if (open && Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(announcement);
  }, [open, announcement]);
  useLayoutEffect(() => {
    if (highlighted >= 0) {
      list.current?.scrollToIndex({ index: highlighted, viewPosition: 0.5, animated: false });
    }
  }, [highlighted, matches]);

  return (
    <Modal
      title="Slash commands"
      open={open}
      onOpenChange={(next) =>
        // On web, Paseo also closes the modal when its panel is hidden (switching tabs, navigating),
        // after removing the content. Escape, the backdrop, and the close button leave the search
        // field mounted. Native sheets unmount it on every dismissal, so they always restore.
        onOpenChange(next, { restoreFocus: Platform.OS !== "web" || input.current !== null })
      }
    >
      <Modal.Content scrollable={false}>
        <TextInput
          ref={input}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Search slash commands"
          placeholder="Search slash commands"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={styles.input}
          value={query}
          onChangeText={(query) => setSearch({ query, highlight: firstHighlight(filterCommands(commands, query)) })}
          blurOnSubmit={false}
          submitBehavior="submit"
          onKeyPress={(event) => {
            const { key, isComposing } = event.nativeEvent as typeof event.nativeEvent & { isComposing?: boolean };
            if (isComposing || (key !== "ArrowDown" && key !== "ArrowUp")) return;
            event.preventDefault();
            setSearch((current) => ({
              ...current,
              highlight: stepHighlight(matches, reconcileHighlight(matches, current.highlight), key === "ArrowDown" ? 1 : -1),
            }));
          }}
          onSubmitEditing={(event) => {
            const { isComposing } = event.nativeEvent as typeof event.nativeEvent & { isComposing?: boolean };
            const command = matches[highlighted];
            if (!isComposing && command) onPick(command.name);
          }}
        />
        <Text role="status" aria-live="polite" style={visuallyHidden}>
          {liveReady ? announcement : ""}
        </Text>
        <FlatList
          ref={list}
          data={matches}
          extraData={highlighted}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          keyExtractor={({ name }) => name}
          getItemLayout={(_, index) => ({ length: rowHeight, offset: rowHeight * index, index })}
          ListEmptyComponent={<Text style={styles.muted}>No matching commands</Text>}
          renderItem={({ item: { name, description }, index }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={rowLabel(name, description)}
              onPress={() => onPick(name)}
              style={{
                height: rowHeight,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: index === highlighted ? theme.colors.surface2 : "transparent",
              }}
            >
              <Text style={styles.title} numberOfLines={1}>
                /{name}
              </Text>
              <Text style={styles.muted} numberOfLines={1}>
                {displayDescription(name, description)}
              </Text>
            </Pressable>
          )}
        />
      </Modal.Content>
    </Modal>
  );
}

/** The row's accessible name: like the status message, it skips a description that repeats the name. */
function rowLabel(name: string, description: string): string {
  const shown = displayDescription(name, description);
  return shown === name ? `/${name}` : `/${name}, ${shown}`;
}
