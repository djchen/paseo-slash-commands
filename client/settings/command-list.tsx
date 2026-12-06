import { usePaseo, useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, Modal, SettingsCard, SettingsSection, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import {
  addExamples,
  deleteCommand,
  displayDescription,
  type Command,
  type ExampleResult,
  type Problem,
  type Snapshot,
} from "../../shared/commands";
import { isReserved } from "../../shared/reserved";
import { composerSettings } from "../../shared/settings";
import { lastGoodSnapshot, loadError, runnableCommands, type CommandStore } from "../command-store";
import { CommandEditor, type EditorTarget } from "./command-editor";
import {
  analyzeChecks,
  checkProviders,
  checkedCount,
  type ProviderCheck,
} from "./conflicts";
import { copyName, errorText } from "./names";
import { Button, Notes, Row, useStyles, type Theme } from "./ui";

const EMPTY: Snapshot = { commands: [], problems: [] };

type PendingDelete = { label: string; fileName: string; revision: string };

export function SlashCommandsSettings({ theme, store }: PluginSurfaceProps & { store: CommandStore }) {
  const styles = useStyles(theme);
  const state = useSyncExternalStore(store.listen, store.getState, store.getState);
  const current = state.status === "ready" ? state.snapshot : null;
  const listed = lastGoodSnapshot(state);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const closeEditor = useCallback(() => setEditor(null), []);

  const error = loadError(state);
  return (
    <View style={{ gap: 24 }}>
      {error !== null ? <Text style={styles.danger}>{error}</Text> : null}
      {editor ? (
        <CommandEditor theme={theme} snapshot={current} target={editor} onClose={closeEditor} />
      ) : (
        <Fragment>
          <ComposerSettings theme={theme} />
          {state.status === "loading" ? (
            <Loading />
          ) : (
            <CommandList theme={theme} snapshot={listed ?? EMPTY} ready={current !== null} onEdit={setEditor} />
          )}
        </Fragment>
      )}
    </View>
  );
}

const PICKER_LABEL = "Show command picker in existing agents";
const PICKER_HINT =
  "Keep the Commands picker available in existing agents on this host. Picking a command fills the composer so you can edit it before sending.";

function ComposerSettings({ theme }: { theme: Theme }) {
  const styles = useStyles(theme);
  const settings = useSettings(composerSettings);
  const [reloading, setReloading] = useState(false);
  // Events can still reach the previous render's handlers before the controls update.
  const actionPending = useRef(false);
  const busy = settings.saving || reloading;

  const runAction = useCallback(async (action: () => Promise<unknown>, markReloading = false) => {
    if (actionPending.current || settings.saving) return;
    actionPending.current = true;
    if (markReloading) setReloading(true);
    try {
      await action();
    } catch {
      // Failures are reflected in the settings hook state.
    } finally {
      actionPending.current = false;
      if (markReloading) setReloading(false);
    }
  }, [settings.saving]);

  return (
    <SettingsSection title="Composer">
      {settings.status === "loading" ? (
        <SettingsCard>
          <View style={styles.item}>
            <Text style={styles.title}>{PICKER_LABEL}</Text>
            <Text style={styles.muted}>Loading composer settings…</Text>
          </View>
        </SettingsCard>
      ) : settings.status === "error" ? (
        <View style={styles.stack}>
          <Text style={styles.danger}>Couldn't load composer settings: {settings.error}</Text>
          <Row>
            <Button
              theme={theme}
              label={reloading ? "Retrying…" : "Retry"}
              disabled={busy}
              onPress={() => {
                void runAction(() => settings.reload(), true);
              }}
            />
          </Row>
        </View>
      ) : settings.status === "invalid" ? (
        <View style={styles.stack}>
          <Text style={styles.danger}>Composer settings are invalid: {settings.error}</Text>
          {settings.saveError !== null ? <Text style={styles.danger}>{settings.saveError}</Text> : null}
          <Row>
            <Button
              theme={theme}
              label={settings.saving ? "Resetting…" : "Reset to defaults"}
              disabled={busy}
              onPress={() => {
                void runAction(() => settings.reset());
              }}
            />
            <Button
              theme={theme}
              label={reloading ? "Reloading…" : "Reload"}
              disabled={busy}
              onPress={() => {
                void runAction(() => settings.reload(), true);
              }}
            />
          </Row>
        </View>
      ) : (
        <Fragment>
          <SettingsCard>
            <SettingsSwitch
              label={PICKER_LABEL}
              hint={PICKER_HINT}
              value={settings.values.alwaysShowPicker}
              disabled={busy}
              error={settings.saveError}
              onValueChange={(alwaysShowPicker) => {
                void runAction(() => settings.save({ ...settings.values, alwaysShowPicker }, settings.revision));
              }}
            />
          </SettingsCard>
          {settings.saveError !== null ? (
            <Row>
              <Button
                theme={theme}
                label={reloading ? "Reloading…" : "Reload"}
                disabled={busy}
                onPress={() => {
                  void runAction(() => settings.reload(), true);
                }}
              />
            </Row>
          ) : null}
        </Fragment>
      )}
    </SettingsSection>
  );
}

function CommandList({
  theme,
  snapshot,
  ready,
  onEdit,
}: {
  theme: Theme;
  snapshot: Snapshot;
  /** False when the list is unavailable or stale. */
  ready: boolean;
  onEdit(target: EditorTarget): void;
}) {
  const styles = useStyles(theme);
  const toast = useToast();
  const paseo = usePaseo();
  const remove = useRpc(deleteCommand);
  const addExampleCommands = useRpc(addExamples);
  const [query, setQuery] = useState("");
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exampleResults, setExampleResults] = useState<ExampleResult[] | null>(null);
  const [addingExamples, setAddingExamples] = useState(false);
  const [result, setResult] = useState<{ checks: ProviderCheck[]; failure: string | null } | null>(null);
  const [checking, setChecking] = useState(false);
  // Events can still reach the previous render's handlers before the controls update.
  const deletePending = useRef(false);
  const addExamplesPending = useRef(false);
  const checkPending = useRef(false);
  const checks = result?.checks;
  const report = useMemo(
    () => ready && checks ? analyzeChecks(checks, runnableCommands(snapshot).map(({ name }) => name)) : null,
    [ready, checks, snapshot],
  );

  const needle = query.trim().toLowerCase();
  const matches = (name: string, description = "") =>
    !needle || name.toLowerCase().includes(needle) || description.toLowerCase().includes(needle);
  const commands = snapshot.commands.filter((command) => matches(command.name, command.description));
  const problems = snapshot.problems.filter((problem) => matches(problem.name));

  const confirmDelete = useCallback(async () => {
    if (!ready || !pendingDelete || deletePending.current) return;
    deletePending.current = true;
    setDeleting(true);
    try {
      await remove({ fileName: pendingDelete.fileName, revision: pendingDelete.revision });
      toast.show(`Deleted ${pendingDelete.label}`, { variant: "success" });
      setPendingDelete(null);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      deletePending.current = false;
      setDeleting(false);
    }
  }, [ready, pendingDelete, remove, toast]);

  const runAddExamples = useCallback(async () => {
    if (addExamplesPending.current) return;
    addExamplesPending.current = true;
    setAddingExamples(true);
    try {
      setExampleResults((await addExampleCommands({})).results);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      addExamplesPending.current = false;
      setAddingExamples(false);
    }
  }, [addExampleCommands, toast]);

  const runCheck = useCallback(async () => {
    if (!ready || checkPending.current) return;
    checkPending.current = true;
    setChecking(true);
    try {
      const checks = await checkProviders(paseo);
      setResult({ checks, failure: null });
    } catch (error) {
      const reason = errorText(error) || "unknown error";
      setResult((prev) => prev && { ...prev, failure: reason });
      toast.error(`Couldn't check conflicts: ${reason}`);
    } finally {
      checkPending.current = false;
      setChecking(false);
    }
  }, [ready, paseo, toast]);

  const newCommand = () => onEdit({ draft: { name: "", description: "", template: "" } });
  const duplicate = (command: Command) =>
    onEdit({
      draft: {
        name: copyName(command.name, snapshot),
        description: command.description,
        template: command.template,
      },
    });

  return (
    <Fragment>
      <SettingsSection
        title="Commands"
        info={
          <Text style={styles.muted}>
            Markdown files in ~/.config/paseo-commands/ on this host, in OpenCode's command format.
            Type /name in an agent's composer to send the template.
          </Text>
        }
      >
        <Row>
          <Button theme={theme} primary label="New command" onPress={newCommand} />
          <Button
            theme={theme}
            label={addingExamples ? "Adding…" : "Add example commands"}
            disabled={addingExamples}
            onPress={runAddExamples}
          />
          <Button
            theme={theme}
            label={checking ? "Checking…" : "Check conflicts"}
            disabled={checking || !ready}
            onPress={runCheck}
          />
        </Row>
        {exampleResults ? <ExampleResults theme={theme} results={exampleResults} /> : null}
        {result && report ? (
          <ProviderChecks theme={theme} report={report} failure={result.failure} />
        ) : null}
        <TextInput
          accessibilityLabel="Search commands"
          placeholder="Search"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
          value={query}
          onChangeText={setQuery}
        />
        {commands.length === 0 && problems.length === 0 ? (
          ready && (
            <Text style={styles.muted}>
              {snapshot.commands.length + snapshot.problems.length === 0
                ? "No commands yet."
                : "No commands match."}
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
                  disabled={!ready}
                  conflicts={report?.warningsByName.get(command.name) ?? []}
                  onEdit={() => onEdit({ draft: { ...command }, original: command })}
                  onDuplicate={() => duplicate(command)}
                  onDelete={() =>
                    setPendingDelete({ label: `/${command.name}`, fileName: command.fileName, revision: command.revision })
                  }
                />
              </Fragment>
            ))}
            {problems.map((problem, index) => (
              <Fragment key={problem.fileName}>
                {index > 0 || commands.length > 0 ? <View style={styles.divider} /> : null}
                <ProblemRow
                  theme={theme}
                  problem={problem}
                  disabled={!ready}
                  onDelete={() =>
                    setPendingDelete({ label: problem.fileName, fileName: problem.fileName, revision: problem.revision })
                  }
                />
              </Fragment>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>
      <Modal
        title={pendingDelete ? `Delete ${pendingDelete.label}?` : "Delete"}
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deletePending.current) setPendingDelete(null);
        }}
      >
        <Modal.Content>
          <Text style={styles.text}>
            This deletes {pendingDelete?.fileName} from the commands folder. A symlink is removed, not its target.
          </Text>
          <Row>
            <Button
              theme={theme}
              danger
              label={deleting ? "Deleting…" : "Delete"}
              disabled={deleting || !ready}
              onPress={confirmDelete}
            />
            <Button
              theme={theme}
              label="Cancel"
              disabled={deleting}
              onPress={() => {
                if (!deletePending.current) setPendingDelete(null);
              }}
            />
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
  const errors = isReserved(command.name)
    ? [`/${command.name} is reserved by Paseo, so this command never runs. Rename it.`]
    : [];
  return (
    <View style={styles.item}>
      <Text style={[styles.title, styles.mono]}>/{command.name}</Text>
      <Text style={command.description ? styles.muted : [styles.muted, { fontStyle: "italic" }]}>
        {displayDescription(command.name, command.description)}
      </Text>
      <Notes theme={theme} errors={errors} warnings={[...command.warnings, ...conflicts]} />
      <Row>
        <Button theme={theme} label="Edit" disabled={disabled} onPress={onEdit} />
        <Button theme={theme} label="Duplicate" disabled={disabled} onPress={onDuplicate} />
        <Button theme={theme} label="Delete" disabled={disabled} onPress={onDelete} />
      </Row>
    </View>
  );
}

function ProblemRow({ theme, problem, disabled, onDelete }: {
  theme: Theme;
  problem: Problem;
  disabled: boolean;
  onDelete(): void;
}) {
  const styles = useStyles(theme);
  return (
    <View style={styles.item}>
      <Text style={[styles.title, styles.mono]}>{problem.fileName}</Text>
      <Notes theme={theme} errors={[problem.error]} />
      {problem.deletable === true ? (
        <Row>
          <Button theme={theme} label="Delete" disabled={disabled} onPress={onDelete} />
        </Row>
      ) : null}
    </View>
  );
}

function ExampleResults({ theme, results }: { theme: Theme; results: ExampleResult[] }) {
  const styles = useStyles(theme);
  return (
    <View style={styles.stack}>
      {results.map((result) => {
        if (result.status === "added") {
          return (
            <Text key={result.name} style={styles.success}>
              /{result.name}: added
            </Text>
          );
        }
        if (result.status === "exists") {
          return (
            <Text key={result.name} style={styles.muted}>
              /{result.name}: already present
            </Text>
          );
        }
        return (
          <Text key={result.name} style={styles.danger}>
            /{result.name}: failed ({result.error ?? "unknown error"})
          </Text>
        );
      })}
    </View>
  );
}

function ProviderChecks({
  theme,
  report,
  failure,
}: {
  theme: Theme;
  report: ReturnType<typeof analyzeChecks>;
  failure: string | null;
}) {
  const styles = useStyles(theme);
  const { providers, headline, hasCommands } = report;
  const staleSuccess = failure !== null && headline.tone === "success";
  if (providers.length === 0 && failure === null) return <Text style={styles.muted}>{headline.text}</Text>;

  return (
    <View style={styles.stack}>
      {failure !== null ? (
        <Text style={styles.warning}>
          Latest check failed: {failure}. Conflict totals, provider details, and row warnings use provider inventories
          from the previous check.
        </Text>
      ) : null}
      <Text style={[styles[staleSuccess ? "muted" : headline.tone], styles.heading]}>
        {!staleSuccess && headline.indicator ? <Text aria-hidden>{headline.indicator} </Text> : null}
        {headline.text}
      </Text>
      {providers.map((check) => {
        const where = check.project ? ` in ${check.project}` : "";
        if (check.status === "checked") {
          const count = checkedCount(check.commands);
          if (!hasCommands) {
            return (
              <Text key={check.provider} style={styles.muted}>
                {check.label}: checked {count}{where}
              </Text>
            );
          }
          const detail = `(checked ${count}${where})`;
          return check.matches.length > 0 ? (
            <Text key={check.provider} style={styles.warning}>
              {check.label}: conflicts with {check.matches.map((name) => `/${name}`).join(", ")} {detail}
            </Text>
          ) : (
            <Text key={check.provider} style={styles.muted}>
              {check.label}: no conflicts {detail}
            </Text>
          );
        }
        if (check.status === "not-checked") {
          return (
            <Text key={check.provider} style={styles.muted}>
              {check.label}: not checked (no open agent)
            </Text>
          );
        }
        return (
          <Text key={check.provider} style={styles.warning}>
            {check.label}: couldn't check{where} ({check.error})
          </Text>
        );
      })}
      {providers.length > 0 ? (
        <Text style={styles.muted}>Command lists vary by project, so a conflict elsewhere may not show here.</Text>
      ) : null}
    </View>
  );
}
