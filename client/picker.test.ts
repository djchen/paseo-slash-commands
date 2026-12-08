import { expect, test } from "vitest";
import type { Command } from "../shared/commands";
import {
  filterCommands, firstHighlight, moveHighlight, pickerAnnouncement, reconcileHighlight, stepHighlight,
} from "./picker";

function command(name: string, description = ""): Command {
  return { name, description, fileName: `${name}.md`, revision: "1", template: "Prompt", warnings: [] };
}

test("searches command names and displayed descriptions without regard to case", () => {
  const review = command("review-change", "Look for  bugs");
  const audit = command("audit");
  const commands = [review, audit];
  expect(filterCommands(commands, "VIEW")).toEqual([review]);
  // Names are displayed as `/name`, so typed or pasted labels match too.
  expect(filterCommands(commands, "/review-change")).toEqual([review]);
  expect(filterCommands(commands, " /AUD")).toEqual([audit]);
  expect(filterCommands(commands, "/view")).toEqual([]);
  expect(filterCommands(commands, " FOR BUGS ")).toEqual([review]);
  expect(filterCommands(commands, "no match")).toEqual([]);
  expect(filterCommands(commands, " ")).toEqual(commands);
  expect(filterCommands([], "audit")).toEqual([]);
});

test("moves the highlight in either direction, wrapping at both ends", () => {
  expect(moveHighlight(0, 1, 3)).toBe(1);
  expect(moveHighlight(2, 1, 3)).toBe(0);
  expect(moveHighlight(0, -1, 3)).toBe(2);
  expect(moveHighlight(2, -1, 3)).toBe(1);
  expect(moveHighlight(0, -1, 0)).toBe(-1);
});

test("starts from either end when nothing is highlighted", () => {
  expect(moveHighlight(-1, 1, 3)).toBe(0);
  expect(moveHighlight(-1, -1, 3)).toBe(2);
  expect(moveHighlight(-1, 1, 0)).toBe(-1);
});

test("tracks the highlight by name and clears it, remembering the name, when it leaves the matches", () => {
  const [audit, review, scan] = [command("audit"), command("review", "Find bugs"), command("scan")];
  const first = firstHighlight([review, scan]);
  expect(first).toEqual({ name: "review", lost: null });
  expect(firstHighlight([])).toEqual({ name: null, lost: null });

  expect(reconcileHighlight([audit, review, scan], first)).toBe(first);
  const lost = reconcileHighlight([audit, scan], first);
  expect(lost).toEqual({ name: null, lost: "review" });
  expect(reconcileHighlight([audit, review], lost)).toBe(lost);

  expect(stepHighlight([audit, scan], lost, 1)).toEqual({ name: "audit", lost: null });
  expect(stepHighlight([audit, scan], lost, -1)).toEqual({ name: "scan", lost: null });
  expect(stepHighlight([audit, review, scan], first, 1)).toEqual({ name: "scan", lost: null });
  expect(stepHighlight([], lost, 1)).toBe(lost);
});

test("announces the highlighted command, its position, or why nothing is highlighted", () => {
  const [audit, review] = [command("audit"), command("review", "Find  bugs")];
  expect(pickerAnnouncement([audit, review], { name: "review", lost: null })).toBe("/review, Find bugs, 2 of 2");
  expect(pickerAnnouncement([audit, review], { name: "audit", lost: null })).toBe("/audit, 1 of 2");
  expect(pickerAnnouncement([audit], { name: null, lost: "review" })).toBe(
    "/review is no longer available. 1 command. Use the arrow keys to choose one.",
  );
  expect(pickerAnnouncement([], { name: null, lost: "review" })).toBe(
    "/review is no longer available. No matching commands",
  );
  expect(pickerAnnouncement([], { name: null, lost: null })).toBe("No matching commands");
  // Without arrow keys (iOS and Android), don't tell people to use them.
  expect(pickerAnnouncement([audit, review], { name: null, lost: "scan" }, false)).toBe(
    "/scan is no longer available. 2 commands. Tap one to choose it.",
  );
  expect(pickerAnnouncement([audit, review], { name: "audit", lost: null }, false)).toBe("/audit, 1 of 2");
});
