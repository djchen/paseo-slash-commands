import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useCallback, type Ref } from "react";
import { Text, View } from "react-native";
import {
  displayDescription,
  presetSummary,
  previewLabel,
  type Command,
  type Problem,
} from "../../shared/commands";
import { isReserved } from "../../shared/reserved";
import { Button, HoverPressable, IconButton, Notes, Row, useStyles, type Theme } from "./ui";

const PIN_LOCKED_HINT =
  "This file's header prevents pinning here. Edit paseo-pinned in the Markdown file.";

/**
 * A command in the Settings list. `disabled` (changes can't be saved) turns off Edit, Rename, Pin,
 * Duplicate and Delete; More actions stays enabled so Copy template works from the last list.
 */
export const CommandRow = memo(function CommandRow({
  theme,
  command,
  disabled,
  conflicts,
  menuOpen,
  buttons,
  pinPending,
  onEdit,
  onRename,
  onTogglePin,
  onToggleMenu,
  onCopyTemplate,
  onDuplicate,
  onDelete,
}: {
  theme: Theme;
  command: Command;
  disabled: boolean;
  conflicts: readonly string[];
  /** Whether this row's action bar (Copy template, Duplicate, Delete) is shown. */
  menuOpen: boolean;
  /**
   * Mounted More actions buttons by file name, where focus returns after the Delete dialog is
   * cancelled. The row keeps its own entry.
   */
  buttons: Map<string, View>;
  /** A pin change is being saved. */
  pinPending: boolean;
  onEdit(command: Command): void;
  /** Opens the editor with the name focused. */
  onRename(command: Command): void;
  onTogglePin(command: Command): void;
  onToggleMenu(fileName: string): void;
  onCopyTemplate(command: Command): void;
  onDuplicate(command: Command): void;
  onDelete(command: Command): void;
}) {
  const styles = useStyles(theme);
  const { name, fileName } = command;
  // Handles detach as a null node: `HoverPressable`'s merged ref drops a returned cleanup.
  const moreRef = useCallback(
    (node: View | null) => {
      if (node === null) buttons.delete(fileName);
      else buttons.set(fileName, node);
    },
    [buttons, fileName],
  );
  const description = displayDescription(name, command.description);
  const hasDescription = command.description.trim().length > 0;
  const reserved = isReserved(name);
  const errors = reserved
    ? [`/${name} is reserved by Paseo, so this command won't run. Rename it.`]
    : [];
  for (const error of command.preset?.errors ?? []) errors.push(`Preset: ${error.message}`);
  // Outside the Edit button, whose label screen readers read in place of its content.
  const summary = command.preset ? presetSummary(command.preset.values) : "";
  // A reserved name or a provider command with the same name is fixed by renaming.
  const renames = reserved || conflicts.length > 0;
  const hasNotes =
    errors.length > 0 || command.warnings.length > 0 || conflicts.length > 0 || summary !== "";
  const editLabel = `Edit /${name}`;
  const pinned = command.pinned === true;
  const pinLocked = command.pinnedEditable === false;
  // Screen readers replace the button's content with its label, and users can turn hints off, so
  // include the description in the label, capped like the one-line visible preview (the editor
  // shows it in full).
  return (
    <View style={styles.compactItem}>
      <View testID="slash-command-row" style={styles.compactRow}>
        <HoverPressable
          theme={theme}
          title={editLabel}
          accessibilityLabel={
            hasDescription ? `${editLabel}, ${previewLabel(description)}` : editLabel
          }
          disabled={disabled}
          onPress={() => onEdit(command)}
          style={styles.compactEdit}
        >
          {(active) => (
            <Fragment>
              <View style={styles.compactText}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.title, styles.mono]}>
                  /{name}
                </Text>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={hasDescription ? styles.muted : [styles.muted, styles.placeholder]}
                >
                  {description}
                </Text>
              </View>
              <Icon
                name="Pencil"
                size={16}
                color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
              />
            </Fragment>
          )}
        </HoverPressable>
        {/* The label and icon say whether it's pinned; a pressed state would read as "Unpin, pressed". */}
        <IconButton
          theme={theme}
          name={pinned ? "PinOff" : "Pin"}
          label={`${pinned ? "Unpin" : "Pin"} /${name}`}
          disabled={disabled || pinLocked || pinPending}
          {...(pinLocked ? { hint: PIN_LOCKED_HINT } : {})}
          onPress={() => onTogglePin(command)}
        />
        <IconButton
          theme={theme}
          name="Ellipsis"
          label={`More actions for /${name}`}
          expanded={menuOpen}
          onPress={() => onToggleMenu(fileName)}
          ref={moreRef}
        />
      </View>
      {menuOpen ? (
        <View style={styles.compactNotes}>
          <Row>
            <Button
              theme={theme}
              label="Copy template"
              accessibilityLabel={`Copy template of /${name}`}
              onPress={() => onCopyTemplate(command)}
            />
            <Button
              theme={theme}
              label="Duplicate"
              accessibilityLabel={`Duplicate /${name}`}
              disabled={disabled}
              onPress={() => onDuplicate(command)}
            />
            <Button
              theme={theme}
              dangerText
              label="Delete"
              accessibilityLabel={`Delete /${name}`}
              disabled={disabled}
              onPress={() => onDelete(command)}
            />
          </Row>
        </View>
      ) : null}
      {hasNotes ? (
        <View style={[styles.compactNotes, styles.stack]}>
          {summary ? <Text style={[styles.muted, styles.mono]}>Preset: {summary}</Text> : null}
          <Notes theme={theme} errors={errors} warnings={command.warnings} />
          {/* Separate from the file's warnings, so Rename sits under what it fixes. */}
          <Notes theme={theme} warnings={conflicts} />
          {renames ? (
            <Row>
              <Button
                theme={theme}
                label="Rename…"
                accessibilityLabel={`Rename /${name}`}
                disabled={disabled}
                onPress={() => onRename(command)}
              />
            </Row>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

export function ProblemRow({
  theme,
  problem,
  disabled,
  deleteRef,
  onDelete,
}: {
  theme: Theme;
  problem: Problem;
  disabled: boolean;
  /** Where cancelling this problem's Delete dialog returns focus. */
  deleteRef?: Ref<View>;
  onDelete(): void;
}) {
  const styles = useStyles(theme);
  return (
    <View style={styles.compactItem}>
      <View style={styles.compactRow}>
        <Text style={[styles.title, styles.mono, styles.problemName]}>{problem.fileName}</Text>
        {problem.deletable === true ? (
          <IconButton
            theme={theme}
            name="Trash2"
            label={`Delete ${problem.fileName}`}
            danger
            disabled={disabled}
            onPress={onDelete}
            ref={deleteRef}
          />
        ) : null}
      </View>
      <View style={styles.compactNotes}>
        <Notes theme={theme} errors={[problem.error]} />
      </View>
    </View>
  );
}
