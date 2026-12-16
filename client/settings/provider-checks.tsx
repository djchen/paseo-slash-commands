import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { Fragment } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import type { CheckReport, ProviderReport } from "./conflicts";
import { HoverPressable, IconButton, Row, fontSizes, useStyles, type Theme } from "./ui";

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

export function ProviderChecks({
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
