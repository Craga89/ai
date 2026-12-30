# status-band

Also available [for OpenCode](opencode/README.md), desktop and terminal.

A Claude Code mod that draws one status row in the hint line under the prompt, in place of a `statusLine` shell script:

- model (friendly name, e.g. `Sonnet 5.5`), tokens used / context window and percentage
- reasoning effort and the git worktree name (when in `.claude/worktrees/`)
- 5-hour and 7-day usage with reset times, and extra-usage spend
- the pull request for the current branch (via `gh`), coloured by state and clickable

It refreshes at session start, at the end of each turn, after `gh` / `git push`-style Bash commands, and every 60 seconds. The engine's own hint text (`esc to interrupt`, etc.) is kept as dim text at the end of the row; the clickable pills that normally sit beside it are replaced while the band is showing.

## Requirements

- [`gh`](https://cli.github.com) installed and logged in (for the PR segment; the rest works without it)
- Extra usage comes from Anthropic's usage endpoint, called through the session's own credential at most every 5 minutes. The mod never reads your token.

## Install

```
/plugin install status-band --marketplace Craga89/ai
```

`/open-pr` opens the current branch's PR in your browser.
