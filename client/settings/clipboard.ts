import { copyText, type ToastApi } from "@getpaseo/plugin/client/ui";
import { errorText, inlineReason } from "./names";

/** Copies a command's template, confirming with a toast. A failure changes nothing else. */
export async function copyTemplate(toast: ToastApi, template: string): Promise<void> {
  try {
    await copyText(template);
  } catch (error) {
    toast.error(`Couldn't copy template: ${inlineReason(errorText(error))}`);
    return;
  }
  toast.show("Copied template", { variant: "success" });
}
