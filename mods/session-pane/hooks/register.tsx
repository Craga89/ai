import { atom, read, update } from 'claude-code'
import type { Engine, Register, SessionMessage } from 'claude-code'

import type { Cron, Data, Deploy, Issue, Link, Note, StackPr, Task, Thread, Work } from '../types'

const PANE = 'session'
const dataAtom = atom({ plugin: 'session-pane', key: 'data' } as const, null, {
  shape: 'data-4',
})

const workAtom = atom({ plugin: 'session-pane', key: 'work' } as const, { tasks: [], crons: [], at: 0 }, {
  shape: 'work-1',
})

const summaryAtom = atom({ plugin: 'session-pane', key: 'summary' } as const, { text: null, at: 0, isBusy: false, error: null }, {
  shape: 'summary-1',
})

const DAY_MS = 24 * 60 * 60 * 1000
const SUMMARY_SYSTEM =
  "You write the short status summary at the top of a developer's coding-session sidebar. " +
  'You are given the whole session: every request the developer made, the outcomes the assistant reported, the files edited, notable commands, and the current git and pull request state. ' +
  'Plain English, no markdown, no bullet points, no headings: three to five short sentences, about 100 words at most. ' +
  'Say what the session set out to do and what changed or was decided across all of it, not just the latest step, then where things stand and anything left open. ' +
  'Use only the facts you are given; never invent files, causes or results.'

const prefsAtom = atom({ plugin: 'session-pane', key: 'prefs' } as const, { showMerged: true }, {
  shape: 'prefs-1',
})

const PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
const PR_RELEVANT = /\b(gh\s+(pr|stack)|git\s+(push|checkout|switch|worktree|commit|merge|rebase))\b/
const SAFE_NAME = /^[\w.-]+$/

interface Shared {
  isRefreshing: boolean
  isSummarising: boolean
  warpMode: string
  pipeline: string
  ignore: string[]
}

interface Row {
  number: number
  state: string
  title: string
  url: string
  draft: boolean
  head: string
  base: string
}

// Runs a command and answers its stdout, or null when it fails to start or exits non-zero.
async function out($: Engine, cwd: string, argv: string[]): Promise<string | null> {
  try {
    const r = await $.process.run(argv, { cwd, env: { PATH }, timeoutMs: 30000 })
    return r.exitCode === 0 ? r.stdout : null
  } catch {
    return null
  }
}

// The first readable line of a comment body. Bots open their sticky comments with a
// hidden HTML marker ("<!-- some-bot -->"), then a markdown heading and
// emoji shortcodes; those are dropped so the line says what the comment is about.
// Cuts a line to `width` cells with an ellipsis; the pane clips its own lines because a
// Link around a Text does not truncate.
const clip = (text: string, width: number): string =>
  text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text

// Cuts a line from its left, keeping the end: a path is read from the right.
const clipStart = (text: string, width: number): string =>
  text.length > width ? `…${text.slice(text.length - Math.max(1, width - 1))}` : text

// Warp's URI scheme: opens a new tab at a folder (warp://action/new_tab?path=<folder>).
const warpUrl = (folder: string): string => `warp://action/new_tab?path=${encodeURIComponent(folder).replace(/%2F/g, '/')}`

const firstLine = (text: string): string =>
  (
    text
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/(^|\s):[a-z][a-z0-9_+-]*:(?=\s|$)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .split('\n')
      .map(l => l.replace(/^[#>\s*-]+/, '').trim())
      .find(Boolean) ?? ''
  ).slice(0, 160)

// The always-works path: a new Warp tab at the folder, through Warp's URI scheme.
async function openWarpTab($: Engine, folder: string): Promise<void> {
  try {
    await $.process.run(['open', warpUrl(folder)])
  } catch {
    // nothing more to try
  }
}

// "Split in Warp": ask Hammerspoon (which has the Accessibility permission, so Warp does not need
// it) to split the focused Warp pane and cd the new pane to the folder, through the warp-split URL
// handler in hammerspoon/warp-split.lua. If Hammerspoon is not running, the handler is not
// installed (it leaves a marker file when it loads) or the request fails, open a new Warp tab
// instead and say why. Hammerspoon itself falls back to a new tab when Warp is not frontmost.
async function openInWarp($: Engine, folder: string, mode: string): Promise<void> {
  if (mode !== 'split') {
    await openWarpTab($, folder)
    $.ui.toast('Opened a new Warp tab.')
    return
  }
  let why = 'the split did not run'
  try {
    const ready = await $.process.run(
      ['sh', '-c', 'pgrep -x Hammerspoon >/dev/null && test -f "$HOME/.hammerspoon/warp-split.ready"'],
      { timeoutMs: 5000 },
    )
    if (ready.exitCode !== 0) {
      why = 'Hammerspoon is not running, or its warp-split handler is not installed'
    } else {
      const url = `hammerspoon://warp-split?path=${encodeURIComponent(folder).replace(/%2F/g, '/')}`
      const sent = await $.process.run(['open', '-g', url], { timeoutMs: 5000 })
      if (sent.exitCode === 0) {
        $.ui.toast('Asked Hammerspoon to split a Warp pane in the worktree.')
        return
      }
      why = firstLine(sent.stderr) || 'Hammerspoon did not accept the request'
    }
  } catch (error) {
    why = error instanceof Error ? error.message : String(error)
  }
  await openWarpTab($, folder)
  $.ui.toast(`Could not split a pane (${clip(why, 90)}): opened a new Warp tab instead.`)
}

const NOISE = /<(system-reminder|task-notification|local-command-[a-z]+|command-[a-z]+)\b[\s\S]*?<\/\1>/g
const NOTABLE = /\b(git\s+(commit|push|merge|rebase|revert)|gh\s+(pr|issue|stack|release)|bk\s+(build|job)|terraform\s+(apply|destroy)|docker\s+(build|push)|pnpm\s+(publish|i\b|install))/
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// A bounded digest of the whole conversation for the summary: all of the developer's requests
// (the first few and the latest when there are very many), the outcomes the assistant reported,
// the files it edited and the commands that changed something. A long session is sampled, not
// sent whole, so the call stays small however long the conversation is.
function digest(messages: readonly SessionMessage[]): { text: string; requests: number } {
  const asks: string[] = []
  const outcomes: string[] = []
  const files = new Set<string>()
  const commands: string[] = []
  let lastReply = ''
  let toolCalls = 0

  for (const m of messages) {
    if (m.role === 'user') {
      const ask = m.text.replace(NOISE, '').replace(/\s+/g, ' ').trim()
      if (ask) asks.push(clip(ask, 300))
      continue
    }
    if (m.text.trim()) lastReply = m.text
    for (const line of m.text.split('\n')) {
      if (/^result:/i.test(line.trim())) outcomes.push(clip(line.trim(), 260))
    }
    for (const t of m.toolUses) {
      toolCalls += 1
      const input = t.input as Record<string, unknown>
      if (EDIT_TOOLS.has(t.tool) && typeof input.file_path === 'string') {
        files.add(input.file_path.replace(/^\/(?:Users|home)\/[^/]+/, '~'))
      }
      if (t.tool === 'Bash' && typeof input.command === 'string' && NOTABLE.test(input.command)) {
        commands.push(clip((input.command.split('\n')[0] ?? '').trim(), 140))
      }
    }
  }

  const requests = asks.length > 65 ? [...asks.slice(0, 5), `(… ${asks.length - 65} more requests omitted …)`, ...asks.slice(-60)] : asks
  const reported = outcomes.length > 0 ? outcomes.slice(-40) : lastReply ? [clip(lastReply.replace(/\s+/g, ' ').trim(), 600)] : []
  const text = [
    `The developer's requests, in order:\n${requests.map(r => `- ${r}`).join('\n') || '(none)'}`,
    `Outcomes the assistant reported:\n${reported.map(r => `- ${r}`).join('\n') || '(none)'}`,
    `Files edited (${files.size}):\n${[...files].slice(0, 50).join('\n') || '(none)'}`,
    `Commands that changed something:\n${commands.slice(-25).map(c => `- ${c}`).join('\n') || '(none)'}`,
    `${toolCalls} tool calls in the session.`,
  ]
    .join('\n\n')
    .slice(0, 30000)

  return { text, requests: asks.length }
}

// What changed in this session, written by Claude: a digest of the whole conversation, the commits
// since the session began, the uncommitted diff and the stack's state go in as facts, a few
// sentences come out. It is
// generated automatically at most once a day (the summary is kept with its timestamp) and
// again whenever the Regenerate button asks.
async function summarise($: Engine, shared: Shared, isForced: boolean): Promise<void> {
  if (shared.isSummarising) return
  const now = await $.clock.now()
  const previous = await read($, summaryAtom)
  if (!isForced && previous.at > 0 && now - previous.at < DAY_MS) return
  const data = await read($, dataAtom)
  if (data === null) return

  shared.isSummarising = true
  await update($, summaryAtom, s => ({ ...s, isBusy: true, error: null }))
  try {
    const cwd = await $.session.cwd()
    const since = new Date((await $.session.usage()).startedAt).toISOString()
    const commits = ((await out($, cwd, ['git', 'log', `--since=${since}`, '--format=%h %s', '-n', '30'])) ?? '').trim()
    const diffStat = ((await out($, cwd, ['git', 'diff', '--stat', 'HEAD'])) ?? '').trim()
    const conversation = digest(await $.session.messages())
    if (conversation.requests === 0 && !commits && data.uncommitted === 0) {
      await update($, summaryAtom, () => ({ text: 'Nothing has changed in this session yet.', at: 0, isBusy: false, error: null }))
      return
    }

    const stackFacts = data.stack
      .map(p => `#${p.number} ${p.title} (${p.state === 'OPEN' ? '' : `${p.state.toLowerCase()}, `}${p.isDraft ? 'draft, ' : ''}CI ${p.ci}, ${p.approvals} approvals, ${p.threads.length} unresolved threads, +${p.additions} -${p.deletions}${p.isCurrent ? ', current' : ''})`)
      .join('\n')
    const facts = [
      conversation.text,
      `Branch: ${data.branch ?? 'unknown'}${data.base ? ` (based on ${data.base})` : ''}`,
      `Commits made since the session started:\n${commits || '(none)'}`,
      `Uncommitted changes (${data.uncommitted} files):\n${diffStat || '(none)'}`,
      `Open pull requests in the stack:\n${stackFacts || '(none)'}`,
    ]
      .join('\n\n')
      .slice(0, 36000)

    const reply = await $.model.complete({ model: 'haiku', system: SUMMARY_SYSTEM, prompt: facts, maxTokens: 500, effort: 'low' })
    await update($, summaryAtom, () =>
      reply.isAnswered
        ? { text: reply.text.trim(), at: now, isBusy: false, error: null }
        : { text: previous.text, at: previous.at, isBusy: false, error: `Could not write a summary (${reply.reason}).` },
    )
  } catch (error) {
    await update($, summaryAtom, s => ({ ...s, isBusy: false, error: `Summary failed: ${error instanceof Error ? error.message : String(error)}` }))
  } finally {
    shared.isSummarising = false
  }
}

const FIELDS =
  'reviewDecision isDraft additions deletions changedFiles mergeStateStatus ' +
  'closingIssuesReferences(first:5){nodes{number title url state}} ' +
  'isInMergeQueue mergeQueueEntry{position state} autoMergeRequest{mergeMethod} ' +
  'latestOpinionatedReviews(first:20){nodes{state}} ' +
  'commits(last:8){nodes{commit{messageHeadline}}} ' +
  'head:commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:60){nodes{__typename ... on CheckRun{name conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}} ' +
  'reviewThreads(first:50){nodes{isResolved isOutdated path line comments(first:1){nodes{author{login} body url}}}} ' +
  'comments(last:10){totalCount nodes{author{login} body url}}'

// Everything is asked fresh on a trigger. The stack is found from the open PRs'
// head/base branch names, so it needs no extension: walk down from the current
// branch's PR to the trunk, then up through every PR based on it.
async function refresh($: Engine, shared: Shared): Promise<void> {
  if (shared.isRefreshing) return
  shared.isRefreshing = true
  const at = await $.clock.now()
  try {
    const cwd = await $.session.cwd()
    const costUsd = (await $.session.usage()).cost?.usd ?? null
    const branch = (await out($, cwd, ['git', 'rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? null
    const uncommitted = ((await out($, cwd, ['git', 'status', '--porcelain'])) ?? '').split('\n').filter(Boolean).length
    const empty: Data = { repo: null, cwd, branch, base: null, stack: [], uncommitted, costUsd, at, error: null }

    const repoInfo = await out($, cwd, ['gh', 'repo', 'view', '--json', 'nameWithOwner'])
    const repo = repoInfo ? (JSON.parse(repoInfo) as { nameWithOwner: string }).nameWithOwner : null
    const [owner, name] = repo?.split('/') ?? []
    if (!repo || !owner || !name || !SAFE_NAME.test(owner) || !SAFE_NAME.test(name) || !branch) {
      await update($, dataAtom, () => ({ ...empty, error: repo ? null : 'No GitHub repository found for this directory.' }))
      return
    }

    // The newest pull request whose head is this branch, open or merged. GitHub ignores the head
    // filter when nothing matches and lists unrelated PRs, so the rows are checked against the branch.
    const headRows = await out($, cwd, [
      'gh', 'api', `repos/${repo}/pulls?state=all&head=${owner}:${encodeURIComponent(branch)}&per_page=5`,
      '--jq',
      '.[] | {number, title, url: .html_url, draft, head: .head.ref, base: .base.ref, state: (if .merged_at != null then "MERGED" elif .state == "open" then "OPEN" else "CLOSED" end)} | @json',
    ])
    if (headRows === null) {
      await update($, dataAtom, d => ({ ...(d ?? empty), at, error: 'Could not look up the pull request (is gh logged in?).' }))
      return
    }
    const found = headRows.split('\n').filter(Boolean).map(l => JSON.parse(l) as Row).filter(r => r.head === branch)
    const current = found.find(r => r.state === 'OPEN') ?? found[0]
    let chain: Row[] = []

    // GitHub's native stack lists every PR in it, merged ones too, in order from the trunk up.
    if (current) {
      const stackRaw = await out($, cwd, [
        'gh', 'api', 'graphql', '-f',
        `query=query{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${current.number}){stack{entries(first:50){nodes{position pullRequest{number title url isDraft state merged headRefName baseRefName}}}}}}}`,
      ])
      let entries: { position: number; pullRequest: any }[] = []
      try {
        entries = stackRaw ? (JSON.parse(stackRaw)?.data?.repository?.pullRequest?.stack?.entries?.nodes ?? []) : []
      } catch {
        entries = []
      }
      chain = [...entries]
        .sort((x, y) => x.position - y.position)
        .map(e => ({
          number: e.pullRequest.number as number,
          title: e.pullRequest.title as string,
          url: e.pullRequest.url as string,
          draft: e.pullRequest.isDraft as boolean,
          head: e.pullRequest.headRefName as string,
          base: e.pullRequest.baseRefName as string,
          state: e.pullRequest.merged ? 'MERGED' : (e.pullRequest.state as string),
        }))
    }

    // No native stack: walk the open PRs' base and head branch names instead (merged layers are
    // not linked that way, so they can only appear through the native stack).
    if (chain.length === 0 && current?.state === 'OPEN') {
      const listing = await out($, cwd, [
        'gh', 'api', '--paginate', `repos/${repo}/pulls?state=open&per_page=100`,
        '--jq', '.[] | {number, title, url: .html_url, draft, head: .head.ref, base: .base.ref, state: "OPEN"} | @json',
      ])
      const rows = (listing ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as Row)
      const byHead = new Map(rows.map(r => [r.head, r]))
      const byBase = new Map<string, Row[]>()
      for (const r of rows) byBase.set(r.base, [...(byBase.get(r.base) ?? []), r])

      const start = byHead.get(branch) ?? current
      const down: Row[] = [start]
      while (down.length < 20) {
        const parent = byHead.get(down[0]!.base)
        if (!parent || down.includes(parent)) break
        down.unshift(parent)
      }
      const up: Row[] = []
      const seen = new Set([start.head])
      const queue = [start.head]
      while (queue.length > 0 && up.length < 12) {
        const head = queue.shift()!
        for (const child of [...(byBase.get(head) ?? [])].sort((x, y) => x.number - y.number)) {
          if (seen.has(child.head)) continue
          seen.add(child.head)
          up.push(child)
          queue.push(child.head)
        }
      }
      chain = [...down, ...up]
    }
    if (chain.length === 0 && current) chain = [current]

    if (chain.length === 0) {
      await update($, dataAtom, () => ({ ...empty, repo }))
      void summarise($, shared, false)
      return
    }

    const query = `query{repository(owner:"${owner}",name:"${name}"){${chain
      .map(r => `p${r.number}:pullRequest(number:${r.number}){${FIELDS}}`)
      .join(' ')}}}`
    const raw = await out($, cwd, ['gh', 'api', 'graphql', '-f', `query=${query}`])
    const repository = raw ? (JSON.parse(raw) as { data: { repository: Record<string, any> } }).data.repository : {}

    // Deployments: builds of the deployments pipeline whose branch is a stack PR's
    // branch; the environment rides in the build's env. One call for the whole stack.
    const deploysByBranch = new Map<string, Deploy[]>()
    if (shared.pipeline && SAFE_NAME.test(shared.pipeline)) {
      const bkRaw = await out($, cwd, [
        'bk', 'build', 'list', '--pipeline', shared.pipeline,
        '--branch', chain.map(r => r.head).join(','), '--limit', '40', '--json',
      ])
      const builds = bkRaw ? (JSON.parse(bkRaw) as any[]) : []
      for (const b of builds) {
        const env = (b.env?.BUILDKITE_GITHUB_DEPLOYMENT_ENVIRONMENT as string | undefined) ?? 'deploy'
        const list = deploysByBranch.get(b.branch as string) ?? []
        if (list.some(d => d.env === env)) continue // newest first: keep the latest per environment
        list.push({
          env,
          state: b.state as string,
          number: b.number as number,
          url: b.web_url as string,
          envUrl: (b.meta_data?.['github_deployment_status:environment_url'] as string | undefined) ?? null,
        })
        deploysByBranch.set(b.branch as string, list)
      }
    }

    // `chain` runs from the trunk up; the pane lists the top of the stack first.
    const stack: StackPr[] = chain.map(row => {
      const pr = repository[`p${row.number}`] as any
      const commits = (pr?.commits?.nodes ?? []) as { commit: { messageHeadline: string } }[]
      const rolled = pr?.head?.nodes?.[0]?.commit?.statusCheckRollup as { state: string; contexts: { nodes: any[] } } | null | undefined
      const rollup = rolled?.state
      const contexts = rolled?.contexts?.nodes ?? []
      const buildCtx = contexts.find(c => c.__typename === 'StatusContext' && /^https:\/\/buildkite\.com\//.test(c.targetUrl ?? ''))
      const previewCtx = contexts.find(c => c.__typename === 'StatusContext' && /preview/i.test(c.targetUrl ?? ''))
      const failing: Link[] = contexts
        .filter(c => c.__typename === 'CheckRun' && ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(c.conclusion))
        .slice(0, 5)
        .map(c => ({ name: c.name as string, url: (c.detailsUrl as string | null) ?? row.url }))
      const threads: Thread[] = ((pr?.reviewThreads?.nodes ?? []) as any[])
        .filter(t => !t.isResolved && !t.isOutdated)
        .map(t => ({
          path: t.path as string,
          line: (t.line as number | null) ?? null,
          author: t.comments.nodes[0]?.author?.login ?? 'unknown',
          text: firstLine(t.comments.nodes[0]?.body ?? ''),
          url: t.comments.nodes[0]?.url ?? row.url,
        }))
      // Bot-managed sticky comments open with a hidden marker ("<!-- name -->"); any listed
      // in the ignoreCommentMarkers option is left out.
      const notes: Note[] = ((pr?.comments?.nodes ?? []) as any[])
        .filter(n => !shared.ignore.some(m => String(n.body ?? '').includes(`<!-- ${m}`)))
        .map(n => ({
        author: n.author?.login ?? 'unknown',
        text: firstLine(n.body ?? ''),
        url: n.url ?? row.url,
      }))
      // Merged and closed PRs keep their size and linked issues; what only matters while a PR is
      // open (CI, review, threads, comments, queue, conflicts, builds) is left empty for them.
      const isOpen = row.state === 'OPEN'
      return {
        number: row.number,
        state: row.state,
        title: row.title,
        url: row.url,
        branch: row.head,
        isDraft: row.draft,
        isCurrent: row.head === branch,
        ci: rollup === 'SUCCESS' ? 'success' : rollup === 'FAILURE' || rollup === 'ERROR' ? 'failure' : rollup ? 'pending' : 'none',
        review: isOpen ? ((pr?.reviewDecision as string | null) ?? null) : null,
        additions: pr?.additions ?? 0,
        deletions: pr?.deletions ?? 0,
        files: pr?.changedFiles ?? 0,
        commits: commits.map(c => c.commit.messageHeadline),
        threads: isOpen ? threads : [],
        notes: isOpen ? notes : [],
        noteCount: pr?.comments?.totalCount ?? 0,
        build: isOpen && buildCtx
          ? { state: buildCtx.state as string, number: Number(/builds\/(\d+)/.exec(buildCtx.targetUrl)?.[1]) || null, url: buildCtx.targetUrl as string }
          : null,
        failing: isOpen ? failing : [],
        deploys: isOpen ? (deploysByBranch.get(row.head) ?? []) : [],
        preview: isOpen ? ((previewCtx?.targetUrl as string | undefined) ?? null) : null,
        approvals: isOpen ? ((pr?.latestOpinionatedReviews?.nodes ?? []) as { state: string }[]).filter(r => r.state === 'APPROVED').length : 0,
        queue: !isOpen
          ? null
          : pr?.mergeQueueEntry
          ? `queued #${pr.mergeQueueEntry.position} (${String(pr.mergeQueueEntry.state).toLowerCase().replace(/_/g, ' ')})`
          : pr?.autoMergeRequest
            ? `auto-merge on (${String(pr.autoMergeRequest.mergeMethod).toLowerCase()})`
            : null,
        issues: ((pr?.closingIssuesReferences?.nodes ?? []) as Issue[]).map(i => ({ number: i.number, title: i.title, url: i.url, state: i.state })),
        merge: !isOpen ? null : pr?.mergeStateStatus === 'DIRTY' ? 'conflicts' : pr?.mergeStateStatus === 'BEHIND' ? 'behind base' : null,
      }
    }).reverse()

    await update($, dataAtom, () => ({ ...empty, repo, base: current?.base ?? null, stack }))
    void summarise($, shared, false)
  } catch (error) {
    await update($, dataAtom, d => ({
      repo: d?.repo ?? null, cwd: d?.cwd ?? null, branch: d?.branch ?? null, base: d?.base ?? null, stack: d?.stack ?? [],
      uncommitted: d?.uncommitted ?? 0, costUsd: d?.costUsd ?? null, at,
      error: `Refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    }))
  } finally {
    shared.isRefreshing = false
  }
}

const ciMark = { success: '✓', failure: '✗', pending: '●', none: '–' } as const
const ciColor = { success: 'success', failure: 'error', pending: 'warning', none: 'inactive' } as const
const stateMark = (state: string): keyof typeof ciMark =>
  ['SUCCESS', 'passed'].includes(state) ? 'success'
    : ['FAILURE', 'ERROR', 'failed', 'canceled', 'timed_out'].includes(state) ? 'failure'
      : 'pending'
const reviewText = (r: string | null): string =>
  r === 'APPROVED' ? 'approved' : r === 'CHANGES_REQUESTED' ? 'changes requested' : r === 'REVIEW_REQUIRED' ? 'review needed' : 'no review'

export const register: Register = (on, options) => {
  const shared: Shared = {
    isRefreshing: false,
    isSummarising: false,
    warpMode: options.warpOpenMode === 'tab' ? 'tab' : 'split',
    pipeline: typeof options.deploymentsPipeline === 'string' ? options.deploymentsPipeline : '',
    ignore: (typeof options.ignoreCommentMarkers === 'string' ? options.ignoreCommentMarkers : '')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean),
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'session-pane', description: 'Open the session pane: changes, PR stack and PR comments' })
    void $.ui.open({ id: PANE, title: 'Session' })
    void refresh($, shared)
    $.clock.every(120_000, () => void refresh($, shared))

    return next(e)
  })

  on('command.run', { command: 'session-pane' }, async $ => {
    const opened = await $.ui.open({ id: PANE, title: 'Session' })
    void refresh($, shared)

    return { text: opened.isPlaced ? 'Session pane opened.' : 'Session pane is open but there is no room to draw it yet; widen the terminal.' }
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

  // Background work and schedules are known only from the events that carry them. Some setups
  // (an organisation's required security plugin, say) do not deliver Stop and SubagentStop to
  // modules; the sections then read "Not reported yet" rather than claiming nothing is running.
  // Background work and schedules are known from the events that carry them: Stop and
  // SubagentStop list what is still in flight and what will wake the session; a
  // SubagentStart adds the agent at once so it shows while it runs.
  on('classic.Stop', async ($, e, next) => {
    const at = await $.clock.now()
    await update($, workAtom, () => ({ tasks: (e.background_tasks ?? []) as Task[], crons: (e.session_crons ?? []) as Cron[], at }))

    return next(e)
  })

  on('classic.SubagentStart', async ($, e, next) => {
    await update($, workAtom, w => ({
      ...w,
      tasks: w.tasks.some(t => t.id === e.agent_id) ? w.tasks : [...w.tasks, { id: e.agent_id, type: 'subagent', status: 'running', description: e.agent_type }],
    }))

    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    const at = await $.clock.now()
    await update($, workAtom, w => ({
      tasks: (e.background_tasks as Task[] | undefined) ?? w.tasks.filter(t => t.id !== e.agent_id),
      crons: (e.session_crons as Cron[] | undefined) ?? w.crons,
      at,
    }))

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const data = await read($, dataAtom)
    const work = await read($, workAtom)
    const summary = await read($, summaryAtom)
    const prefs = await read($, prefsAtom)
    const { Box, Text, Link, Button } = $.ui.resolve(e)

    if (data === null) {
      return (
        <Box>
          <Text dimColor>Loading…</Text>
        </Box>
      )
    }

    // Lines are clipped to the pane's width here, in code: a Link around a Text does not
    // truncate, so a long title would wrap flush left and break the alignment.
    const room = Math.max(16, e.props.bodyColumns - 1)
    const warpLabel = shared.warpMode === 'split' ? 'Split in Warp' : 'Open in Warp'
    const heading = (title: string, count?: number) => (
      <Box marginTop={1}>
        <Text weight="bold">{title}</Text>
        {count === undefined ? null : <Text dimColor> · {count}</Text>}
      </Box>
    )

    const folder = data.cwd
    const all = data.stack
    const mergedCount = all.filter(p => p.state !== 'OPEN').length
    // Merged and closed layers are shown by default; the toggle beside "Changes" hides them.
    const stack = prefs.showMerged ? all : all.filter(p => p.state === 'OPEN')
    const totals = stack.reduce(
      (t, p) => ({ add: t.add + p.additions, del: t.del + p.deletions, files: t.files + p.files }),
      { add: 0, del: 0, files: 0 },
    )
    const current = all.find(p => p.isCurrent)
    const issues = [...new Map(stack.flatMap(p => p.issues).map(i => [i.url, i])).values()]
    const threads = stack.flatMap(p => p.threads.map(t => ({ ...t, pr: p.number })))
    const notes = stack.flatMap(p => p.notes.map(n => ({ ...n, pr: p.number }))).slice(-4)
    const time = new Date(data.at)
    const stamp = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`

    return (
      <Box flexDirection="column">
        {data.error ? <Text color="error">{data.error}</Text> : null}

        {folder ? (
          <Link href={warpUrl(folder)}>
            <Text weight="bold">{clipStart(folder.replace(/^\/(?:Users|home)\/[^/]+/, '~'), room)}</Text>
          </Link>
        ) : (
          <Text dimColor>unknown directory</Text>
        )}
        <Box justifyContent="space-between">
          <Text color="suggestion">{clip(`⎇ ${data.branch ?? 'no branch'}${data.base ? ` ← ${data.base}` : ''}`, room - (folder ? warpLabel.length + 4 : 0))}</Text>
          {folder ? <Button key="warp" label={warpLabel} onPress={() => void openInWarp($, folder, shared.warpMode)} /> : null}
        </Box>

        <Box marginTop={1} justifyContent="space-between">
          <Text weight="bold">Summary</Text>
          <Box>
            {summary.at > 0 ? <Text dimColor>written {new Date(summary.at).toLocaleString('en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} </Text> : null}
            <Button key="regenerate" label="Regenerate" onPress={() => void summarise($, shared, true)} />
          </Box>
        </Box>
        {summary.isBusy ? <Text dimColor>Writing summary…</Text> : null}
        {!summary.isBusy && summary.text ? <Text>{summary.text}</Text> : null}
        {!summary.isBusy && !summary.text ? <Text dimColor>No summary yet.</Text> : null}
        {summary.error ? <Text color="error">{summary.error}</Text> : null}

        <Box marginTop={1} justifyContent="space-between">
          <Text weight="bold">Changes</Text>
          {mergedCount > 0 ? (
            <Button
              key="merged"
              label={prefs.showMerged ? `Hide merged · ${mergedCount}` : `Show merged · ${mergedCount}`}
              onPress={() => void update($, prefsAtom, p => ({ showMerged: !p.showMerged }))}
            />
          ) : null}
        </Box>
        {stack.length > 0 ? (
          <Text>
            {stack.length} PR{stack.length === 1 ? '' : 's'} · {totals.files} files · <Text color="success">+{totals.add}</Text> <Text color="error">−{totals.del}</Text>
          </Text>
        ) : (
          <Text dimColor>No open PR for this branch.</Text>
        )}
        {data.uncommitted > 0 ? <Text color="warning">{data.uncommitted} uncommitted file{data.uncommitted === 1 ? '' : 's'}</Text> : null}
        {(current?.commits ?? []).map(c => (
          <Text dimColor>{clip(`• ${c}`, room)}</Text>
        ))}

        {heading('Stack', stack.length)}
        {stack.length === 0 ? <Text dimColor>Nothing stacked.</Text> : null}
        {stack.map((p, index) => (
          <Box flexDirection="column" marginTop={index === 0 ? 0 : 1}>
            <Link href={p.url}>
              <Text>
                <Text color="claude">{p.isCurrent ? '▸' : ' '}</Text> <Text color={p.state === 'OPEN' ? ciColor[p.ci] : 'merged'}>{p.state === 'OPEN' ? ciMark[p.ci] : '●'}</Text> <Text weight="bold">#{p.number}</Text> <Text dimColor={p.state !== 'OPEN'}>{clip(p.title, room - String(p.number).length - 5)}</Text>
              </Text>
            </Link>
            <Box marginLeft={4} flexDirection="column">
              <Text>
                <Text color="success">+{p.additions}</Text> <Text color="error">−{p.deletions}</Text>
                {p.state !== 'OPEN' ? <Text color="merged"> · {p.state.toLowerCase()}</Text> : null}
                {p.isDraft ? <Text dimColor> · draft</Text> : null}
                {p.approvals > 0 ? <Text color="success"> · {p.approvals} approved</Text> : null}
                {p.approvals === 0 && p.review === 'CHANGES_REQUESTED' ? <Text color="error"> · changes requested</Text> : null}
                {p.approvals === 0 && p.review === 'REVIEW_REQUIRED' ? <Text color="warning"> · review needed</Text> : null}
                {p.queue ? <Text color="success"> · {p.queue}</Text> : null}
                {p.threads.length > 0 ? <Text color="warning"> · {p.threads.length} unresolved</Text> : null}
                {p.merge ? <Text color="warning"> · {p.merge}</Text> : null}
              </Text>
              {p.build || p.preview || p.deploys.length > 0 ? (
                <Box overflow="hidden">
                  {p.build ? (
                    <Box flexShrink={0}>
                      <Link href={p.build.url}>
                        <Text>build <Text color={ciColor[stateMark(p.build.state)]}>{ciMark[stateMark(p.build.state)]}</Text>{p.build.number ? ` #${p.build.number}` : ''}</Text>
                      </Link>
                    </Box>
                  ) : null}
                  {p.preview ? (
                    <Box flexShrink={0}>
                      <Text dimColor> · </Text>
                      <Link href={p.preview}>
                        <Text>preview ↗</Text>
                      </Link>
                    </Box>
                  ) : null}
                  {p.deploys.map(d => (
                    <Box flexShrink={0}>
                      <Text dimColor> · </Text>
                      <Link href={d.url}>
                        <Text>{d.env} <Text color={ciColor[stateMark(d.state)]}>{ciMark[stateMark(d.state)]}</Text> #{d.number}</Text>
                      </Link>
                      {d.envUrl ? (
                        <Link href={d.envUrl}>
                          <Text> ↗</Text>
                        </Link>
                      ) : null}
                    </Box>
                  ))}
                </Box>
              ) : null}
              {p.failing.slice(0, 3).map(f => (
                <Link href={f.url}>
                  <Text color="error">{clip(`✗ ${f.name}`, room - 4)}</Text>
                </Link>
              ))}
            </Box>
          </Box>
        ))}

        {heading('Issues', issues.length)}
        {issues.length === 0 ? <Text dimColor>No linked issues.</Text> : null}
        {issues.map(i => (
          <Link href={i.url}>
            <Text>
              <Text color={i.state === 'OPEN' ? 'success' : 'merged'}>{i.state === 'OPEN' ? '○' : '●'}</Text> <Text weight="bold">#{i.number}</Text> {clip(i.title, room - String(i.number).length - 4)}
            </Text>
          </Link>
        ))}

        {heading('Comments', threads.length + notes.length)}
        {threads.length === 0 && notes.length === 0 ? <Text dimColor>No open comments.</Text> : null}
        {threads.slice(0, 8).map(t => {
          const where = `${t.path.split('/').pop()}${t.line ? `:${t.line}` : ''}`
          const prefix = `#${t.pr} ${where} @${t.author}: `
          return (
            <Link href={t.url}>
              <Text>
                <Text color="warning">#{t.pr}</Text> <Text dimColor>{where}</Text> @{t.author}: {clip(t.text, room - prefix.length)}
              </Text>
            </Link>
          )
        })}
        {threads.length > 8 ? <Text dimColor>+{threads.length - 8} more unresolved threads</Text> : null}
        {notes.map(n => {
          const prefix = `#${n.pr} @${n.author}: `
          return (
            <Link href={n.url}>
              <Text>
                <Text color="suggestion">#{n.pr}</Text> @{n.author}: {clip(n.text, room - prefix.length)}
              </Text>
            </Link>
          )
        })}

        {heading('Background', work.tasks.length)}
        {work.tasks.length === 0 ? <Text dimColor>{work.at === 0 ? 'Not reported yet.' : 'Nothing running.'}</Text> : null}
        {work.tasks.map(t => (
          <Text>
            <Text color="warning">{t.type === 'shell' ? '$' : '⟳'}</Text> {clip(`${t.type}: ${firstLine(t.description)}`, room - 2)}
          </Text>
        ))}

        {heading('Schedules', work.crons.length)}
        {work.crons.length === 0 ? <Text dimColor>{work.at === 0 ? 'Not reported yet.' : 'None scheduled.'}</Text> : null}
        {work.crons.map(c => (
          <Text>
            <Text color="suggestion">{c.recurring ? '↻' : '→'}</Text> <Text dimColor>{c.schedule}</Text> {clip(firstLine(c.prompt), room - c.schedule.length - 3)}
          </Text>
        ))}

        <Box marginTop={1} justifyContent="space-between">
          <Text weight="bold">Session</Text>
          <Button key="refresh" label="Refresh" onPress={() => void refresh($, shared)} />
        </Box>
        <Text dimColor>{data.costUsd === null ? 'cost n/a' : `cost $${data.costUsd.toFixed(2)}`} · updated {stamp}{work.at ? ' · background as of last turn' : ''}</Text>
      </Box>
    )
  })
}
