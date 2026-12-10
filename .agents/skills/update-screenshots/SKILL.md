---
name: update-screenshots
description: Update or regenerate the README screenshots in docs/images/ (autocomplete, editor, expand, new-agent-picker, settings) with npm run screenshots, review them, and repair the capture script when Paseo's UI changes. Use when asked to update, refresh, retake, or regenerate README screenshots.
---

# Update README screenshots

1. Run `npm run screenshots` from the repo root. Add `-- --skip-agent` if the user wants to avoid
   provider usage (skips `autocomplete.png`), or `-- --only <name>` for a single image. Needs
   `paseo` on PATH and `npx playwright install chromium` once, and Node 24+.
2. On failure, read the step name in the error and the debug PNG path it prints (the PNG is
   unredacted; don't share it). Fix the selector or wait: Paseo-owned locators live in `SEL` in
   `scripts/lib/paseo-ui.ts`, captures in `scripts/screenshots.ts`. Then rerun. Never finish a
   capture by hand or edit the PNGs. `SEL` is shared with the E2E suite, so run `npm run test:e2e`
   after changing it.
3. Read each regenerated image in `docs/images/`. Check for bad crops, half-hidden labels, stray
   hover/focus states or toasts, and personal details: host name, home paths, emails, non-demo
   commands, private skills, or projects.
4. Make sure the README alt text still describes each image.
5. Compare before/after visually: extract each previous version with
   `git show HEAD:docs/images/<file>.png > <tmp>/<file>.before.png` and read both. Skip the
   comparison if a screenshot doesn't exist in `HEAD`. Don't rely on `git diff --stat docs/images/`
   alone.
6. Don't commit unless asked.
