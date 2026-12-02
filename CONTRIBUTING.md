# Contributing

Thanks for helping build BMO. Work is planned as GitHub issues and tracked on the
[BMO prototype project board](https://github.com/orgs/eridanilabs/projects/10). See
[docs/roadmap.md](docs/roadmap.md) for the full breakdown, decisions, and ordering.

## Issue hierarchy

| Level | Label | Issue type | Notes |
|---|---|---|---|
| Epic | `type:epic` | Feature | Groups stories; closes when all children close |
| Story | `type:story` | Feature | User-visible increment; may contain tasks (sub-issues) |
| Task | `type:task` | Task | Single unit of implementation work |

Other labels: `area:*` (component), `priority:P0|P1|P2`, `type:spike` (time-boxed research), and
`needs-human` (needs physical device interaction or an owner decision).

Issue forms apply the `type:*` label; set the matching GitHub issue type (Feature or Task, as above) when
triaging, since issue forms in this repo can't set it.

Dependencies are recorded as GitHub **blocked by** relationships. Don't start an issue until all its
blockers are closed.

## Development loop

1. **Pick** the lowest *Loop order* issue with Status `Ready` in the
   [Dev loop view](https://github.com/orgs/eridanilabs/projects/10/views/3).
2. **Start:** set Status to `In Progress` and create a branch named `issue-<number>-<short-slug>`.
3. **Implement:** keep the change scoped to the issue. Add or update tests where applicable, and update
   any docs the change affects.
4. **Pull request:** open a PR whose body includes `Closes #<number>`, then set Status to `In Review`.
   CI must pass: the `bridge` check ([.github/workflows/bridge.yml](.github/workflows/bridge.yml): format,
   lint, typecheck, tests, build) is required on `main`.
5. **Merge:** squash-merge and delete the branch. Closing the issue moves it to `Done` automatically.
6. **Unblock:** move newly unblocked issues from `Todo` to `Ready`. Close a parent story or epic when all
   its children are closed.

### Issues that need a human

For `needs-human` issues, set Status to `Waiting on human` and post a comment with the exact steps
the owner needs to perform (and what to report back). Resume once they confirm.

## Commits

- Write commit messages in the imperative mood ("Add OTA endpoint"), with a body explaining *why* when
  it isn't obvious.
- Squash-merge commit titles should reference the issue, e.g. `Add OTA endpoint (#17)`.

## Tooling

Host toolchains are pinned with [mise](https://mise.jdx.dev/). See [docs/dev-setup.md](docs/dev-setup.md).

## Licensing and third-party content

- This repository is MIT-licensed (see [LICENSE](LICENSE)). By contributing you agree your contributions
  are licensed under it.
- Code derived from other projects (for example the xiaozhi-esp32 firmware fork) must keep its original
  license and copyright notices.
- **Do not commit** official *Adventure Time* / BMO artwork, screenshots, sound effects, voice clips, or
  voice clones. All face art and voices must be original. See the disclaimer in the [README](README.md).
- Never commit secrets (tokens, `.env` files, Wi-Fi credentials).
