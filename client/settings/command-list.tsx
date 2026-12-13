import { useHosts, usePaseo, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ProviderIcon,
  SettingsCard,
  SettingsSection,
  TextInput,
  useToast,
  type ToastApi,
} from "@getpaseo/plugin/client/ui";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  Text,
  View,
  type TextInput as NativeTextInput,
} from "react-native";
import {
  addExamples,
  collapseWhitespace,
  deleteCommand,
  displayDescription,
  presetSummary,
  previewLabel,
  validPreset,
  type Command,
  type ExampleResult,
  type Problem,
  type Snapshot,
} from "../../shared/commands";
import { isReserved } from "../../shared/reserved";
import {
  lastGoodSnapshot,
  loadNotice,
  runnableCommands,
  type CommandStore,
  type LoadNotice,
} from "../command-store";
import { NO_MATCHES } from "../picker";
import { CommandEditor, draftOf, type EditorTarget } from "./command-editor";
import {
  analyzeChecks,
  checkProviders,
  type CheckReport,
  type ProviderCheck,
  type ProviderReport,
} from "./conflicts";
import { copyName, errorText, formatCommandNames, inlineReason } from "./names";
import {
  Button,
  HoverPressable,
  IconButton,
  Notes,
  Row,
  fontSizes,
  ANNOUNCE_DELAY_MS,
  DIALOG_EXIT_MS,
  useStyles,
  visuallyHidden,
  type Theme,
} from "./ui";

const EMPTY: Snapshot = { commands: [], problems: [] };

type PendingDelete = { label: string; fileName: string; revision: string };
/** Closing keeps the target, so the modal doesn't blank out during its exit animation. */
type DeleteDialog = { open: boolean; target: PendingDelete };
const closeDialog = (prev: DeleteDialog | null) => prev && { ...prev, open: false };
/** `failure`: why the latest refresh failed, while `checks` are the previous check's. */
type CheckResult = { checks: ProviderCheck[]; failure: string | null };

function offlineNotice(label: string): LoadNotice {
  return {
    tone: "muted",
    text: `Not connected to ${label}. Changes can't be saved and typed slash commands can't run until it reconnects.`,
  };
}

// oxlint-disable-next-line complexity -- the settings screen wires store state, checks, the editor, and dialogs
export function SlashCommandsSettings({
  theme,
  host,
  layout,
  store,
}: PluginSurfaceProps & { store: CommandStore }) {
  const styles = useStyles(theme);
  const state = useSyncExternalStore(store.listen, store.getState, store.getState);
  const current = state.status === "ready" ? state.snapshot : null;
  const listed = lastGoodSnapshot(state);
  // Paseo 0.21 keeps a plugin mounted across connection drops, and its subscriptions can reattach
  // without reporting a close, so the store can stay `ready` while requests fail. A missing entry
  // means the host's status is unavailable, not that it's offline.
  const hostEntry = useHosts().find((entry) => entry.serverId === host.id);
  const hostStatus = hostEntry?.status ?? "online";
  const hostOnline = hostStatus === "online";
  const hostLabel = hostEntry?.label || host.label;
  // The server's revision and collision checks stay the authority: `ready` doesn't prove a fresh
  // scan after a silent reattach.
  const canWrite = hostOnline && current !== null;
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  // Here rather than in CommandList so a report that settles behind the Delete dialog (which hides
  // the page from web screen readers) is announced once it closes. One state, so the dialog can't be
  // open without a target.
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialog | null>(null);
  const deleteOpen = deleteDialog?.open ?? false;
  // False on web from opening the Delete dialog until its exit animation has had time to finish.
  const [deleteSettled, setDeleteSettled] = useState(true);
  if (Platform.OS === "web" && deleteOpen && deleteSettled) setDeleteSettled(false);
  const closeEditor = useCallback(() => setEditor(null), []);
  // Opening the editor unmounts the list, so close the Delete dialog rather than leave it open.
  const openEditor = useCallback((target: EditorTarget) => {
    setDeleteDialog(closeDialog);
    setEditor(target);
  }, []);
  const paseo = usePaseo();
  const toast = useToast();
  const [result, setResult] = useState<CheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  // Web status region text. Cleared whenever the visible report changes, so it never contradicts it,
  // and reopening the same report (closing the editor, the catalog recovering, an edit being undone)
  // doesn't refill it and announce it again.
  const [status, setStatus] = useState("");
  // Events can still reach the previous render's handlers before the button updates.
  const checkPending = useRef(false);
  // The last check whose headline was announced, so later catalog changes don't announce it again.
  const announcedChecks = useRef<ProviderCheck[] | null>(null);
  // A check can settle after Settings closes; its toast would then interrupt whatever screen the
  // user moved to.
  const mounted = useRef(true);
  const checkButtonRef = useRef<View>(null);
  // The fallback focus target when Check conflicts is disabled: it stays enabled offline.
  const searchRef = useRef<NativeTextInput>(null);
  // Web text for the connection's live regions (see the effect below). The Delete dialog hides the
  // page from web screen readers, so it has its own region; each starts empty when it takes over,
  // and empties when online state changes so a repeated message after a quick drop is re-announced.
  const [connectionStatus, setConnectionStatus] = useState("");
  const [connectionState, setConnectionState] = useState({ deleteOpen, hostOnline });
  let shownConnectionStatus = connectionStatus;
  if (
    Platform.OS === "web" &&
    (connectionState.deleteOpen !== deleteOpen || connectionState.hostOnline !== hostOnline)
  ) {
    setConnectionState({ deleteOpen, hostOnline });
    setConnectionStatus("");
    shownConnectionStatus = "";
  }
  const lastOnline = useRef(hostOnline);
  // Settings can open while the host is still connecting; its first time online isn't a reconnect.
  // Opened during an outage (offline or error), coming back is.
  const wasOnline = useRef(hostStatus !== "idle" && hostStatus !== "connecting");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Save, Delete, and the list's buttons turn off and back on with the connection without moving
  // focus, and the notice explaining it isn't a live region, so announce each change.
  useEffect(() => {
    if (lastOnline.current === hostOnline) return;
    lastOnline.current = hostOnline;
    if (hostOnline && !wasOnline.current) {
      wasOnline.current = true;
      return;
    }
    const message = hostOnline ? `Reconnected to ${hostLabel}.` : offlineNotice(hostLabel).text;
    if (Platform.OS !== "web") {
      AccessibilityInfo.announceForAccessibility(message);
      return;
    }
    // Already emptied during render on hostOnline change so a repeated message is announced again.
    const timer = setTimeout(() => setConnectionStatus(message), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [hostOnline, hostLabel]);

  const report = useMemo(
    () =>
      current && result
        ? analyzeChecks(
            result.checks,
            runnableCommands(current).map(({ name }) => name),
            { stale: result.failure !== null },
          )
        : null,
    [current, result],
  );
  useEffect(() => {
    if (deleteOpen || deleteSettled) return;
    const timer = setTimeout(() => setDeleteSettled(true), DIALOG_EXIT_MS);
    return () => clearTimeout(timer);
  }, [deleteOpen, deleteSettled]);

  // The editor and the Delete dialog hide the report, so it isn't announced until they close.
  const visibleHeadline =
    editor === null && !deleteOpen && deleteSettled ? (report?.headline.text ?? null) : null;
  const freshChecks = result !== null && result.failure === null ? result.checks : null;
  const [statusInputs, setStatusInputs] = useState({ freshChecks, visibleHeadline });
  let shownStatus = status;
  if (
    Platform.OS === "web" &&
    (statusInputs.freshChecks !== freshChecks || statusInputs.visibleHeadline !== visibleHeadline)
  ) {
    setStatusInputs({ freshChecks, visibleHeadline });
    setStatus("");
    shownStatus = "";
  }

  // Announce each completed check once, when its report is first visible. Marking it announced only
  // when the announcement is made keeps it pending if the timer is cancelled first.
  useEffect(() => {
    if (freshChecks === null || visibleHeadline === null) return;
    if (announcedChecks.current === freshChecks) return;
    if (Platform.OS !== "web") {
      announcedChecks.current = freshChecks;
      AccessibilityInfo.announceForAccessibility(visibleHeadline);
      return;
    }
    // The status text is empty until this fires, so an identical result is announced again.
    const timer = setTimeout(() => {
      announcedChecks.current = freshChecks;
      setStatus(visibleHeadline);
    }, ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [freshChecks, visibleHeadline]);

  const runCheck = useCallback(async () => {
    if (!canWrite || current === null || checkPending.current) return;
    checkPending.current = true;
    setChecking(true);
    try {
      const checks = await checkProviders(paseo);
      setResult({ checks, failure: null });
      // Functional, so a chip toggled while the check was in flight is kept if still listed.
      setExpandedProvider((prev) =>
        prev && checks.some((check) => check.provider === prev) ? prev : null,
      );
    } catch (error) {
      // Shown before an em dash inline, so drop a trailing period (but not an ellipsis).
      const reason = inlineReason(errorText(error));
      // Earlier results stay, marked stale by the inline warning.
      setResult((prev) => prev && { ...prev, failure: reason });
      // Always toasted: the inline warning is hidden while the editor is open or the catalog is
      // unavailable.
      if (mounted.current) {
        const message = `Couldn't check conflicts: ${reason}`;
        toast.error(message);
        // Paseo's toast is an alert, which web screen readers already announce.
        if (Platform.OS !== "web") AccessibilityInfo.announceForAccessibility(message);
      }
    } finally {
      checkPending.current = false;
      setChecking(false);
    }
  }, [canWrite, current, paseo, toast]);

  // Forgets the check, including the per-row notes; Check conflicts brings it back.
  const dismissCheck = useCallback(() => {
    // A stale handler can fire after a check starts but before the button re-renders disabled.
    if (checkPending.current) return;
    setResult(null);
    setExpandedProvider(null);
    // The dismiss button unmounts. Check conflicts is enabled here unless the host is offline (the
    // report needs a ready catalog and dismissing is disabled while checking); a natively disabled
    // web button can't take focus, so fall back to Search. Native has no reliable focus target, so
    // confirm it aloud instead.
    if (Platform.OS === "web") (canWrite ? checkButtonRef : searchRef).current?.focus?.();
    else AccessibilityInfo.announceForAccessibility("Conflict results dismissed");
  }, [canWrite]);

  // Built here, above the editor/list switch, so results survive the editor.
  const checkResults =
    result && report ? (
      <ProviderChecks
        theme={theme}
        compact={layout.compact}
        report={report}
        failure={result.failure}
        checking={checking}
        expandedProvider={expandedProvider}
        onToggle={(provider) =>
          setExpandedProvider((prev) => (prev === provider ? null : provider))
        }
        onDismiss={dismissCheck}
      />
    ) : null;

  const notice = hostOnline ? loadNotice(state) : offlineNotice(hostLabel);
  // The Delete dialog covers the notice, so it says why its confirmation is blocked.
  let unavailableReason: string | null = null;
  if (!hostOnline)
    unavailableReason = `Not connected to ${hostLabel}. Try again once it reconnects.`;
  else if (current === null) unavailableReason = notice?.text ?? null;
  let content: ReactNode;
  if (editor) {
    content = (
      <CommandEditor
        theme={theme}
        hostId={host.id}
        snapshot={current}
        // New and Duplicate create a file, and the server rejects collisions, so only an edit
        // needs the list.
        canWrite={hostOnline && (current !== null || !editor.original)}
        target={editor}
        compact={layout.compact}
        onClose={closeEditor}
      />
    );
  } else if (state.status === "loading") {
    // Offline, the notice replaces the spinner.
    content = hostOnline ? <Loading /> : null;
  } else {
    content = (
      <CommandList
        theme={theme}
        snapshot={listed ?? EMPTY}
        ready={current !== null}
        canWrite={canWrite}
        hostOnline={hostOnline}
        unavailableReason={unavailableReason}
        dialogStatus={deleteOpen ? shownConnectionStatus : ""}
        checking={checking}
        onCheck={runCheck}
        checkButtonRef={checkButtonRef}
        searchRef={searchRef}
        warningsByName={report?.warningsByName}
        checkResults={checkResults}
        deleteDialog={deleteDialog}
        onDeleteDialogChange={setDeleteDialog}
        onEdit={openEditor}
      />
    );
  }
  return (
    <View style={{ gap: 24 }}>
      {Platform.OS === "web" ? (
        <Text role="status" aria-live="polite" style={visuallyHidden}>
          {shownStatus}
        </Text>
      ) : null}
      {Platform.OS === "web" ? (
        <Text role="status" aria-live="polite" style={visuallyHidden}>
          {deleteOpen ? "" : shownConnectionStatus}
        </Text>
      ) : null}
      {notice !== null ? (
        <View style={{ gap: 4 }}>
          <Text style={styles[notice.tone]}>{notice.text}</Text>
          {notice.detail ? <Text style={styles.muted}>{notice.detail}</Text> : null}
        </View>
      ) : null}
      {content}
    </View>
  );
}

function CommandList({
  theme,
  snapshot,
  ready,
  canWrite,
  hostOnline,
  unavailableReason,
  dialogStatus,
  checking,
  onCheck,
  checkButtonRef,
  searchRef,
  warningsByName,
  checkResults,
  deleteDialog,
  onDeleteDialogChange: setDeleteDialog,
  onEdit,
}: {
  theme: Theme;
  snapshot: Snapshot;
  /** False when the list is unavailable or stale. */
  ready: boolean;
  /** Ready and the host is online: Edit, Duplicate, Delete, and Check conflicts. */
  canWrite: boolean;
  /** New command and Add example commands, which don't need the list. */
  hostOnline: boolean;
  /** Why Delete can't be confirmed, shown in its dialog; null while changes can be saved. */
  unavailableReason: string | null;
  /** Web live-region text for connection changes while the Delete dialog is open. */
  dialogStatus: string;
  checking: boolean;
  onCheck(): void;
  checkButtonRef: Ref<View>;
  searchRef: Ref<NativeTextInput>;
  /** Undefined while there's no report. */
  warningsByName: Map<string, string[]> | undefined;
  checkResults: ReactNode;
  deleteDialog: DeleteDialog | null;
  onDeleteDialogChange(update: (prev: DeleteDialog | null) => DeleteDialog | null): void;
  onEdit(target: EditorTarget): void;
}) {
  const styles = useStyles(theme);
  const toast = useToast();
  const remove = useRpc(deleteCommand);
  const addExampleCommands = useRpc(addExamples);
  const [query, setQuery] = useState("");
  const deleteOpen = deleteDialog?.open ?? false;
  const deleteTarget = deleteDialog?.target ?? null;
  const [deleting, setDeleting] = useState(false);
  const [addingExamples, setAddingExamples] = useState(false);
  // Toasts expire; keep the last attempt's failures visible while the list is open. Opening the
  // editor unmounts the list, which clears them.
  const [exampleFailures, setExampleFailures] = useState<ExampleResult[]>([]);
  // Events can still reach the previous render's handlers before the controls update.
  const deletePending = useRef(false);
  const addExamplesPending = useRef(false);

  // The query has whitespace collapsed, so collapse it in what we match against too. Problem
  // filenames can contain runs of spaces; descriptions are shown collapsed.
  const needle = normalizeSearch(query);
  const matches = (name: string, description = "") =>
    !needle ||
    normalizeSearch(name).includes(needle) ||
    normalizeSearch(description).includes(needle);
  const commands = snapshot.commands.filter((command) =>
    matches(command.name, command.description),
  );
  const problems = snapshot.problems.filter((problem) => matches(problem.fileName, problem.name));

  const askDelete = (label: string, { fileName, revision }: Command | Problem) => {
    if (!canWrite) return;
    setDeleteDialog(() => ({ open: true, target: { label, fileName, revision } }));
  };
  const closeDelete = useCallback(() => {
    if (!deletePending.current) setDeleteDialog(closeDialog);
  }, [setDeleteDialog]);

  const confirmDelete = useCallback(async () => {
    if (!canWrite || !deleteOpen || !deleteTarget || deletePending.current) return;
    deletePending.current = true;
    setDeleting(true);
    try {
      await remove({ fileName: deleteTarget.fileName, revision: deleteTarget.revision });
      toast.show(`Deleted ${deleteTarget.label}`, { variant: "success" });
      setDeleteDialog(closeDialog);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      deletePending.current = false;
      setDeleting(false);
    }
  }, [canWrite, deleteOpen, deleteTarget, remove, toast, setDeleteDialog]);

  const runAddExamples = useCallback(async () => {
    if (!hostOnline || addExamplesPending.current) return;
    addExamplesPending.current = true;
    setAddingExamples(true);
    try {
      const { results } = await addExampleCommands({});
      setExampleFailures(results.filter((result) => result.status === "failed"));
      notifyExampleResults(toast, results);
    } catch (error) {
      // The failures shown belong to the latest attempt, which returned none.
      setExampleFailures([]);
      toast.error(errorText(error));
    } finally {
      addExamplesPending.current = false;
      setAddingExamples(false);
    }
  }, [hostOnline, addExampleCommands, toast]);

  const newCommand = () => {
    if (hostOnline) onEdit({ draft: { name: "", description: "", template: "", preset: {} } });
  };
  const edit = (command: Command) => {
    if (canWrite) onEdit({ draft: draftOf(command), original: command });
  };
  const duplicate = (command: Command) => {
    if (!canWrite) return;
    // The copy is a new file written from the parsed values, so a valid preset is copied even when
    // the source's header keeps it read-only. Only a preset with errors has nothing to copy.
    const preset = validPreset(command);
    onEdit({
      source: command.name,
      draft: {
        name: copyName(command.name, snapshot),
        description: command.description,
        template: command.template,
        preset: preset ?? {},
      },
      ...(command.preset && !preset
        ? { notice: `/${command.name}'s preset wasn't copied because it has errors.` }
        : {}),
    });
  };

  return (
    <Fragment>
      <SettingsSection
        title="Commands"
        info={
          <Text style={styles.muted}>
            Markdown files in ~/.config/paseo-commands/ on this host, in an OpenCode-based format.
            Type /name in an existing agent and send to run it, or use Commands in the message
            toolbar to insert one.
          </Text>
        }
      >
        <Row>
          <Button
            theme={theme}
            primary
            label="New command"
            disabled={!hostOnline}
            onPress={newCommand}
          />
          <Button
            theme={theme}
            label={addingExamples ? "Adding…" : "Add example commands"}
            disabled={addingExamples || !hostOnline}
            onPress={runAddExamples}
          />
          <Button
            ref={checkButtonRef}
            theme={theme}
            label={checking ? "Checking…" : "Check conflicts"}
            disabled={checking || !canWrite}
            onPress={onCheck}
          />
          <TextInput
            ref={searchRef}
            accessibilityLabel="Search commands"
            placeholder="Search"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 0 }]}
            value={query}
            onChangeText={setQuery}
          />
        </Row>
        {exampleFailures.length > 0 ? (
          <Notes
            theme={theme}
            errors={exampleFailures.map(
              (item) => `Couldn't add /${item.name}: ${inlineReason(item.error)}`,
            )}
          />
        ) : null}
        {checkResults}
        {commands.length === 0 && problems.length === 0 ? (
          ready && (
            <Text style={styles.muted}>
              {snapshot.commands.length + snapshot.problems.length === 0
                ? "No commands yet."
                : NO_MATCHES}
            </Text>
          )
        ) : (
          <SettingsCard>
            {commands.map((command, index) => (
              <Fragment key={command.fileName}>
                {index > 0 ? <View style={styles.divider} /> : null}
                <CommandRow
                  theme={theme}
                  command={command}
                  disabled={!canWrite}
                  conflicts={warningsByName?.get(command.name) ?? []}
                  onEdit={() => edit(command)}
                  onDuplicate={() => duplicate(command)}
                  onDelete={() => askDelete(`/${command.name}`, command)}
                />
              </Fragment>
            ))}
            {problems.map((problem, index) => (
              <Fragment key={problem.fileName}>
                {index > 0 || commands.length > 0 ? <View style={styles.divider} /> : null}
                <ProblemRow
                  theme={theme}
                  problem={problem}
                  disabled={!canWrite}
                  onDelete={() => askDelete(problem.fileName, problem)}
                />
              </Fragment>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>
      <Modal
        title={deleteTarget ? `Delete ${deleteTarget.label}?` : "Delete"}
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open) closeDelete();
        }}
      >
        <Modal.Content>
          <Text style={styles.text}>
            This deletes {deleteTarget?.fileName} from the commands folder. If it&apos;s a symlink,
            only the link is removed, not what it points to. This can&apos;t be undone.
          </Text>
          {unavailableReason !== null ? (
            <Text style={styles.muted}>{unavailableReason}</Text>
          ) : null}
          {Platform.OS === "web" ? (
            <Text role="status" aria-live="polite" style={visuallyHidden}>
              {dialogStatus}
            </Text>
          ) : null}
          <Row>
            <Button
              theme={theme}
              danger
              label={deleting ? "Deleting…" : "Delete"}
              disabled={deleting || !canWrite}
              onPress={confirmDelete}
            />
            <Button theme={theme} label="Cancel" disabled={deleting} onPress={closeDelete} />
          </Row>
        </Modal.Content>
      </Modal>
    </Fragment>
  );
}

function CommandRow({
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
          {summary ? (
            <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.muted, styles.mono]}>
              Preset: {summary}
            </Text>
          ) : null}
          <Notes theme={theme} errors={errors} warnings={warnings} />
        </View>
      ) : null}
    </View>
  );
}

function ProblemRow({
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

function normalizeSearch(text: string): string {
  return collapseWhitespace(text).toLowerCase();
}

/** Summarizes in a toast; failure reasons stay in the inline notes, which outlast it. */
function notifyExampleResults(toast: ToastApi, results: readonly ExampleResult[]): void {
  const added = formatCommandNames(
    results.filter((result) => result.status === "added").map(({ name }) => name),
  );
  if (added) {
    toast.show(`Added ${added}`, { variant: "success" });
  } else if (results.length > 0 && results.every((result) => result.status === "exists")) {
    toast.show("Example commands already added", { variant: "info" });
  }
  // Failures without additions are reported inline only.
}

const chipStyles = StyleSheet.create({
  chip: {
    minHeight: 44,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    borderRadius: 6,
  },
  label: { fontWeight: "500", flexShrink: 1, minWidth: 0 },
  fixed: { flexShrink: 0 },
  status: { flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 },
  count: { fontWeight: "500" },
});

function ProviderChecks({
  theme,
  compact,
  report,
  failure,
  checking,
  expandedProvider,
  onToggle,
  onDismiss,
}: {
  theme: Theme;
  compact: boolean;
  report: CheckReport;
  failure: string | null;
  checking: boolean;
  expandedProvider: string | null;
  onToggle(provider: string): void;
  onDismiss(): void;
}) {
  const styles = useStyles(theme);
  const { providers, headline, projectNote } = report;
  const expanded = providers.find((check) => check.provider === expandedProvider);
  const padding = compact ? 8 : styles.panel.padding;
  // Keeps the dismiss button's hover fill 4px inside the panel's border and rounded corner.
  const buttonMargin = 4 - padding;
  return (
    <View
      style={[styles.panel, { padding }, checking ? { opacity: 0.6 } : null]}
      aria-busy={checking}
    >
      {/* Negative margins on the row, not the button, pull it into the panel's padding while keeping
          the whole 44×44 hit area inside its parent (native drops touches outside it). */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          marginTop: buttonMargin,
          marginRight: buttonMargin,
        }}
      >
        <Text style={[styles[headline.tone], styles.heading, { flex: 1, minWidth: 0 }]}>
          {headline.indicator ? <Text aria-hidden>{headline.indicator} </Text> : null}
          {headline.text}
        </Text>
        {/* Disabled while checking: the pending result would reappear right after. */}
        <IconButton
          theme={theme}
          name="X"
          label="Dismiss conflict results"
          disabled={checking}
          onPress={onDismiss}
        />
      </View>
      {failure !== null ? (
        <Text style={styles.warning}>
          Couldn&apos;t refresh: {failure} — showing results from the previous check.
        </Text>
      ) : null}
      {projectNote ? <Text style={styles.muted}>{projectNote}</Text> : null}
      {providers.length > 0 ? (
        <Row>
          {providers.map((check) => (
            <ProviderChip
              key={check.provider}
              theme={theme}
              check={check}
              expanded={check.provider === expandedProvider}
              onPress={() => onToggle(check.provider)}
            />
          ))}
        </Row>
      ) : null}
      {/* Directly under the chips: it describes the expanded one. */}
      {expanded ? (
        <Text style={expanded.status.tone === "warning" ? styles.warning : styles.muted}>
          {expanded.detail}
        </Text>
      ) : null}
    </View>
  );
}

/** The name (label and status) is the accessible name and the detail its tooltip (web) or hint
 * (native), so the icons and count need no labels. */
function ProviderChip({
  theme,
  check,
  expanded,
  onPress,
}: {
  theme: Theme;
  check: ProviderReport;
  expanded: boolean;
  onPress(): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  const fontSize = fontSizes(theme).sm;
  return (
    <HoverPressable
      theme={theme}
      title={check.detail}
      accessibilityLabel={check.name}
      // Native has no tooltip, so the hint carries the detail; on web the title already describes it.
      accessibilityHint={Platform.OS === "web" ? undefined : check.detail}
      expanded={expanded}
      onPress={onPress}
      style={[
        chipStyles.chip,
        { borderColor: check.status.tone === "warning" ? colors.statusWarning : colors.border },
      ]}
    >
      {() => (
        <Fragment>
          {/* Host provider icons may ignore `color`, so dim skipped ones with opacity. */}
          <View style={[chipStyles.fixed, check.skipped ? { opacity: 0.5 } : null]}>
            <ProviderIcon provider={check.provider} size={14} color={colors.foreground} />
          </View>
          <Text
            style={[
              chipStyles.label,
              { color: check.skipped ? colors.foregroundMuted : colors.foreground, fontSize },
            ]}
          >
            {check.label}
          </Text>
          <View style={chipStyles.status}>
            <Icon name={check.status.icon} size={14} color={styles[check.status.tone].color} />
            {check.status.count !== undefined ? (
              <Text style={[styles[check.status.tone], chipStyles.count, { fontSize }]}>
                {check.status.count}
              </Text>
            ) : null}
          </View>
        </Fragment>
      )}
    </HoverPressable>
  );
}
