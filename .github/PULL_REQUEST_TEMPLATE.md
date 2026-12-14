<!--
This template applies however you open the PR: web UI, `gh pr create`, or any other tool.
Read CONTRIBUTING.md and AGENTS.md before sending a PR. Delete optional sections you don't need.
-->

### Linked issue

<!-- Optional. -->

Closes #

### Type of change

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Refactor (`refactor`)
- [ ] Docs (`docs`)
- [ ] Tests (`test`)
- [ ] CI, build, or dependencies (`ci`, `build`, `chore(deps)`)

<!-- Keep this comment: it makes the next line its own list, so neither list is spaced out. -->

- [ ] **Breaking change** (`!`): <!-- What changes for existing users and their command files, and what should they do? -->

### Summary

<!--
Open with one or two sentences on the problem, in your own words, framed around what Paseo
users see: typed `/cmd`, the picker, Settings, or their Markdown commands folder. If you can't
explain it briefly, the PR is probably too big.

Then a bullet list of what changed.
-->

### Goals

<!-- Optional. Acceptance criteria the Summary doesn't already make clear. -->

### Non-goals

<!-- Optional. Deliberate scope limits and accepted trade-offs. -->

### Verification

<!--
Show that *you* tested this, not that the diff looks plausible.

- Commands you ran and their results (`npm test`, `npm run typecheck`, `npm run format:check`,
  `npm run test:e2e`).
- Bug fixes: how you reproduced the bug before, and confirmed it's fixed after.
- Behavior changes: the steps you ran in Paseo, what you observed, and the Paseo version.
- UI changes: screenshots or a short video.
- What you didn't verify, e.g. E2E left to CI, or native iOS/Android untested.
-->

### Checklist

- [ ] One focused change
- [ ] Tests added or updated where it made sense
- [ ] Bundle boundaries respected: no Node or server imports in `client/`, no React or client
      imports in `server/`, only runtime-neutral imports in `shared/` (if applicable)
- [ ] New runtime files ship in `npm pack --dry-run` (if applicable)
- [ ] Checked `e2e/` for changed accessibility labels, helper text, or announcements (if applicable)
- [ ] README screenshots updated for visible UI changes (if applicable)
