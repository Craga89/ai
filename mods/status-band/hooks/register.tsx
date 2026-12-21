import { atom, read, update } from 'claude-code'
import type { Engine, Register } from 'claude-code'

import type { Extra, Limit, Pr, Snap } from '../types'

const snapAtom = atom({ plugin: 'status-band', key: 'snap' } as const, null, {
  shape: 'snap-2',
})

const PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
const TRUNK = new Set(['master', 'main'])
const PR_RELEVANT = /\b(gh\s+(pr|stack)|git\s+(push|checkout|switch|worktree|commit|merge))\b/

interface Shared {
  isRefreshing: boolean
  extra: Extra | null
  extraAt: number
  prUrl: string | null
}

// Warp's URI scheme: opens a new tab at a folder (warp://action/new_tab?path=<folder>).
const warpUrl = (folder: string): string => `warp://action/new_tab?path=${encodeURIComponent(folder).replace(/%2F/g, '/')}`

const compact = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}m` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`

const clock = (iso?: string, isDated = false): string => {
  if (!iso) return ''
  const d = new Date(iso)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return isDated ? `${d.toLocaleString('en-GB', { month: 'short', day: 'numeric' })}, ${hm}` : hm
}

// claude-sonnet-5-5 -> "Sonnet 5.5", claude-3-5-sonnet-20241022 -> "Sonnet 3.5",
// a "[1m]" suffix -> " (1M)". Anything unrecognised is shown as given.
const FAMILY = 'fable|opus|sonnet|haiku'
const friendly = (id: string): string => {
  const family = (f: string): string => f.charAt(0).toUpperCase() + f.slice(1)
  const version = (major: string, minor?: string): string => (minor && minor.length <= 2 ? `${major}.${minor}` : major)
  const newer = id.match(new RegExp(`(${FAMILY})-(\\d+)(?:-(\\d{1,2}))?(?!\\d)`))
  const older = id.match(new RegExp(`claude-(\\d+)(?:-(\\d{1,2}))?-(${FAMILY})`))
  const name = older
    ? `${family(older[3])} ${version(older[1], older[2])}`
    : newer
      ? `${family(newer[1])} ${version(newer[2], newer[3])}`
      : id
  return /\[1m\]/i.test(id) ? `${name} (1M)` : name
}

// The engine's own hint line carries a "PR #n" pill for a PR it tracked earlier
// (often merged or on another branch); this band shows the current branch's PR
// itself, so that pill is dropped from the hint text to avoid a second, stale PR.
const withoutEnginePr = (hint: string): string =>
  hint.replace(/PR #\d+\s*(?:·\s*)?/g, '').replace(/\s+/g, ' ').trim().replace(/\s*·$/, '')

const tone = (pct: number): string =>
  pct >= 90 ? 'error' : pct >= 70 ? 'warning' : pct >= 50 ? 'suggestion' : 'success'

// Everything is asked fresh on a trigger; only the OAuth usage call is
// throttled (5 minutes), since it is a network request to Anthropic.
async function refresh($: Engine, shared: Shared): Promise<void> {
  if (shared.isRefreshing) return
  shared.isRefreshing = true
  try {
    const cwd = await $.session.cwd()
    const [model, usage, effortSetting] = await Promise.all([
      $.session.model(),
      $.session.usage(),
      $.settings.read({ key: 'effortLevel' }),
    ])

    const marker = '/.claude/worktrees/'
    const at = cwd.indexOf(marker)
    const worktree = at >= 0 ? cwd.slice(at + marker.length).split('/')[0] : null

    let pr: Pr | null = null
    try {
      const head = await $.process.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env: { PATH } })
      const branch = head.stdout.trim()
      if (head.exitCode === 0 && branch && branch !== 'HEAD' && !TRUNK.has(branch)) {
        const found = await $.process.run(
          ['gh', 'pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,isDraft,url'],
          { cwd, env: { PATH }, timeoutMs: 20000 },
        )
        if (found.exitCode === 0) pr = (JSON.parse(found.stdout) as Pr[])[0] ?? null
      }
    } catch {
      // gh missing or offline: show no PR rather than a stale one
    }
    shared.prUrl = pr?.url ?? null

    const now = await $.clock.now()
    if (now - shared.extraAt > 300_000) {
      shared.extraAt = now
      try {
        const auth = await $.session.authorize()
        if (auth) {
          const res = await $.http.fetch('https://api.anthropic.com/api/oauth/usage', {
            auth: auth.handle,
            headers: { 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
          })
          const body = res.ok ? JSON.parse(res.text) : null
          const x = body?.extra_usage
          shared.extra = x?.is_enabled
            ? { used: (x.used_credits ?? 0) / 100, limit: (x.monthly_limit ?? 0) / 100, pct: Math.round(x.utilization ?? 0) }
            : null
        }
      } catch {
        // keep the last extra-usage reading
      }
    }

    const limits: Limit[] = usage.rateLimits.map(l => ({ kind: l.kind, pct: Math.round(l.percentUsed), resetsAt: l.resetsAt }))
    const snap: Snap = {
      model,
      tokens: usage.context.tokens ?? 0,
      window: usage.context.window,
      percent: Math.round(usage.context.percent ?? 0),
      effort: typeof effortSetting === 'string' ? effortSetting : 'medium',
      worktree,
      cwd,
      limits,
      extra: shared.extra,
      pr,
    }
    await update($, snapAtom, () => snap)
  } catch {
    // leave the band as it was
  } finally {
    shared.isRefreshing = false
  }
}

export const register: Register = on => {
  const shared: Shared = { isRefreshing: false, extra: null, extraAt: 0, prUrl: null }

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'open-pr', description: "Open the current branch's pull request" })
    void refresh($, shared)
    $.clock.every(60_000, () => void refresh($, shared))

    return next(e)
  })

  on('command.run', { command: 'open-pr' }, async $ => {
    await refresh($, shared)
    if (!shared.prUrl) return { text: 'No pull request found for the current branch.' }
    await $.process.run(['open', shared.prUrl])

    return { text: shared.prUrl }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (PR_RELEVANT.test(e.command)) void refresh($, shared)

    return ran
  })

  on('turn.complete', ($, e, next) => {
    void refresh($, shared)

    return next(e)
  })

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const snap = await read($, snapAtom)
    if (snap === null) return next(e)

    const { Box, Text, Link } = $.ui.resolve(e)
    const hint = withoutEnginePr(e.props.hint)
    const window5 = snap.limits.find(l => l.kind === 'five_hour')
    const window7 = snap.limits.find(l => l.kind === 'seven_day')
    const prColor = snap.pr?.isDraft ? 'inactive' : snap.pr?.state === 'MERGED' ? 'merged' : snap.pr?.state === 'CLOSED' ? 'error' : 'success'

    // Every segment is a non-shrinking Box holding its own leading separator, so
    // a narrow terminal clips the row at its right edge instead of breaking a
    // segment across lines ("1.0" / "m"). Only the engine's hint text, below,
    // gives way: it truncates with an ellipsis.
    //
    // The band is the first row and the engine's own hint text (agents, shells,
    // `esc to interrupt`) sits on a second row beneath it.
    return (
      <Box flexDirection="column">
        <Box overflow="hidden">
        <Box flexShrink={0}>
          <Text color="claude">{friendly(snap.model)}</Text>
          <Text dimColor> | </Text>
          <Text color="warning">{compact(snap.tokens)}/{compact(snap.window)}</Text>
          <Text dimColor> (</Text>
          <Text color={tone(snap.percent)}>{snap.percent}%</Text>
          <Text dimColor>)</Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor> | </Text>
          <Text>effort: {snap.effort}</Text>
        </Box>
        {snap.worktree ? (
          <Box flexShrink={0}>
            <Text dimColor> | </Text>
            <Link href={warpUrl(snap.cwd)}>
              <Text color="suggestion">wt: {snap.worktree}</Text>
            </Link>
          </Box>
        ) : null}
        {window5 ? (
          <Box flexShrink={0}>
            <Text dimColor> | </Text>
            <Text>5h <Text color={tone(window5.pct)}>{window5.pct}%</Text> <Text dimColor>@{clock(window5.resetsAt)}</Text></Text>
          </Box>
        ) : null}
        {window7 ? (
          <Box flexShrink={0}>
            <Text dimColor> | </Text>
            <Text>7d <Text color={tone(window7.pct)}>{window7.pct}%</Text> <Text dimColor>@{clock(window7.resetsAt, true)}</Text></Text>
          </Box>
        ) : null}
        {snap.extra ? (
          <Box flexShrink={0}>
            <Text dimColor> | </Text>
            <Text>extra <Text color={tone(snap.extra.pct)}>${snap.extra.used.toFixed(2)}/${snap.extra.limit.toFixed(2)}</Text></Text>
          </Box>
        ) : null}
        {snap.pr ? (
          <Box flexShrink={0}>
            <Text dimColor> | </Text>
            <Link href={snap.pr.url}>
              <Text color={prColor}>PR #{snap.pr.number} {snap.pr.isDraft && snap.pr.state === 'OPEN' ? 'draft' : snap.pr.state.toLowerCase()}</Text>
            </Link>
          </Box>
        ) : null}
        </Box>
        {hint ? <Text dimColor wrap="truncate-end">{hint}</Text> : null}
      </Box>
    )
  })
}
