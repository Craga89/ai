# session-pane

A Claude Code mod that opens a pane beside the chat with what is going on in the current session:

- the working directory (a link that opens a new [Warp](https://www.warp.dev) tab there via Warp's `warp://` URI scheme, with a **Split in Warp** button: it splits the focused pane to the right and moves the new pane there, and falls back to a new tab (with a toast saying why) if the split can't run) and branch (and the branch it is based on)
- **Summary**: a few sentences from Claude (the `haiku` model, through the session's own client) on the whole session: a bounded digest of every request you made, the outcomes reported, the files edited and the commands that changed something, plus the commits, uncommitted diff and stack state. A very long conversation is sampled (the first requests and the latest), not sent whole. It is written automatically at most once a day and kept; the Regenerate button writes a new one on demand
- **Changes**: stack totals (PRs, files, additions/deletions), uncommitted files, and the current PR's commit headlines
- **Stack**: every open PR in the current branch's stack, found by walking base/head branch names, so no `gh` extension is needed, listed with the top of the stack (the PR furthest from the trunk) first. Each row shows CI, review state and approvals, merge-queue position or auto-merge, unresolved threads, a link to its build and docs preview, failing checks (linked), conflicts or behind-base, and the latest deployment per environment with a link to its URL
- **Issues**: the GitHub issues each PR closes (its linked closing references), deduplicated across the stack
- **Comments**: unresolved review threads and recent conversation comments across the stack, each a link
- **Background**: subagents, shells and monitors still running, and **Schedules**: crons and wakeups that will wake the session (as of the end of the last turn; a subagent shows as soon as it starts)
- **Session**: cost so far and a Refresh button

It refreshes at session start, after each turn, after `gh` / `git` commands and every two minutes. `/session-pane` opens it. The terminal docks it beside the transcript in fullscreen from 110 columns and otherwise draws it above the prompt; unasked, it waits until the terminal is 144 columns wide.

## Requirements

- [`gh`](https://cli.github.com), logged in. Everything but deployments needs only this.
- Optional, for deployments: the [Buildkite CLI](https://github.com/buildkite/cli) (`bk`), logged in, and the `deploymentsPipeline` option set to the slug of the pipeline whose builds are your deployments (each build's branch is the PR's branch, the environment is read from `BUILDKITE_GITHUB_DEPLOYMENT_ENVIRONMENT`, and its URL from the build's `github_deployment_status:environment_url` meta-data, the keys Buildkite's GitHub deployments integration uses). Left empty, deployments are hidden.
- Optional, to cut noise: the `ignoreCommentMarkers` option, a comma-separated list of the hidden markers (`<!-- name -->`) that bots put at the top of their sticky comments. PR conversation comments carrying one are left out of the Comments section.

## Install

```
/plugin install session-pane --marketplace Craga89/ai
```

Set the option in `settings.json`:

```json
{
  "pluginConfigs": {
    "session-pane@craga89-ai": {
      "options": { "deploymentsPipeline": "my-deployments", "ignoreCommentMarkers": "risk-bot,docs-preview" }
    }
  }
}
```

## Split in Warp: permission and safety

The **Split in Warp** button drives Warp with macOS System Events: it sends `⌘D`, then types `cd '<folder>'` and presses Return. That needs Warp to be allowed under **System Settings → Privacy & Security → Accessibility** (on recent macOS, "Device Control and Data Access"), and a relaunch of Warp after enabling it. Before sending anything it checks that the permission is on and that Warp is the frontmost app; otherwise it opens a new tab instead.

Granting that permission to Warp lets *every* process started from Warp send keystrokes to other apps, not only this mod. If you would rather not, set the `warpOpenMode` option to `tab`: the button then only opens a new tab through Warp's URL scheme and never sends keystrokes.
