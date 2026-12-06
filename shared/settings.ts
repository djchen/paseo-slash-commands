import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const composerSettings = defineSettings({
  id: "composer",
  scope: "host",
  version: 1,
  schema: z.object({
    alwaysShowPicker: z.boolean().default(false),
  }),
});
