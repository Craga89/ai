# ai

Personal [Claude Code](https://claude.com/claude-code) skills, shared in case they're useful to others.

## Skills

| Skill | What it does |
|---|---|
| [`disk-space-audit`](skills/disk-space-audit/SKILL.md) | Finds where disk space is going on a Mac and safely reclaims it: a top-down scan, common developer-machine hotspots, git worktree cleanup, and a hardware HEVC recipe for compressing huge screen recordings. |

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
