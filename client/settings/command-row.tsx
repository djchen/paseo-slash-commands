import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment } from "react";
import { Text, View } from "react-native";
import {
  displayDescription,
  presetSummary,
  previewLabel,
  type Command,
  type Problem,
} from "../../shared/commands";
import { isReserved } from "../../shared/reserved";
import { HoverPressable, IconButton, Notes, useStyles, type Theme } from "./ui";

export function CommandRow({
  theme,
  command,
  disabled,
  conflicts,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  theme: Theme;
  command: Command;
  disabled: boolean;
  conflicts: string[];
  onEdit(): void;
  onDuplicate(): void;
  onDelete(): void;
}) {
  const styles = useStyles(theme);
  const description = displayDescription(command.name, command.description);
  const hasDescription = command.description.trim().length > 0;
  const errors = isReserved(command.name)
    ? [`/${command.name} is reserved by Paseo, so this command won't run. Rename it.`]
    : [];
  for (const error of command.preset?.errors ?? []) errors.push(`Preset: ${error.message}`);
  const warnings = [...command.warnings, ...conflicts];
  // Outside the Edit button, whose label screen readers read in place of its content.
  const summary = command.preset ? presetSummary(command.preset.values) : "";
  const hasNotes = errors.length > 0 || warnings.length > 0 || summary !== "";
  const editLabel = `Edit /${command.name}`;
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
          onPress={onEdit}
          style={styles.compactEdit}
        >
          {(active) => (
            <Fragment>
              <View style={styles.compactText}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.title, styles.mono]}>
                  /{command.name}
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
        <IconButton
          theme={theme}
          name="Copy"
          label={`Duplicate /${command.name}`}
          disabled={disabled}
          onPress={onDuplicate}
        />
        <IconButton
          theme={theme}
          name="Trash2"
          label={`Delete /${command.name}`}
          danger
          disabled={disabled}
          onPress={onDelete}
        />
      </View>
      {hasNotes ? (
        <View style={styles.compactNotes}>
          {summary ? <Text style={[styles.muted, styles.mono]}>Preset: {summary}</Text> : null}
          <Notes theme={theme} errors={errors} warnings={warnings} />
        </View>
      ) : null}
    </View>
  );
}

export function ProblemRow({
  theme,
  problem,
  disabled,
  onDelete,
}: {
  theme: Theme;
  problem: Problem;
  disabled: boolean;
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
          />
        ) : null}
      </View>
      <View style={styles.compactNotes}>
        <Notes theme={theme} errors={[problem.error]} />
      </View>
    </View>
  );
}
