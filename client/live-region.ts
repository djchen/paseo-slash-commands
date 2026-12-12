import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";

import { ANNOUNCE_DELAY_MS } from "./settings/ui";

/**
 * Whether a picker's live region may show `announcement` yet. Live regions announce changes, not
 * content they mount with, so on web and Android the region mounts empty and gets its first message
 * once assistive tech has registered it (as React Aria's announcer does). While `empty`, it unmounts
 * and mounts empty again afterwards. iOS ignores live regions, so it announces changes directly.
 */
export function useLiveRegion(announcement: string | null, empty = false): boolean {
  const [ready, setReady] = useState(Platform.OS === "ios");
  if (Platform.OS !== "ios" && empty && ready) setReady(false);
  useEffect(() => {
    if (Platform.OS === "ios" || empty) return;
    const timer = setTimeout(() => setReady(true), ANNOUNCE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [empty]);
  useEffect(() => {
    if (Platform.OS === "ios" && announcement)
      AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);
  return ready;
}
