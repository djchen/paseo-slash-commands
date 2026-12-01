import { usePaseo, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, Modal, SettingsCard, SettingsSection, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Fragment, useCallback, useMemo, useState, useSyncExternalStore } from "react";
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
import type { CommandStore } from "../command-store";
import { CommandEditor, type EditorTarget } from "./command-editor";
import { checkProviders, conflictsByName, describeConflict, type ProviderCheck } from "./conflicts";
import { copyName, errorText } from "./names";
import { Button, Notes, Row, useStyles, type Theme } from "./ui";

const EMPTY: Snapshot = { commands: [], problems: [] };

type PendingDelete = { label: string; fileName: string; revision: string };

export function SlashCommandsSettings({ theme, store }: PluginSurfaceProps & { store: CommandStore }) {
  const styles = useStyles(theme);
  const state = useSyncExternalStore(store.listen, store.getState, store.getState);
  const snapshot = state.status === "ready" ? state.snapshot : EMPTY;
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const closeEditor = useCallback(() => setEditor(null), []);

  if (state.status === "loading") return <Loading />;
  if (editor) {
    return <CommandEditor theme={theme} snapshot={snapshot} target={editor} onClose={closeEditor} />;
  }
  return (
    <View style={{ gap: 24 }}>
      {state.status === "error" ? (
        <Text style={styles.danger}>Couldn't load commands: {state.error}. Retrying…</Text>
      ) : null}
      <CommandList theme={theme} snapshot={snapshot} onEdit={setEditor} />
    </View>
  );
}

function CommandList({
  theme,
  snapshot,
  onEdit,
}: {
  theme: Theme;
  snapshot: Snapshot;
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
  const [checks, setChecks] = useState<ProviderCheck[] | null>(null);
  const [checking, setChecking] = useState(false);
  const conflicts = useMemo(() => conflictsByName(checks ?? []), [checks]);

  const needle = query.trim().toLowerCase();
  const matches = (name: string, description = "") =>
    !needle || name.toLowerCase().includes(needle) || description.toLowerCase().includes(needle);
  const commands = snapshot.commands.filter((command) => matches(command.name, command.description));
  const problems = snapshot.problems.filter((problem) => matches(problem.name));

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await remove({ fileName: pendingDelete.fileName, revision: pendingDelete.revision });
      toast.show(`Deleted ${pendingDelete.label}`, { variant: "success" });
      setPendingDelete(null);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setDeleting(false);
    }
  }, [pendingDelete, remove, toast]);

  const runAddExamples = useCallback(async () => {
    setAddingExamples(true);
    try {
      setExampleResults((await addExampleCommands({})).results);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setAddingExamples(false);
    }
  }, [addExampleCommands, toast]);

  const runCheck = useCallback(async () => {
    setChecking(true);
    try {
      setChecks(await checkProviders(paseo));
    } catch (error) {
      toast.error(`Couldn't check conflicts: ${errorText(error)}`);
    } finally {
      setChecking(false);
    }
  }, [paseo, toast]);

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
            disabled={checking}
            onPress={runCheck}
          />
        </Row>
        {exampleResults ? <ExampleResults theme={theme} results={exampleResults} /> : null}
        {checks ? <ProviderChecks theme={theme} checks={checks} /> : null}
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
          <Text style={styles.muted}>
            {snapshot.commands.length + snapshot.problems.length === 0
              ? "No commands yet."
              : "No commands match."}
          </Text>
        ) : (
          <SettingsCard>
            {commands.map((command, index) => (
              <Fragment key={command.fileName}>
                {index > 0 ? <View style={styles.divider} /> : null}
                <CommandRow
                  theme={theme}
                  command={command}
                  conflicts={(conflicts.get(command.name) ?? []).map((conflict) =>
                    describeConflict(command.name, conflict),
                  )}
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
          if (!open && !deleting) setPendingDelete(null);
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
              disabled={deleting}
              onPress={confirmDelete}
            />
            <Button theme={theme} label="Cancel" disabled={deleting} onPress={() => setPendingDelete(null)} />
          </Row>
        </Modal.Content>
      </Modal>
    </Fragment>
  );
}

function CommandRow({
  theme,
  command,
  conflicts,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  theme: Theme;
  command: Command;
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
        <Button theme={theme} label="Edit" onPress={onEdit} />
        <Button theme={theme} label="Duplicate" onPress={onDuplicate} />
        <Button theme={theme} label="Delete" onPress={onDelete} />
      </Row>
    </View>
  );
}

function ProblemRow({ theme, problem, onDelete }: { theme: Theme; problem: Problem; onDelete(): void }) {
  const styles = useStyles(theme);
  return (
    <View style={styles.item}>
      <Text style={[styles.title, styles.mono]}>{problem.fileName}</Text>
      <Notes theme={theme} errors={[problem.error]} />
      <Row>
        <Button theme={theme} label="Delete" onPress={onDelete} />
      </Row>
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

function ProviderChecks({ theme, checks }: { theme: Theme; checks: ProviderCheck[] }) {
  const styles = useStyles(theme);
  if (checks.length === 0) return <Text style={styles.muted}>No enabled providers.</Text>;
  return (
    <View style={styles.stack}>
      {checks.map((check) => {
        if (check.status === "checked") {
          return (
            <Text key={check.provider} style={styles.muted}>
              {check.label}: checked {check.commands.length} commands and skills
              {check.project ? ` in ${check.project}` : ""}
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
            {check.label}: couldn't check{check.project ? ` in ${check.project}` : ""} ({check.error})
          </Text>
        );
      })}
      <Text style={styles.muted}>Command lists vary by project, so a conflict elsewhere may not show here.</Text>
    </View>
  );
}
