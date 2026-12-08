// Test-only helpers shared by the client suites. Kept outside the packed client/ folder; imports
// are type-only so each suite's own vi.mock blocks stay in charge of react and the Paseo SDK.
import type { ReactElement } from "react";
import type { Command } from "../shared/commands";

/** A runnable command at revision "r". */
export function cmd(name: string, template = "Do it", description = ""): Command {
  return { name, fileName: `${name}.md`, revision: "r", description, template, warnings: [] };
}

/** A runnable command at revision "1" with template "Prompt", as the picker suites use. */
export function pickerCmd(name: string, description = ""): Command {
  return {
    name,
    description,
    fileName: `${name}.md`,
    revision: "1",
    template: "Prompt",
    warnings: [],
  };
}

/** The props of the first element with the given accessibility label. */
export function controlIn<P extends { accessibilityLabel?: string }>(
  nodes: ReactElement<P>[],
  label: string,
): P {
  return nodes.find(({ props }) => props.accessibilityLabel === label)!.props;
}
