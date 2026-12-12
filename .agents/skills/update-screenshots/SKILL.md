---
name: update-screenshots
description: Update or regenerate the README screenshots in docs/images/ (autocomplete, editor, expand, new-agent, settings) or the registry listing images in docs/listing/ (run, pick, write) with npm run screenshots, review them, and repair the capture script when Paseo's UI changes. Use when asked to update, refresh, retake, or regenerate README screenshots or listing images.
---

# Update screenshots

1. Run `npm run screenshots` from the repo root. Add `-- --skip-agent` if the user wants to avoid
   provider usage (skips `autocomplete` and `listing-run`), or `-- --only <name>` for a single
   image. Listing shots are named `listing-run`, `listing-pick`, and `listing-write`. Needs
   `paseo` on PATH and `npx playwright install chromium` once, and Node 24+. `editor` and
   `listing-write` need the Claude CLI installed (no credentials) to resolve the demo's Opus 5.5
   preset. Without it, these shots are skipped with a warning and their old images are kept;
   requesting either explicitly with `--only` fails.
2. On failure, read the step name in the error and the debug PNG path it prints (the PNG is
   unredacted; don't share it). Fix the selector or wait: Paseo-owned locators live in `SEL` in
   `scripts/lib/paseo-ui.ts`, captures in `scripts/screenshots.ts`. Then rerun. Never finish a
   capture by hand or edit the PNGs. `SEL` is shared with the E2E suite, so run `npm run test:e2e`
   after changing it. A "personal details visible" error means a new surface shows the host,
   home path, or username: redact it in `redactHost` or keep it out of the shot, never loosen the
   check.
3. Read each regenerated image in `docs/images/` and `docs/listing/`. Check for bad crops,
   half-hidden labels, stray hover/focus states or toasts, and personal details: host name, home
   paths, emails, non-demo commands, private skills, projects, or provider plan usage (the
   sidebar usage meter must stay hidden).
4. Listing images are full Paseo windows composed by `scripts/lib/listing.ts`: marketing copy, a
   window frame, and magnified close-ups. The registry crops the first `media` image to a 16:10
   card from the top-left at 592 px wide, so check that the cover's headline still reads at that
   size. They aren't in the npm package: `media` in `paseo-plugin.json` lists them in gallery
   order as `https://raw.githubusercontent.com/<owner>/<repo>/main/docs/listing/<file>.png`
   (not `github.com/…/raw/…`, which redirects), so the listing updates once new images reach
   `main`. Renaming or removing a listed file breaks the listing: update `media` in the same
   change.
5. Make sure the README alt text still describes each README image.
6. Compare before/after visually: extract each previous version with
   `git show HEAD:<path>.png > <tmp>/<file>.before.png` and read both. Skip the comparison if a
   screenshot doesn't exist in `HEAD`. Don't rely on `git diff --stat` alone. Restore unchanged
   images whose bytes differ only from rendering noise.
7. Don't commit unless asked.
