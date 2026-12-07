# Issue tracker: GitHub

Issues and specs for `nil-err/ledger` live as GitHub issues. Use the `gh` CLI for all operations.

> **Devbox note:** Prefer `/usr/bin/gh` over bare `gh` to avoid PATH wrappers or unintended proxy shims. For multi-line issue or PR bodies, prefer `--body-file <path>` over inline strings or shell heredocs.

## Conventions

- **Create an issue**: `/usr/bin/gh issue create --title "..." --body-file <path>`.
- **Read an issue**: `/usr/bin/gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `/usr/bin/gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `/usr/bin/gh issue create --parent <parent> ...`, or `/usr/bin/gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `/usr/bin/gh api --method POST repos/nil-err/ledger/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `/usr/bin/gh issue create --blocked-by <n>,<n> ...` or `/usr/bin/gh issue edit <child> --add-blocked-by <blocker>` (`gh` 2.94+). Older `gh`: `/usr/bin/gh api --method POST repos/nil-err/ledger/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`/usr/bin/gh api repos/nil-err/ledger/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `/usr/bin/gh api repos/nil-err/ledger/issues/<n> --jq .issue_dependencies_summary.blocked_by` (open blockers only; 0 means startable). `/usr/bin/gh issue view <n> --json blockedBy` also lists closed blockers, so filter it: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment on an issue**: `/usr/bin/gh issue comment <number> --body-file <path>`
- **Apply / remove labels**: `/usr/bin/gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: post the explanation with `/usr/bin/gh issue comment <number> --body-file <path>`, then `/usr/bin/gh issue close <number>`. On an already-closed issue, `gh issue close --comment` drops the comment and still exits 0.

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

File issues only into `nil-err/ledger`. Never file into `mattpocock/skills` (the repo these skills come from). Before the first `gh issue create` of a session, confirm the target with `/usr/bin/gh repo view --json nameWithOwner`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `/usr/bin/gh pr view <number>`, then `/usr/bin/gh pr view <number> --comments` (off a TTY, `--comments` prints only the comments, not the body), and `/usr/bin/gh pr diff <number>` for the diff.
- **List external PRs for triage**: `/usr/bin/gh api --paginate 'repos/nil-err/ledger/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `/usr/bin/gh pr comment`, `/usr/bin/gh pr edit --add-label`/`--remove-label`, `/usr/bin/gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `/usr/bin/gh pr view 42` and fall back to `/usr/bin/gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue in `nil-err/ledger`.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `/usr/bin/gh issue create --label wayfinder:map --body-file <path>`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: list the map's open sub-issues with no assignee and no open blocker, in map order; the first wins. `/usr/bin/gh api --paginate repos/nil-err/ledger/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`. Without sub-issues, read the children from the map's task list instead, and drop any with an assignee or an open issue in its `Blocked by` line.
- **Claim**: `/usr/bin/gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `/usr/bin/gh issue comment <n> --body-file <path>`, then `/usr/bin/gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
