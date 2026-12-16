import { Text, View } from "react-native";
import { interfaceScale, useStyles, type Theme } from "./ui";

/** Each placeholder form, written as code unless it's a description. */
const LEGEND: readonly { syntax: string; code: boolean; meaning: string }[] = [
  { syntax: "$ARGUMENTS", code: true, meaning: "everything typed after the command" },
  {
    syntax: "$1, $2, …",
    code: true,
    meaning: 'one word or "quoted phrase" each; the highest-numbered one gets the rest',
  },
  { syntax: "No placeholder", code: false, meaning: "what you type is added at the end" },
];

/** Fits "No placeholder" at Paseo's default Interface size; scaled with it. */
const SYNTAX_WIDTH = 112;

/** How a template's placeholders are filled, shown under the template field. */
export function TemplateHints({ theme }: { theme: Theme }) {
  const styles = useStyles(theme);
  const width = Math.round(SYNTAX_WIDTH * interfaceScale(theme));
  return (
    <View style={{ gap: 2 }}>
      {LEGEND.map(({ syntax, code, meaning }) => (
        <View key={syntax} style={{ flexDirection: "row", gap: 12 }}>
          <Text
            style={[
              styles.muted,
              code ? [styles.mono, { color: theme.colors.foreground }] : null,
              { width },
            ]}
          >
            {syntax}
          </Text>
          <Text style={[styles.muted, { flex: 1, minWidth: 0 }]}>{meaning}</Text>
        </View>
      ))}
    </View>
  );
}
