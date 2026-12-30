# status-band for OpenCode

The [status-band](../README.md) for [OpenCode](https://opencode.ai) 2.7 or later: one row along the bottom of the desktop window, or above the prompt in the terminal.

- model, tokens in the context window and percentage
- reasoning effort, when one is chosen
- the git worktree's name. In the desktop app, click it to open the app's own terminal in the session's folder
- 5-hour and 7-day Claude plan usage with reset times, and a note while you are on extra usage
- the pull request for the current branch, coloured by state. Click it, or run `/open-pr`, to open it in your browser

A narrow window or terminal cuts the row off at its right edge.

## Install

The pull request needs [`gh`](https://cli.github.com), logged in, on the machine the OpenCode server runs on. The rest works without it. Clone this repository, then add the folder to `plugins` in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [{ "package": "/path/to/ai/mods/status-band/opencode" }]
}
```

One entry loads every part. The desktop app asks you to approve the plugin the first time, and again whenever its files change. It asks for two capabilities: `server-rpc`, to read from the plugin's own server part, and `terminal`, to open one from the worktree's name.

## Plan usage

Usage shows for models that run through **Claude Agent**. Claude Code reports it with each reply and OpenCode passes it on, so the band never reads your login or calls Anthropic. That means:

- it is as fresh as the last Claude reply in OpenCode, and does not see what you use elsewhere until then
- it is empty until the first reply after installing, and a window disappears once it has reset, until the next reply
- the amount spent on extra usage is not available, only whether you are using it

## How it works

`src/server.ts` runs in the OpenCode server, reads everything and answers over an [RPC](https://opencode.ai/docs/build/plugins/rpc). `gui/band.ts` turns the answer into segments, which `gui/init.ts` draws in the desktop app and `src/tui.tsx` in the terminal.

The band refreshes after every step, when the model changes, after a `git` or `gh` command that may change the pull request, and every minute. GitHub is otherwise asked at most every two minutes. If the first read fails, as it can right after OpenCode reloads, the band tries again after 1, 2, 4, 8 and 16 seconds.

## Development

```bash
npm install --legacy-peer-deps
npm run typecheck
npm test
```
