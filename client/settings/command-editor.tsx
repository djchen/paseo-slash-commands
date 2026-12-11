import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  displayDescription,
  saveCommand,
  type Command,
  type Problem,
  type Snapshot,
} from "../../shared/commands";
import { SHELL_BLOCK_WARNING, usesShellBlocks } from "../../shared/template";
import { errorText, inlineReason, nameError, normalizeNameInput } from "./names";
import { Button, Notes, Row, interfaceScale, useStyles, type Theme } from "./ui";

export interface Draft {
  name: string;
  description: string;
  template: string;
}

export interface EditorTarget {
  draft: Draft;
  /** Set when editing an existing command; absent for New and Duplicate. */
  original?: Command;
  /** The duplicated command's name, for Duplicate. */
  source?: string;
}

const HINTS = [
  "$ARGUMENTS is replaced with what you type after the command.",
  "$1, $2, … are replaced with single words or quoted phrases; the highest one takes the rest.",
  "Without $ARGUMENTS or $1, $2, …, what you type is appended after a blank line.",
  "Shell blocks (!`cmd`) aren't run; a command that has one won't run.",
  "@file is sent as plain text.",
];

/** At Paseo's default Interface size; scaled with it to keep about the same number of lines. */
const TEMPLATE_HEIGHT = 280;

// Paseo's SettingsRow sizes the control slot to its child, so give both fields a fixed width that
// fits a typical description; maxWidth keeps compact rows (control wrapped under the label) in the card.
const FIELD = { width: 400, maxWidth: "100%" } as const;

function draftOf(command: Command): Draft {
  return { name: command.name, description: command.description, template: command.template };
}

// oxlint-disable-next-line complexity -- a form: each field and on-disk state adds a branch to one render
export function CommandEditor({
  theme,
  snapshot,
  canWrite,
  target,
  onClose,
}: {
  theme: Theme;
  /** For collision and on-disk checks; null while the list isn't ready. */
  snapshot: Snapshot | null;
  /**
   * The host is online and, when editing an existing file, the list is ready. Editing the draft
   * stays available either way.
   */
  canWrite: boolean;
  target: EditorTarget;
  onClose(): void;
}) {
  const styles = useStyles(theme);
  const toast = useToast();
  const save = useRpc(saveCommand);
  const [original, setOriginal] = useState(target.original);
  const [draft, setDraft] = useState(target.draft);
  // A blank New form hides "required" errors until the user edits that field.
  const [edited, setEdited] = useState<Partial<Record<keyof Draft, true>>>({});
  const [saving, setSaving] = useState(false);
  // Events can still reach the previous render's handlers before the controls update.
  const savePending = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const onDisk = original
    ? snapshot?.commands.find((command) => command.fileName === original.fileName)
    : undefined;
  const problemOnDisk =
    original && !onDisk
      ? snapshot?.problems.find((problem) => problem.fileName === original.fileName)
      : undefined;
  const changedOnDisk =
    snapshot !== null && !!original && (!onDisk || onDisk.revision !== original.revision);

  const descriptionEditable = original?.descriptionEditable !== false;
  const nameProblem = nameError(draft.name, snapshot, original?.name);
  const templateProblem = draft.template.trim() ? null : "Template required";
  const changed =
    !original ||
    draft.name !== original.name ||
    draft.description !== original.description ||
    draft.template !== original.template;
  const canSave = canWrite && changed && !nameProblem && !templateProblem && !saving;

  const update = useCallback((patch: Partial<Draft>) => {
    if (savePending.current) return;
    setDraft((current) => ({ ...current, ...patch }));
    setEdited((current) => ({
      ...current,
      ...Object.fromEntries(Object.keys(patch).map((key) => [key, true])),
    }));
    setError(null);
  }, []);

  const reload = useCallback(() => {
    if (savePending.current || !onDisk) return;
    setOriginal(onDisk);
    setDraft(draftOf(onDisk));
    setEdited({});
    setError(null);
  }, [onDisk]);

  const submit = useCallback(async () => {
    if (!canSave || savePending.current) return;
    savePending.current = true;
    setSaving(true);
    setError(null);
    try {
      await save({
        name: draft.name,
        description: draft.description,
        template: draft.template,
        ...(original ? { previousName: original.name, revision: original.revision } : {}),
      });
    } catch (cause) {
      setError(errorText(cause));
      savePending.current = false;
      setSaving(false);
      return;
    }
    onClose();
    toast.show(`Saved /${draft.name}`, { variant: "success" });
  }, [canSave, draft, original, save, toast, onClose]);

  let title = "New command";
  if (original) title = `Edit /${original.name}`;
  else if (target.source) title = `Duplicate /${target.source}`;
  const templateWarnings = usesShellBlocks(draft.template) ? [SHELL_BLOCK_WARNING] : [];

  return (
    <SettingsSection title={title}>
      <SettingsCard>
        <SettingsRow label="Name" error={draft.name || edited.name ? nameProblem : null}>
          <TextInput
            accessibilityLabel="Command name"
            editable={!saving}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="review"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[styles.input, styles.mono, FIELD]}
            value={draft.name}
            onChangeText={(text) => update({ name: normalizeNameInput(text) })}
          />
        </SettingsRow>
        <SettingsRow
          label="Description"
          hint={
            descriptionEditable
              ? "Shown in autocomplete and the picker. Leave empty to use the name."
              : "This description is multiline or uses advanced YAML. Edit it in the Markdown file."
          }
        >
          {descriptionEditable ? (
            <TextInput
              accessibilityLabel="Command description"
              editable={!saving}
              placeholder={draft.name || "Description"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, FIELD]}
              value={draft.description}
              onChangeText={(description) => update({ description })}
            />
          ) : (
            // The list shows one line; wrapping text (unlike a read-only input) shows it all on every platform.
            // No accessibilityLabel: on native it would replace the text, so screen readers read the value.
            // Empty falls back to the saved name, styled like the list row and the editable input's placeholder.
            <Text
              selectable
              style={[styles.input, FIELD, draft.description.trim() ? null : styles.placeholder]}
            >
              {displayDescription(original?.name || draft.name, draft.description)}
            </Text>
          )}
        </SettingsRow>
      </SettingsCard>
      <View style={styles.stack}>
        <Text style={styles.title}>Template</Text>
        <TextInput
          accessibilityLabel="Command template"
          editable={!saving}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          textAlignVertical="top"
          placeholder="Review $ARGUMENTS for bugs."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.input,
            styles.mono,
            { height: Math.round(TEMPLATE_HEIGHT * interfaceScale(theme)) },
          ]}
          value={draft.template}
          onChangeText={(template) => update({ template })}
        />
        <Notes
          theme={theme}
          errors={(draft.template || edited.template) && templateProblem ? [templateProblem] : []}
          warnings={templateWarnings}
        />
        {HINTS.map((hint) => (
          <Text key={hint} style={styles.muted}>
            {hint}
          </Text>
        ))}
      </View>
      {changedOnDisk ? (
        <View style={styles.stack}>
          <Text style={styles.warning}>{diskWarning(onDisk, problemOnDisk)}</Text>
          {onDisk ? (
            <Row>
              <Button
                theme={theme}
                label="Discard changes and reload"
                disabled={saving}
                onPress={reload}
              />
            </Row>
          ) : null}
        </View>
      ) : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      <Row>
        <Button
          theme={theme}
          primary
          label={saving ? "Saving…" : "Save"}
          disabled={!canSave}
          onPress={submit}
        />
        <Button
          theme={theme}
          label="Cancel"
          disabled={saving}
          onPress={() => {
            if (!savePending.current) onClose();
          }}
        />
        {!changed && original ? <Text style={styles.muted}>No changes</Text> : null}
      </Row>
    </SettingsSection>
  );
}

function diskWarning(onDisk: Command | undefined, problem: Problem | undefined): string {
  if (onDisk) {
    return "This command's file changed since you opened it, so saving will fail. Copy any changes you want to keep, then reload.";
  }
  if (problem) {
    return `This command's file can't be loaded (${inlineReason(problem.error)}), so saving will fail.`;
  }
  return "This command's file was deleted, so saving will fail. Copy your template, then create a new command.";
}
