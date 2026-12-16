import { Modal, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useCallback, type Ref } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { useLiveRegion } from "../live-region";
import type { ProfilePreset, ProfilesResult } from "./profiles";
import { Button, useStyles, visuallyHidden, type Theme } from "./ui";

export const FILL_FROM_PROFILES = "Fill from agent profiles";
/** Rows pad their text by this much and bleed out by it, like the preset picker's. */
const ROW_INSET = 12;

export type ProfilesState = { status: "loading" } | ProfilesResult;

/** What the picker shows instead of profiles, or null when it lists some. */
function stateMessage(state: ProfilesState, hostLabel: string): string | null {
  if (state.status === "loading") return `Reading agent profiles on ${hostLabel}…`;
  if (state.status === "error") return `Couldn't read agent profiles on ${hostLabel}.`;
  if (state.profiles.length === 0) return `No agent profiles with a provider on ${hostLabel}.`;
  return null;
}

/** A row's accessible name: the profile, what it sets, and what it leaves out. */
function profileLabel(profile: ProfilePreset): string {
  return [profile.name, profile.summary, ...profile.notes].join(", ");
}

/**
 * Lists the host's agent profiles to copy into the preset, once: later profile changes don't
 * follow. A host `Modal`, like the preset field pickers.
 */
export function ProfilePicker({
  theme,
  hostLabel,
  state,
  onPick,
  onRetry,
  onClose,
}: {
  theme: Theme;
  hostLabel: string;
  state: ProfilesState;
  onPick(profile: ProfilePreset): void;
  onRetry(): void;
  onClose(): void;
}) {
  const styles = useStyles(theme);
  const message = stateMessage(state, hostLabel);
  const profiles = state.status === "ready" ? state.profiles : [];
  let announcement = message ?? "";
  if (state.status === "ready" && profiles.length > 0)
    announcement =
      profiles.length === 1 ? "1 agent profile." : `${profiles.length} agent profiles.`;
  const liveReady = useLiveRegion(announcement);
  // Focuses the first profile, or Retry, when it mounts: a read can settle after the dialog opens.
  // A frame later, since the opener can take focus back in the same commit.
  const focusOnMount = useCallback((node: View | null) => {
    if (node && Platform.OS === "web") requestAnimationFrame(() => node.focus?.());
  }, []);
  return (
    <Modal
      title={FILL_FROM_PROFILES}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        <Text style={styles.muted}>
          Copies a profile&apos;s provider, model, mode and thinking into this preset once. Later
          changes to the profile don&apos;t update it.
        </Text>
        <Text role="status" aria-live="polite" style={visuallyHidden}>
          {liveReady ? announcement : ""}
        </Text>
        {message ? (
          <Text style={state.status === "error" ? styles.danger : styles.muted}>{message}</Text>
        ) : null}
        {state.status === "error" ? (
          <View style={{ flexDirection: "row" }}>
            <Button ref={focusOnMount} theme={theme} label="Retry" onPress={onRetry} />
          </View>
        ) : null}
        {profiles.length > 0 ? (
          <View style={{ marginHorizontal: -ROW_INSET }}>
            {profiles.map((profile, index) => (
              <ProfileRow
                key={profile.key}
                theme={theme}
                profile={profile}
                rowRef={index === 0 ? focusOnMount : undefined}
                onPress={() => onPick(profile)}
              />
            ))}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function ProfileRow({
  theme,
  profile,
  rowRef,
  onPress,
}: {
  theme: Theme;
  profile: ProfilePreset;
  rowRef?: Ref<View>;
  onPress(): void;
}) {
  const styles = useStyles(theme);
  const { colors } = theme;
  return (
    <Pressable
      ref={rowRef}
      accessibilityRole="button"
      accessibilityLabel={profileLabel(profile)}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: ROW_INSET,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
      })}
    >
      <ProviderIcon provider={profile.values.provider} size={16} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={styles.text}>
          {profile.name}
        </Text>
        <Text numberOfLines={1} style={[styles.muted, styles.mono]}>
          {profile.summary}
        </Text>
        {profile.notes.map((note) => (
          <Text key={note} style={styles.warning}>
            {note}
          </Text>
        ))}
      </View>
    </Pressable>
  );
}
