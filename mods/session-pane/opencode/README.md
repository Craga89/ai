# session-pane for OpenCode

The [session-pane](../README.md) for [OpenCode](https://opencode.ai) 2.7 or later, in the desktop app and in the terminal. It shows the same sections: folder and branch, summary, changes, PR stack with CI, builds and deployments, issues, comments, background work, schedules and cost.

`/session-pane` opens and closes it in both. In the desktop app, **Open in Terminal** shows the app's own terminal for the session, starting one if there is none. In the terminal version, while the pane has focus: `r` refresh, `s` new summary, `m` show or hide merged PRs, `w` Warp, `f` full screen. PRs, builds, issues and comments open in your browser when clicked.

## Install

It needs [`gh`](https://cli.github.com), logged in, on the machine the OpenCode server runs on. Clone this repository, then add the folder to `plugins` in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/ai/mods/session-pane/opencode",
      "options": {
        "deploymentsPipeline": "my-deployments",
        "ignoreCommentMarkers": "risk-bot,docs-preview",
        "summaryModel": "anthropic/claude-haiku-4-5"
      }
    }
  ]
}
```

One entry loads every part. The desktop app asks you to approve the plugin the first time, and again whenever its files change.

## Options

All are optional.

| Option | What it does |
|---|---|
| `deploymentsPipeline` | Slug of the Buildkite pipeline whose builds are your deployments. Needs `bk`, logged in. Without it, deployments are hidden |
| `ignoreCommentMarkers` | Comma-separated hidden markers (`<!-- name -->`) of bot comments to leave out |
| `summaryModel` | `provider/model` that writes the summary. Without it, the session's own model does, so a small, cheap model is worth setting |
| `warpOpenMode` | Terminal version only: `split` (default) or `tab`. See [Split in Warp](../README.md#split-in-warp-hammerspoon-setup-and-safety) |

## How it works

- `src/server.ts` runs in the OpenCode server and does all the reading: `git`, `gh`, `bk`, the session's messages and its automations. It answers over an [RPC](https://opencode.ai/docs/build/plugins/rpc) and says when something changed.
- `gui/model.ts` turns that into sections and lines. Both renderers draw those lines, so wording and order live in one place.
- `gui/init.ts` draws them in the desktop app and `src/tui.tsx` in the terminal. The desktop part asks for two capabilities: `server-rpc`, to read from the server part, and `terminal`, for the Open in Terminal button.

A session is read when its pane opens, when a turn ends, after a `git` or `gh` command, and every two minutes while the pane is open. A summary is written unasked at most once a day per session; it sends a digest of the session (requests, final replies, file names, notable commands, commit titles) to the model above and to nowhere else.

## Development

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
```
