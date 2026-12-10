---
name: options-prototype-cairn
description: Cairn specifics for options-prototype (template, Playwright shoot script, scratch location, draft-first pick).
---

# options-prototype-cairn

Extends `options-prototype` (3 structural directions, `1/2/3` keys, grayscale why-notes):

- Capture live/seeded states with `node .claude/skills/verify-cairn/scripts/vp.mjs capture <route>` and inspect `apps/web/src/i18n/` plus the reference product/surface; build one grayscale `.html` in scratch from [`template.html`](template.html).
- Verify with `node .claude/skills/options-prototype-cairn/scripts/shoot.mjs <file> <outdir>`. Write why-notes in the owner's language.
- In a Cairn task, `attach_file` the `.html` (`data-od-id`, `Q1-A`/`Q1-B`, `★` recommended); outside Cairn, return the `.html` path. Never port prototype code; record the owner's choice in `Draft:` and build it against `apps/web/DESIGN.md`.

Vendored (`jakubkrehel/skills@672ae44ace6aaed65b86cbb1e2fd6fbea0e79578` `upstream/LICENSE`; `emilkowalski/skills@64eb3deb9a5fbfa041faf783e0bc3fd635872e9c` `references/LICENSE`): `upstream/state-machine/README.md` + `switcher.md`, `upstream/variant/README.md` + `picker.md`, `references/prototype/README.md` + `PICKER.md`.
