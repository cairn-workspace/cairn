# Contributing to Cairn

Thanks for your interest. Cairn is built mostly by its own agents, and `main` only accepts commits whose CI checks are green, so the rules below apply to people and agents alike.

## Before you start

- Bugs and feature ideas go in [GitHub issues](https://github.com/cairn-workspace/cairn/issues/new/choose). Search first; a short reproduction beats a long description.
- Security problems never go in a public issue. See [SECURITY.md](./SECURITY.md).
- For anything larger than a small fix, open an issue first so the approach can be agreed before you write code.

## Set up

Requirements: Node.js >= 24 (Node 24 LTS recommended) and pnpm (`corepack enable`).

```sh
git clone https://github.com/cairn-workspace/cairn.git
cd cairn
pnpm install
pnpm dev          # server on :8787 and daemon, both with hot reload
```

`pnpm dev:server` and `pnpm dev:daemon` run the two processes one at a time. [CONTEXT.md](./CONTEXT.md) defines the domain terms used across the code and docs.

## Make a change

1. Branch from `main`. Name the branch `<area>/<issue>-<slug>`, for example `web/1429-spiral-avatar`.
2. Keep one concern per pull request.
3. Test what you change. Prefer an integration test (`integration/`) or native client test (`apps/nsh/`) over a unit test that only restates the implementation. Run the tests you touched; CI runs the full suite. A local run of more than one test file is refused unless you set `CAIRN_LOCAL_HEAVY=1`.
4. Run the local gates:

   ```sh
   pnpm lint         # biome ci
   pnpm typecheck    # tsc across all packages
   pnpm test:changed # tests related to your change
   pnpm prepush      # the pre-push gates (public-content, doc-refs, import-cycle and others)
   ```

## House rules

- **English.** Code, prompts, docs, commit messages and pull request text are English. Interface text is kept in English and Chinese in the `i18n` folders, and the readme has a Chinese edition.
- **Code that reads without comments.** Use a comment to explain an external quirk (a browser, platform or third-party bug) or to document a public API.
- **Tests stay on and keep their assertions.** When one fails, fix the cause.
- Third-party GitHub Actions are pinned to a full commit SHA.

## Pull requests

Every change reaches `main` through a pull request and the merge queue. Maintainers and agents open and land theirs with `node scripts/ops/landing/land.mjs`; [docs/ops/landing.md](./docs/ops/landing.md) describes the steps.

Describe what changed, why, and how you verified it; the [pull request template](./.github/PULL_REQUEST_TEMPLATE.md) is an optional outline. When the change finishes a ticket, put `Closes #N` on its own line, or `Part of #N` for one segment.

Commit messages include the issue number (for example, `refactor(shared): unify limits (#6196)`), and the PR body links `Closes #N` or `Part of #N`.

Cairn is Apache-2.0 and has no CLA. Pull requests from external contributors need a DCO sign-off on each commit (`Signed-off-by: Name <email>`); add it with `git commit -s`.

A maintainer reviews every pull request, and an AI reviewer may also comment. A pull request merges once CI is green and the review approves it.

## Releases

Maintainers release from `main`; a pull request carries only the change itself. The shipped desktop app is the native client (`apps/nsh`, published by [`nsh-build`](./.github/workflows/nsh-build.yml)). The landing and release rules are in [docs/ops/landing.md](./docs/ops/landing.md).

## License

By contributing you agree that your contributions are licensed under the [Apache License 2.0](./LICENSE).
