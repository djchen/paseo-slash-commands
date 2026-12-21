import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { Platform, Text, View, useWindowDimensions } from "react-native";
import {
  displayDescription,
  UNQUOTED_HINT_WARNING,
  samePreset,
  saveCommand,
  type Command,
  type PresetValues,
  type Problem,
  type Snapshot,
} from "../../shared/commands";
import { SHELL_BLOCK_WARNING, deriveArgumentHint, usesShellBlocks } from "../../shared/template";
import { copyTemplate } from "./clipboard";
import { FindBar, useTemplateFind } from "./find-bar";
import { errorText, inlineReason, nameError, normalizeNameInput } from "./names";
import { PresetEditor } from "./preset-editor";
import { presetDraftProblem, type PresetDraft } from "./preset-model";
import { samplePreview } from "./sample-preview";
import { TemplateHints } from "./template-hints";
import { Button, HoverPressable, Notes, Row, interfaceScale, useStyles, type Theme } from "./ui";

export interface Draft {
  name: string;
  description: string;
  /** The file's `argument-hint`; empty uses the hint derived from the template, if any. */
  argumentHint: string;
  template: string;
  /** `null` removes the file's preset; only produced when the file has one. */
  preset: PresetDraft | null;
}

export interface EditorTarget {
  draft: Draft;
  /** Set when editing an existing command; absent for New and Duplicate. */
  original?: Command;
  /** The duplicated command's name, for Duplicate. */
  source?: string;
  /** Shown above the form, e.g. why a duplicate has no preset. */
  notice?: string;
  /** A field to focus on open: `name` for Rename. */
  focus?: "name";
}

/** At Paseo's default Interface size; scaled with it to keep about the same number of lines. */
const TEMPLATE_HEIGHT = 280;
/** Cap on the expanded template height at Paseo's default Interface size. */
const TEMPLATE_EXPANDED_MAX = 600;
// Sample arguments can span lines, as a typed command's can; grow to a few before scrolling.
const SAMPLE_MAX_HEIGHT = 120;

// Paseo's SettingsRow sizes the control slot to its child, so give both fields a fixed width that
// fits a typical description; maxWidth keeps compact rows (control wrapped under the label) in the card.
const FIELD = { width: 400, maxWidth: "100%" } as const;

export function draftOf(command: Command): Draft {
  return {
    name: command.name,
    description: command.description,
    argumentHint: command.argumentHint ?? "",
    template: command.template,
    preset: { ...command.preset?.values },
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.argumentHint === b.argumentHint &&
    a.template === b.template &&
    // A pending removal is dirty even when the file's preset values are all unreadable ({}).
    (a.preset === null) === (b.preset === null) &&
    samePreset(a.preset, b.preset)
  );
}

/** What `commands.save` takes for the draft's preset: `null` removes it. */
function presetInput(draft: PresetDraft | null): PresetValues | null {
  return draft?.provider === undefined ? null : { ...draft, provider: draft.provider };
}

// oxlint-disable-next-line complexity -- a form: each field and on-disk state adds a branch to one render
export function CommandEditor({
  theme,
  hostId,
  hostLabel,
  snapshot,
  canWrite,
  target,
  compact = false,
  onClose,
}: {
  theme: Theme;
  /** The settings host, whose provider catalog backs the preset selects. */
  hostId: string;
  /** The settings host's name, for agent profile messages. */
  hostLabel: string;
  /** For collision and on-disk checks; null while the list isn't ready. */
  snapshot: Snapshot | null;
  /**
   * The host is online and, when editing an existing file, the list is ready. Editing the draft
   * stays available either way.
   */
  canWrite: boolean;
  target: EditorTarget;
  /** Settings' compact layout: preset pills take the full width. */
  compact?: boolean;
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
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // The preset before the last edit that reset something, for Undo. Draft-only: Save and discard
  // close the editor, which drops it; a reload clears it, so Undo never restores pre-reload values.
  const [undo, setUndo] = useState<{
    preset: PresetDraft | null;
    replaced: boolean;
    note: string;
  } | null>(null);
  // The file's preset was removed during this edit, so a preset added back replaces it, even when
  // its values match the ones the file could read (its unreadable keys go).
  const [replaced, setReplaced] = useState(false);
  // Bumped by a reload, closing any open preset picker.
  const [generation, setGeneration] = useState(0);
  // Ephemeral, not part of the draft: trying arguments never makes the form dirty.
  const [sampleOpen, setSampleOpen] = useState(false);
  const [sampleArgs, setSampleArgs] = useState("");
  const templateFind = useTemplateFind(draft.template, compact);
  const { onTemplateChange, resetSelection } = templateFind;
  const [expanded, setExpanded] = useState(false);
  const { height: windowHeight = 0 } = useWindowDimensions();

  const { onDisk, problemOnDisk } = useMemo(() => {
    if (!original || !snapshot) return { onDisk: undefined, problemOnDisk: undefined };
    const found = snapshot.commands.find((command) => command.fileName === original.fileName);
    return {
      onDisk: found,
      problemOnDisk: found
        ? undefined
        : snapshot.problems.find((problem) => problem.fileName === original.fileName),
    };
  }, [snapshot, original]);
  const changedOnDisk =
    snapshot !== null && !!original && (!onDisk || onDisk.revision !== original.revision);

  const descriptionEditable = original?.descriptionEditable !== false;
  const argumentHintEditable = original?.argumentHintEditable !== false;
  // Scans the whole template, so only when it changes, not on every keystroke in other fields.
  const derivedHint = useMemo(() => deriveArgumentHint(draft.template), [draft.template]);
  // Any save quotes an unquoted `[…]` hint, so say so while the hint is as the file has it.
  const requotesHint =
    argumentHintEditable &&
    !!original?.warnings.includes(UNQUOTED_HINT_WARNING) &&
    draft.argumentHint === (original.argumentHint ?? "");
  const nameProblem = nameError(draft.name, snapshot, original?.name);
  const templateProblem = draft.template.trim() ? null : "Template required";
  const presetEditable = original?.presetEditable !== false;
  // Re-adding the readable values of a preset with errors still rewrites it, dropping the bad keys.
  const replacesInvalid = replaced && (original?.preset?.errors.length ?? 0) > 0;
  const presetChanged =
    draft.preset === null ||
    replacesInvalid ||
    !samePreset(draft.preset, original?.preset?.values ?? {});
  // Differs from what the form opened with (or last reloaded), so Cancel would lose something. Unlike
  // `changed`, an untouched New or Duplicate form isn't dirty.
  const dirty = replacesInvalid || !sameDraft(draft, original ? draftOf(original) : target.draft);
  // A pending requote counts as a change so an untouched form can still save the quotes.
  const changed = !original || requotesHint || dirty;
  // Unrelated edits still save: an unchanged preset is left as the file has it.
  const presetProblem = presetChanged ? presetDraftProblem(draft.preset) : null;
  const canSave =
    canWrite && changed && !nameProblem && !templateProblem && !presetProblem && !saving;

  const update = useCallback(
    (patch: Partial<Draft>) => {
      if (savePending.current) return;
      if (patch.template !== undefined) onTemplateChange(patch.template);
      setDraft((current) => ({ ...current, ...patch }));
      setEdited((current) => ({
        ...current,
        ...Object.fromEntries(Object.keys(patch).map((key) => [key, true])),
      }));
      setError(null);
    },
    [onTemplateChange],
  );

  const reload = useCallback(() => {
    if (savePending.current || !onDisk) return;
    setOriginal(onDisk);
    setDraft(draftOf(onDisk));
    setEdited({});
    setError(null);
    setUndo(null);
    setReplaced(false);
    setGeneration((current) => current + 1);
    resetSelection();
  }, [onDisk, resetSelection]);

  // Every preset edit replaces the undo state: a reset note makes it undoable, anything else clears it.
  // Removing the preset, or filling it from an agent profile, replaces the file's preset.
  const changePreset = useCallback(
    (preset: PresetDraft | null, note: string | null, options?: { replace?: boolean }) => {
      if (savePending.current) return;
      setUndo(note ? { preset: draft.preset, replaced, note } : null);
      if (preset === null || options?.replace) setReplaced(true);
      update({ preset });
    },
    [draft.preset, replaced, update],
  );
  const undoPreset = useCallback(() => {
    if (savePending.current || !undo) return;
    setUndo(null);
    setReplaced(undo.replaced);
    update({ preset: undo.preset });
  }, [undo, update]);

  const submit = useCallback(async () => {
    if (!canSave || savePending.current) return;
    savePending.current = true;
    setSaving(true);
    setError(null);
    try {
      await save({
        name: draft.name,
        description: draft.description,
        // Omitted keeps a hint that isn't editable as written; sending it quotes a `[…]` hint.
        ...(argumentHintEditable ? { argumentHint: draft.argumentHint } : {}),
        template: draft.template,
        ...(presetChanged ? { preset: presetInput(draft.preset) } : {}),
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
  }, [canSave, draft, original, argumentHintEditable, presetChanged, save, toast, onClose]);

  const cancel = useCallback(() => {
    if (savePending.current) return;
    if (dirty) setConfirmingDiscard(true);
    else onClose();
  }, [dirty, onClose]);

  const discard = useCallback(() => {
    if (savePending.current) return;
    setConfirmingDiscard(false);
    onClose();
  }, [onClose]);

  const scale = interfaceScale(theme);
  const inlineHeight = Math.round(TEMPLATE_HEIGHT * scale);
  const expandedHeight = Math.max(
    inlineHeight,
    Math.min(Math.round(windowHeight * 0.65), Math.round(TEMPLATE_EXPANDED_MAX * scale)),
  );
  const templateHeight = expanded ? expandedHeight : inlineHeight;
  // Collapse stays while expanded even if a shorter window leaves nothing to collapse: hiding it
  // would drop focus from a pressed button and leave no way out of the expanded state.
  const showExpand = expanded || expandedHeight > inlineHeight;

  let title = "New command";
  if (original) title = `Edit /${original.name}`;
  else if (target.source) title = `Duplicate /${target.source}`;
  const templateWarnings = useMemo(
    () => (usesShellBlocks(draft.template) ? [SHELL_BLOCK_WARNING] : []),
    [draft.template],
  );
  // Copies the draft, so unsaved edits can be kept when saving would fail.
  const copyButton = (label: string) => (
    <Button
      theme={theme}
      label={label}
      accessibilityLabel="Copy template"
      disabled={!draft.template}
      onPress={() => void copyTemplate(toast, draft.template)}
    />
  );

  // Paseo's own "Back to plugins" leaves the plugin; this returns to the list, like Cancel.
  const backLink = (
    <HoverPressable
      theme={theme}
      accessibilityLabel="Back to commands"
      disabled={saving}
      onPress={cancel}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingVertical: 4,
        paddingHorizontal: 6,
        borderRadius: 6,
      }}
    >
      {(active) => {
        const color = active ? theme.colors.foreground : theme.colors.foregroundMuted;
        return (
          <>
            <Icon name="ArrowLeft" size={14} color={color} />
            <Text style={[styles.muted, { color }]}>Back to commands</Text>
          </>
        );
      }}
    </HoverPressable>
  );

  return (
    <SettingsSection title={title} trailing={backLink}>
      {target.notice ? <Text style={styles.muted}>{target.notice}</Text> : null}
      <SettingsCard>
        <SettingsRow label="Name" error={draft.name || edited.name ? nameProblem : null}>
          <TextInput
            accessibilityLabel="Command name"
            autoFocus={target.focus === "name"}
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
              : "This file's header prevents editing the description here. Edit it in the Markdown file."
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
        <SettingsRow
          label="Argument hint"
          hint={argumentHintNote(argumentHintEditable, requotesHint)}
        >
          {argumentHintEditable ? (
            <TextInput
              accessibilityLabel="Argument hint"
              editable={!saving}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={derivedHint || "None"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.input, FIELD]}
              value={draft.argumentHint}
              onChangeText={(argumentHint) => update({ argumentHint })}
            />
          ) : (
            // Read-only like a complex description: selectable, wrapping, with no accessibilityLabel.
            <Text
              selectable
              style={[styles.input, FIELD, draft.argumentHint.trim() ? null : styles.placeholder]}
            >
              {draft.argumentHint.trim() || derivedHint || "None"}
            </Text>
          )}
        </SettingsRow>
      </SettingsCard>
      <View style={styles.stack}>
        {/* The buttons wrap under the title when they don't fit beside it. */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Text style={[styles.title, { flexGrow: 1 }]}>Template</Text>
          {copyButton("Copy")}
          <Button
            theme={theme}
            label="Find"
            accessibilityLabel="Find in template"
            disabled={!draft.template && !templateFind.open}
            onPress={templateFind.openFind}
          />
          {showExpand ? (
            <Button
              theme={theme}
              label={expanded ? "Collapse" : "Expand"}
              accessibilityLabel={expanded ? "Collapse template" : "Expand template"}
              onPress={() => {
                // Collapsing in a shrunk window unmounts this button; keep web keyboard focus in the editor.
                if (Platform.OS === "web" && expanded && expandedHeight <= inlineHeight) {
                  templateFind.templateRef.current?.focus();
                }
                setExpanded((on) => !on);
              }}
            />
          ) : null}
        </View>
        <FindBar theme={theme} find={templateFind} />
        <TextInput
          ref={templateFind.templateRef}
          accessibilityLabel="Command template"
          editable={!saving}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          textAlignVertical="top"
          placeholder="Review $ARGUMENTS for bugs."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[styles.input, styles.mono, { height: templateHeight }]}
          value={draft.template}
          onChangeText={(template) => update({ template })}
          onSelectionChange={templateFind.onTemplateSelectionChange}
        />
        <Notes
          theme={theme}
          errors={(draft.template || edited.template) && templateProblem ? [templateProblem] : []}
          warnings={templateWarnings}
        />
        <TemplateHints theme={theme} />
      </View>
      <View style={styles.stack}>
        <HoverPressable
          theme={theme}
          accessibilityLabel="Test with sample arguments"
          expanded={sampleOpen}
          onPress={() => setSampleOpen((open) => !open)}
          style={{
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            minHeight: 44,
            paddingHorizontal: 6,
            borderRadius: 6,
          }}
        >
          {(active) => {
            const color = active ? theme.colors.foreground : theme.colors.foregroundMuted;
            return (
              <>
                <Icon name={sampleOpen ? "ChevronDown" : "ChevronRight"} size={14} color={color} />
                <Text style={[styles.text, { color }]}>Test with sample arguments</Text>
              </>
            );
          }}
        </HoverPressable>
        {sampleOpen ? (
          <SamplePreview
            theme={theme}
            template={draft.template}
            args={sampleArgs}
            placeholder={draft.argumentHint.trim() || derivedHint || "Arguments"}
            onChangeArgs={setSampleArgs}
          />
        ) : null}
      </View>
      <PresetEditor
        theme={theme}
        hostId={hostId}
        hostLabel={hostLabel}
        value={draft.preset}
        saved={original?.preset}
        editable={presetEditable}
        disabled={saving}
        fileName={original?.fileName}
        compact={compact}
        undoNote={undo?.note ?? null}
        generation={generation}
        replaced={replacesInvalid}
        onChange={changePreset}
        onUndo={undoPreset}
      />
      {changedOnDisk ? (
        <View style={styles.stack}>
          <Text style={styles.warning}>{diskWarning(onDisk, problemOnDisk)}</Text>
          <Row>
            {copyButton("Copy template")}
            {onDisk ? (
              <Button
                theme={theme}
                label="Discard changes and reload"
                disabled={saving}
                onPress={reload}
              />
            ) : null}
          </Row>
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
        <Button theme={theme} label="Cancel" disabled={saving} onPress={cancel} />
        {dirty ? <Text style={styles.muted}>Unsaved changes</Text> : null}
        {!dirty && !changed ? <Text style={styles.muted}>No changes</Text> : null}
      </Row>
      <Modal
        title="Discard changes?"
        open={confirmingDiscard}
        onOpenChange={(open) => {
          if (!open) setConfirmingDiscard(false);
        }}
      >
        <Modal.Content>
          <Text style={styles.text}>
            {original
              ? `Your changes to /${original.name} will be lost.`
              : "This new command won't be saved."}
          </Text>
          <Row>
            <Button theme={theme} danger label="Discard" onPress={discard} />
            <Button
              theme={theme}
              label="Keep editing"
              onPress={() => setConfirmingDiscard(false)}
            />
          </Row>
        </Modal.Content>
      </Modal>
    </SettingsSection>
  );
}

function SamplePreview({
  theme,
  template,
  args,
  placeholder,
  onChangeArgs,
}: {
  theme: Theme;
  template: string;
  args: string;
  placeholder: string;
  onChangeArgs(args: string): void;
}) {
  const styles = useStyles(theme);
  // Expanding a long template on every keystroke would lag typing. Mounted only while the sample
  // section is open, so editing a template doesn't schedule deferred renders while it's collapsed.
  const previewTemplate = useDeferredValue(template);
  const previewArgs = useDeferredValue(args);
  const preview = useMemo(
    () => samplePreview(previewTemplate, previewArgs),
    [previewTemplate, previewArgs],
  );
  return (
    <>
      <TextInput
        accessibilityLabel="Sample arguments"
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        textAlignVertical="top"
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={[
          styles.input,
          styles.mono,
          { maxHeight: Math.round(SAMPLE_MAX_HEIGHT * interfaceScale(theme)) },
        ]}
        value={args}
        onChangeText={onChangeArgs}
      />
      {preview.kind === "prompt" ? (
        <View style={styles.stack}>
          <Text style={styles.muted}>Sends:</Text>
          <Text selectable style={[styles.panel, styles.text, styles.mono]}>
            {preview.text}
          </Text>
        </View>
      ) : (
        <Text style={styles[preview.tone]}>{preview.text}</Text>
      )}
    </>
  );
}

function argumentHintNote(editable: boolean, requotes: boolean): string {
  if (!editable)
    return "This file's header prevents editing the argument hint here. Edit it in the Markdown file.";
  const note =
    "Shown in autocomplete and the picker, like [file] [focus]. Leave empty to use the placeholder.";
  return requotes
    ? `${note} Saving adds quotes so other tools (like OpenCode) can read the file.`
    : note;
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
