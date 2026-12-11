# Instructions for AI Agents

## Feature workflow

<!-- This section is identical in every Potat repo. Copy any edit to all of them. -->

Follow this only when I ask for the feature workflow. Keep everything you write short,
and lead with the answer or the decision needed.

### Repos

| Repo | GitHub | Holds |
| - | - | - |
| potatbotat | `RyanPotat/potatbotat` | the bot |
| potat-api | `Potat-Industries/potat-api` | Go API |
| potat-site | `Potat-Industries/potat-site` | website |
| eval-server | `Potat-Industries/eval-server` | sandboxed eval |
| potat-streamer | `Potat-Industries/potat-streamer` | streamer |

Repos sit side by side as `../<repo>`. Identify one by the remote whose URL matches the
table, and use that remote's default branch as the base; not every repo uses `main`.
Each repo's own `AGENTS.md`, commitlint config, PR template and CI workflows set its
rules and checks.

### Steps

1. Plan: read every repo the feature touches or depends on, ask what the code can't
   answer, then give me a one-minute outline: design, affected repos, areas touched,
   anything I might disagree with. Also ask how many review rounds I want: 5 by
   default, 0 to skip review. Don't build until I approve the outline.
2. Build: one worktree per affected repo at `../.worktrees/<repo>/<branch>`, never in
   a main checkout. Every check the repo's CI runs must pass locally before review
   and again before Ship; if one already fails on the base branch, tell me instead
   of fixing it. Nothing is pushed or posted until Ship.
3. Review (up to the number of rounds I chose): each round, a fresh subagent with no
   chat context gets only the worktree paths, base branches and outline, and reviews
   the full diff across all repos. Findings carry repo, file, line and severity.
   Medium or above must name what breaks and when; anything else is Low.
   - Fix Medium+ findings and unnecessary code comments. Defer Low findings, and
     subjective ones of any severity.
   - Reject a finding only if a second blind subagent also finds it false.
   - Stop when a round finds no new Medium+ issue.
4. Ship: open a PR per affected repo, linking the related PRs and their merge order.
   Post deferred Medium+ items as inline comments,
   `[Automated] Severity: <level> - <description>`, then a final `[Automated]`
   comment with rounds, fixes and every deferred item. If Medium+ issues remain after
   the last round, open the PRs as drafts.
5. Clean up: remove a feature's worktrees once its PRs are merged or closed. At Plan,
   also remove any other worktree under `../.worktrees/` whose PR is merged or
   closed, and leave any that holds uncommitted or unpushed work.
