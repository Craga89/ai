# ai

Personal [Claude Code](https://claude.com/claude-code) skills and mods, shared in case they're useful to others.

## Skills

| Skill | What it does |
|---|---|
| [`disk-space-audit`](skills/disk-space-audit/SKILL.md) | Finds where disk space is going on a Mac and safely reclaims it: a top-down scan, common developer-machine hotspots, git worktree cleanup, and a hardware HEVC recipe for compressing huge screen recordings. |

## Mods

| Mod | What it does |
|---|---|
| [`status-band`](mods/status-band/README.md) | A status row under the prompt: model, context, effort, worktree, 5h/7d/extra usage and the current branch's PR (clickable). Install with `/plugin install status-band --marketplace Craga89/ai`. |

## Installing a skill

Each skill is a folder containing a `SKILL.md`. Copy the folder into your personal skills directory and Claude Code picks it up:

```bash
git clone https://github.com/Craga89/ai.git
cp -R ai/skills/disk-space-audit ~/.claude/skills/
```

Or symlink it if you want to track updates with `git pull`:

```bash
ln -s "$PWD/ai/skills/disk-space-audit" ~/.claude/skills/disk-space-audit
```

## Licence

[MIT](LICENSE)
