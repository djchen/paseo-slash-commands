import { getPaseoClient, useHosts } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { AccessibilityInfo, Platform, Pressable, Text, View } from "react-native";
import {
  PRESET_KEYS,
  samePreset,
  type Preset,
  type PresetError,
  type PresetField,
} from "../../shared/commands";
import { readErrorText } from "../connection";
import { readProviders, snapshotCatalog, type ProvidersSnapshot } from "../provider-catalog";
import { FILL_FROM_PROFILES, ProfilePicker, type ProfilesState } from "./profile-picker";
import { readAgentProfiles, type ProfilePreset } from "./profiles";
import { PresetPicker } from "./preset-picker";
import { PresetPill } from "./preset-pill";
import {
  PRESET_FIELD_TITLES,
  PRESET_REMOVED,
  applyPick,
  hasValues,
  hostNotes,
  pickerNote,
  pickerOptions,
  pillState,
  reloadNote,
  resetNote,
  summaryParts,
  visibleFields,
  type CatalogState,
  type PillState,
  type PresetDraft,
  type ReadyCatalog,
} from "./preset-model";
import { ANNOUNCE_DELAY_MS, DIALOG_EXIT_MS, StatusRegion, useStyles, type Theme } from "./ui";

const ADD_PRESET_LABEL = "Add preset";
const UNDONE = "Undid the change.";

/**
 * Warnings for saved keys whose values couldn't be read: they aren't in the draft, so saving a
 * changed (or `replaced`) preset removes their lines.
 */
function droppedKeyWarnings(
  value: PresetDraft | null,
  saved: Preset | undefined,
  replaced: boolean,
): string[] {
  if (
    !saved ||
    !value ||
    value.provider === undefined ||
    (!replaced && samePreset(value, saved.values))
  )
    return [];
  const fields = new Set(
    saved.errors
      .map((error) => error.field)
      .filter((field) => saved.values[field] === undefined && value[field] === undefined),
  );
  return [...fields].map(
    (field) => `Saving removes the ${PRESET_KEYS[field]} line, since its value couldn't be read.`,
  );
}

/**
 * Whether the draft repairs a saved error: its field no longer holds what the file read (a missing
 * provider filled in, or thinking cleared), or thinking now has a model. Unreadable keys the draft
 * leaves unset stay listed, beside the warning that saving removes them.
 */
function repaired(error: PresetError, draft: PresetDraft, saved: Preset): boolean {
  if (draft[error.field] !== saved.values[error.field]) return true;
  return (
    error.field === "thinking" &&
    saved.values.thinking !== undefined &&
    draft.model !== saved.values.model
  );
}

/** The newest list of a host's providers. */
type HostProviders = {
  hostId: string;
  /** The load (host and attempt) that finished last. */
  load: string;
  /** From the last good read; kept when a reload fails. */
  snapshot: ProvidersSnapshot | null;
  /** Why `load` failed. */
  error: string | null;
};

const IDLE_HOST: HostProviders = { hostId: "", load: "", snapshot: null, error: null };
/** How often the list is read again while the selected provider is loading. */
const RECHECK_MS = 3_000;
/** The first recheck after a load: Paseo's first list says "loading" even for quick providers. */
const FIRST_RECHECK_MS = 1_000;

/**
 * The host's providers, and the selected provider's catalog, for the settings host. Everything comes
 * from one list, so the pills and pickers can't disagree. It loads once per host and Retry, then
 * again while the selected provider is loading: at once if it was picked since the last reply (the
 * list may be old by then), or `FIRST_RECHECK_MS` after a load, and every `RECHECK_MS` after that.
 *
 * A reload keeps the last list, and so the pills and any open picker with its focused option. If it
 * fails, `reloadError` is set until a later read succeeds; a failed recheck just waits for the next.
 * When the host comes back online, only a load that failed runs again.
 *
 * `loaded` identifies the load that succeeded, or is null. Rechecks keep it.
 */
function useCatalog(hostId: string, provider: string | undefined, enabled: boolean) {
  const [attempt, setAttempt] = useState(0);
  const load = `${hostId}\n${attempt}`;
  const [latest, setLatest] = useState(IDLE_HOST);
  const host = enabled && latest.hostId === hostId ? latest : IDLE_HOST;
  // A missing entry means the host's status is unavailable, not that it's offline.
  const status = useHosts().find((entry) => entry.serverId === hostId)?.status ?? "online";
  const online = status === "online";
  const [wasOnline, setWasOnline] = useState(online);
  if (online !== wasOnline) {
    setWasOnline(online);
    if (online && host.error !== null) setAttempt((value) => value + 1);
  }
  // How long the next recheck waits.
  const [wait, setWait] = useState(FIRST_RECHECK_MS);
  const [picked, setPicked] = useState(provider);
  if (provider !== picked) {
    setPicked(provider);
    setWait(0);
  }
  // Clear the list so a later re-enable reads again rather than showing an old one.
  if (!enabled && latest !== IDLE_HOST) setLatest(IDLE_HOST);
  const reading = host.load !== load;
  const loaded = !reading && host.error === null ? load : null;
  // The same object until an input changes, so the open picker's memoized options stay valid.
  const catalog = useMemo((): CatalogState => {
    const { snapshot } = host;
    const error = reading ? null : host.error;
    if (!snapshot)
      return error === null ? { status: "loading" } : { status: "error", message: error };
    const selected = provider ? snapshotCatalog(snapshot, provider) : null;
    return {
      status: "ready",
      providers: snapshot.entries,
      // A reload may resolve an old problem, so only a ready provider is kept meanwhile.
      selected: reading && selected?.status !== "ready" ? null : selected,
      reading,
      reloadError: error ?? undefined,
    };
  }, [host, reading, provider]);
  const recheck =
    catalog.status === "ready" &&
    catalog.selected?.status === "unverifiable" &&
    catalog.selected.loading === true;
  const delay = recheck ? wait : 0;
  // Every reply replaces `host`, which schedules the next recheck.
  useEffect(() => {
    if (!enabled || (!reading && !recheck)) return;
    let cancelled = false;
    const read = async () => {
      let result: Partial<HostProviders>;
      try {
        const snapshot = await readProviders(getPaseoClient(hostId).providers);
        result = { snapshot, error: null };
      } catch (error) {
        result = recheck ? {} : { error: readErrorText(error) };
      }
      if (cancelled) return;
      setLatest({ ...host, hostId, load, ...result });
      setWait(recheck ? RECHECK_MS : FIRST_RECHECK_MS);
    };
    const timer = delay > 0 ? setTimeout(() => void read(), delay) : undefined;
    if (delay === 0) void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, hostId, load, host, reading, recheck, delay]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { catalog, retry, loaded };
}

/** The draft without a preset: one object, so memoized picker options survive a re-render. */
const NO_DRAFT: PresetDraft = Object.freeze({});
const ADD = "add";
const FILL = "fill";

type Opener = PresetField | "add" | "fill";
type Note = {
  text: string;
  tone: "error" | "warning" | "muted";
  fields: PresetField[];
  retry?: boolean;
};

/**
 * The command editor's Preset group: a wrapping row of pills (Provider, Model, Mode, Thinking)
 * backed by the settings host's catalog, each opening a picker. Shows a plain summary when the
 * preset can't be edited here or the catalog can't be read; saving then leaves the file's preset
 * as it is, unless it was already changed here. `value` is `null` while removing the file's preset.
 */
// oxlint-disable-next-line complexity -- one render owns the pills, notes, focus, and announcements
export const PresetEditor = memo(function PresetEditor({
  theme,
  hostId,
  hostLabel,
  value,
  saved,
  editable,
  disabled,
  fileName,
  compact,
  undoNote,
  generation,
  replaced = false,
  onChange,
  onUndo,
}: {
  theme: Theme;
  hostId: string;
  /** The settings host's name, for agent profile messages. */
  hostLabel: string;
  value: PresetDraft | null;
  /** The file's preset, for its errors. */
  saved: Preset | undefined;
  editable: boolean;
  disabled: boolean;
  /** The command's file, named by the read-only note. */
  fileName?: string;
  /** Pills take the full width on compact layouts. */
  compact: boolean;
  /** What the last preset edit reset, shown with Undo; null when there's nothing to undo. */
  undoNote: string | null;
  /** Changes when the editor reloads from disk, closing any open picker. */
  generation: number;
  /** The file's preset was removed and added again, so saving rewrites it even with the same values. */
  replaced?: boolean;
  /**
   * `note` describes what the edit reset, for Undo; null clears it. `replace` (a fill from an agent
   * profile) replaces the file's preset, so saving rewrites it even with the same values.
   */
  onChange(next: PresetDraft | null, note: string | null, options?: { replace?: boolean }): void;
  onUndo(): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  const { catalog, retry, loaded } = useCatalog(
    hostId,
    value?.provider,
    editable || value?.provider !== undefined,
  );
  const baseId = useId();
  const [picker, setPicker] = useState<{
    field: PresetField;
    opener: Opener;
    generation: number;
  } | null>(null);
  const open = picker && picker.generation === generation ? picker : null;
  const [announcement, setAnnouncement] = useState("");
  const nodes = useRef<Partial<Record<Opener, View | null>>>({});
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  // A pick closes the picker; a second activation from the same render (Enter, then Space) is ignored.
  const picked = useRef(false);
  // Where web focus goes right after a picker closes or the pills change: the first target
  // mounted. Runs in `useEffect` so Paseo's unmount microtask finishes first; a new array each
  // time lets the same targets take focus again. Never on a timer: the pickers unmount without an
  // exit animation, and by then the user may be typing somewhere else.
  const [focusTargets, setFocusTargets] = useState<readonly Opener[]>([]);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const target = focusTargets.find((key) => nodes.current[key]);
    if (target) nodes.current[target]?.focus();
  }, [focusTargets]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    };
  }, []);
  // Agent profiles, read on the first Fill from agent profiles and kept with this load of the
  // host's providers, so changing the host or retrying the catalog reads them again.
  const [profiles, setProfiles] = useState<{
    loaded: string;
    state: ProfilesState;
  } | null>(null);
  if (profiles && profiles.loaded !== loaded) setProfiles(null);
  // The generation the profile picker opened in; a reload closes it.
  const [profilesOpenedIn, setProfilesOpenedIn] = useState<number | null>(null);
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  };
  // The status region mounts empty; clearing it first lets the same message be announced again.
  const announce = (message: string) => {
    if (Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(message);
      return;
    }
    setAnnouncement("");
    later(ANNOUNCE_DELAY_MS, () => setAnnouncement(message));
  };
  const nodeRef = (key: Opener) => (node: View | null) => {
    nodes.current[key] = node;
  };

  const hasSaved = saved !== undefined;
  const ready: ReadyCatalog | null = catalog.status === "ready" ? catalog : null;
  const draft = value ?? NO_DRAFT;
  const empty = !hasValues(value);
  // A model list can be long, so the open picker's options aren't rebuilt on every render.
  const openField = open?.field;
  const shownPicker = useMemo(
    () =>
      openField && ready
        ? {
            field: openField,
            options: pickerOptions(openField, draft, ready),
            note: pickerNote(openField, draft, ready),
          }
        : null,
    [openField, draft, ready],
  );
  const removing = value === null;

  const cachedProfiles = loaded && profiles?.loaded === loaded ? profiles.state : null;
  const profilesShown = profilesOpenedIn === generation && cachedProfiles !== null;
  const canFill = editable && !disabled && ready !== null;
  const loadProfiles = (retrying: boolean) => {
    if (!loaded || (cachedProfiles && !retrying)) return;
    const loading: ProfilesState = { status: "loading" };
    setProfiles({ loaded, state: loading });
    void readAgentProfiles(hostId).then((state) =>
      setProfiles((prev) => (prev?.state === loading ? { loaded, state } : prev)),
    );
  };
  const openProfiles = () => {
    if (!canFill || !loaded) return;
    picked.current = false;
    setProfilesOpenedIn(generation);
    loadProfiles(false);
  };
  const closeProfiles = () => {
    if (!profilesShown) return;
    setProfilesOpenedIn(null);
    setFocusTargets([FILL, "provider", ADD]);
  };
  const fill = (profile: ProfilePreset) => {
    if (!profilesShown || picked.current) return;
    picked.current = true;
    setProfilesOpenedIn(null);
    // Always undoable: filling overwrites whatever the preset had.
    const note = `Filled from ${profile.name}.`;
    onChange({ ...profile.values }, note, { replace: true });
    setFocusTargets(["provider", FILL]);
    later(DIALOG_EXIT_MS, () => announce(note));
  };

  const openPicker = (field: PresetField, opener: Opener) => {
    picked.current = false;
    setPicker({ field, opener, generation });
  };
  const closePicker = () => {
    if (!open) return;
    const { opener } = open;
    setPicker(null);
    setFocusTargets([opener, "provider", ADD]);
  };
  const pick = (next: string | undefined) => {
    if (!open || picked.current) return;
    picked.current = true;
    const { field, opener } = open;
    setPicker(null);
    const result = applyPick(value, field, next, hasSaved);
    let note: string | null = null;
    if (result.next !== value) {
      note = resetNote(value, result.next, result.dropped, ready);
      onChange(result.next, note);
    }
    // An edit can add or remove the pill that opened the picker.
    setFocusTargets([opener, opener === "thinking" ? "model" : "provider", ADD]);
    if (note) {
      const text = note;
      later(DIALOG_EXIT_MS, () => announce(text));
    }
  };
  const remove = () => {
    const result = applyPick(value, "provider", undefined, hasSaved);
    if (result.next === value) return;
    onChange(result.next, PRESET_REMOVED);
    setFocusTargets([ADD]);
    later(ANNOUNCE_DELAY_MS, () => announce(PRESET_REMOVED));
  };
  const undo = () => {
    onUndo();
    setFocusTargets(["provider", ADD]);
    later(ANNOUNCE_DELAY_MS, () => announce(UNDONE));
  };

  // Notes: the file's unrepaired errors, then host problems and dropped keys. A pill points at its own.
  const notes: Note[] = [];
  const addNote = (note: Note) => {
    const same = notes.find((existing) => existing.text === note.text);
    if (same) same.fields.push(...note.fields);
    else notes.push(note);
  };
  if (!removing) {
    for (const error of saved?.errors ?? [])
      if (!repaired(error, draft, saved!))
        addNote({ text: error.message, tone: "error", fields: [error.field] });
    const savedProviderError = notes.some((note) => note.fields.includes("provider"));
    if (editable && ready && !empty)
      for (const note of hostNotes(draft, ready)) {
        // The file's own provider error already explains a missing provider.
        if (note.field === "provider" && note.tone === "error" && savedProviderError) continue;
        addNote({
          text: note.text,
          tone: note.tone,
          fields: note.field ? [note.field] : [],
          retry: note.retry,
        });
      }
    for (const warning of droppedKeyWarnings(value, saved, replaced))
      addNote({ text: warning, tone: "warning", fields: [] });
  }
  // Shown without a provider or preset too: Retry has no other place there.
  const reload = editable && ready ? reloadNote(ready) : null;
  if (reload) addNote({ ...reload, fields: [] });
  const noteId = (index: number) => `${baseId}-note-${index}`;
  const describedBy = (field: PresetField) =>
    notes
      .map((note, index) => (note.fields.includes(field) ? noteId(index) : null))
      .filter(Boolean)
      .join(" ") || undefined;

  const summary = (note: ReactNode) => {
    const parts = summaryParts(draft, catalog);
    return (
      <View style={styles.stack}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 6, rowGap: 2 }}>
          {parts.length === 0 ? <Text style={styles.muted}>None</Text> : null}
          {parts.map(({ title, value: shown }, index) => (
            <Text key={title} selectable style={styles.text}>
              {index > 0 ? <Text style={styles.muted}>{"· "}</Text> : null}
              <Text style={styles.muted}>{title} </Text>
              {shown}
            </Text>
          ))}
        </View>
        {note}
      </View>
    );
  };

  let body;
  if (!editable)
    body = summary(
      <View style={{ flexDirection: "row", gap: 6, alignItems: "flex-start" }}>
        <Icon name="Lock" size={14} color={colors.foregroundMuted} />
        <Text style={[styles.muted, { flexShrink: 1 }]}>
          This file&apos;s header prevents editing the preset here. Edit it in{" "}
          {fileName ?? "the Markdown file"}.
        </Text>
      </View>,
    );
  else if (catalog.status === "loading")
    body = summary(<Text style={styles.muted}>Loading this host&apos;s providers…</Text>);
  else if (catalog.status === "error")
    body = summary(
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Text style={styles.danger}>
          Couldn&apos;t load this host&apos;s providers: {catalog.message}.
        </Text>
        <LinkButton theme={theme} label="Retry" disabled={disabled} onPress={retry} />
      </View>,
    );
  else if (empty)
    body = (
      <View style={{ flexDirection: "row" }}>
        <PresetPill
          theme={theme}
          ref={nodeRef(ADD)}
          value={`+ ${ADD_PRESET_LABEL}`}
          accessibilityLabel={ADD_PRESET_LABEL}
          unset
          compact={false}
          disabled={disabled}
          expanded={open?.opener === ADD}
          onPress={() => openPicker("provider", ADD)}
        />
      </View>
    );
  else
    body = (
      <View
        style={[styles.panel, { flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 10 }]}
      >
        {visibleFields(draft, catalog).map((field) => {
          const state = pillState(field, draft, catalog);
          const problem = state.problemLabel ? `, ${state.problemLabel}` : "";
          return (
            <PresetPill
              key={field}
              theme={theme}
              ref={nodeRef(field)}
              title={PRESET_FIELD_TITLES[field]}
              value={state.valueLabel}
              accessibilityLabel={`Preset ${field}: ${state.valueLabel}${problem}`}
              unset={state.unset}
              tone={pillTone(state)}
              disabled={disabled || state.disabled}
              expanded={open?.field === field && open.opener === field}
              compact={compact}
              describedBy={describedBy(field)}
              onPress={() => openPicker(field, field)}
            />
          );
        })}
      </View>
    );

  // The note's Retry goes away when pressed, or when the host comes back. If it had focus,
  // hand that to the Provider pill in the same commit.
  const retryShown = notes.some((note) => note.retry);
  const retryFocused = useRef(false);
  useEffect(() => {
    if (retryShown || !retryFocused.current) return;
    retryFocused.current = false;
    setFocusTargets(["provider", ADD]);
  }, [retryShown]);

  const canRemove = editable && !removing && (hasSaved || !empty);

  return (
    <View style={styles.stack}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={styles.title}>Preset</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", maxWidth: "100%", gap: 12 }}>
          {canFill ? (
            <LinkButton
              theme={theme}
              ref={nodeRef(FILL)}
              label={FILL_FROM_PROFILES}
              expanded={profilesShown}
              disabled={!loaded}
              onPress={openProfiles}
            />
          ) : null}
          {canRemove ? (
            <LinkButton
              theme={theme}
              label="Remove preset"
              muted
              disabled={disabled}
              onPress={remove}
            />
          ) : null}
        </View>
      </View>
      <Text style={styles.muted}>
        Sets up a new agent before expanding the prompt. Running agents keep their settings.
      </Text>
      {body}
      {notes.length ? (
        <View style={styles.stack}>
          {notes.map((note, index) => (
            <View
              key={`${note.tone}:${note.text}`}
              style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
            >
              <Text
                nativeID={noteId(index)}
                style={[styles[note.tone === "error" ? "danger" : note.tone], { flexShrink: 1 }]}
              >
                {note.text}
              </Text>
              {/* Reads the whole list again: a provider's failure can come from the list itself. */}
              {note.retry ? (
                <LinkButton
                  theme={theme}
                  label="Retry"
                  disabled={disabled}
                  onPress={retry}
                  onFocusChange={(focused) => (retryFocused.current = focused)}
                />
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {editable && undoNote ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={styles.muted}>{undoNote}</Text>
          <LinkButton theme={theme} label="Undo" disabled={disabled} onPress={undo} />
        </View>
      ) : null}
      <StatusRegion text={announcement} />
      {shownPicker ? (
        <PresetPicker
          theme={theme}
          field={shownPicker.field}
          options={shownPicker.options}
          value={draft[shownPicker.field]}
          note={shownPicker.note}
          onPick={pick}
          onClose={closePicker}
        />
      ) : null}
      {profilesShown ? (
        <ProfilePicker
          theme={theme}
          hostLabel={hostLabel}
          state={cachedProfiles}
          onPick={fill}
          onRetry={() => loadProfiles(true)}
          onClose={closeProfiles}
        />
      ) : null}
    </View>
  );
});

function pillTone(state: PillState): "error" | "warning" | undefined {
  if (state.error) return "error";
  return state.warning ? "warning" : undefined;
}

/** A text button: accent and underlined, or muted for Remove preset. */
function LinkButton({
  theme,
  ref,
  label,
  muted = false,
  disabled = false,
  expanded,
  onPress,
  onFocusChange,
}: {
  theme: Theme;
  ref?: Ref<View>;
  label: string;
  muted?: boolean;
  disabled?: boolean;
  /** Whether the dialog it opens is open; sets `aria-expanded`. */
  expanded?: boolean;
  onPress(): void;
  onFocusChange?(focused: boolean): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  return (
    <Pressable
      ref={ref}
      // react-native-web reads aria-expanded, not accessibilityState.expanded.
      aria-expanded={expanded}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={onPress}
      onFocus={() => onFocusChange?.(true)}
      onBlur={() => onFocusChange?.(false)}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <Text
        style={[
          styles.muted,
          {
            color: muted ? colors.foregroundMuted : colors.accent,
            textDecorationLine: "underline",
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}
