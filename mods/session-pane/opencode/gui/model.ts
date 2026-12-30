// What the pane shows, as plain data: the types the server part answers with, and the sections and
// lines both renderers draw. It lives in gui/ because the desktop app only loads files from there;
// it must stay free of imports so the desktop, the terminal and the server can all use it.

export type Ci = 'success' | 'failure' | 'pending' | 'none'
export type Thread = { path: string; line: number | null; author: string; text: string; url: string }
export type Note = { author: string; text: string; url: string }
export type Named = { name: string; url: string }
export type Issue = { number: number; title: string; url: string; state: string }
export type Deploy = { env: string; state: string; number: number; url: string; envUrl: string | null }
export type StackPr = {
  number: number
  state: string
  title: string
  url: string
  branch: string
  isDraft: boolean
  isCurrent: boolean
  ci: Ci
  review: string | null
  additions: number
  deletions: number
  files: number
  commits: string[]
  threads: Thread[]
  notes: Note[]
  build: { state: string; number: number | null; url: string } | null
  failing: Named[]
  deploys: Deploy[]
  preview: string | null
  merge: string | null
  issues: Issue[]
  approvals: number
  queue: string | null
}
export type Data = {
  cwd: string
  repo: string | null
  branch: string | null
  base: string | null
  stack: StackPr[]
  uncommitted: number
  at: number
  error: string | null
}
export type Schedule = { id: string; name: string; when: string; repeats: boolean; paused: boolean }
export type Summary = { text: string | null; at: number; isBusy: boolean; error: string | null }
export type Snapshot = {
  data: Data | null
  summary: Summary
  schedules: Schedule[]
  isRefreshing: boolean
  warp: 'split' | 'tab' | null
}
/** The fields of the server's Job.Info the pane reads. */
export type Job = { id: string; kind: string; status: string; title?: string; description?: string; command?: string; agent?: string }

export type Tone = 'strong' | 'base' | 'muted' | 'success' | 'danger' | 'warning' | 'info' | 'merged'
export type Span = { text: string; tone?: Tone; bold?: boolean; href?: string }
/**
 * `href` makes the whole line a link; `depth` indents it; `gap` puts space above it; `wrap` lets it run on.
 * `marked` reserves a column for the pointer at the current PR, and draws it when true.
 */
export type Line = { spans: Span[]; href?: string; depth?: number; gap?: boolean; wrap?: boolean; marked?: boolean }
export type Section = { id: string; title: string; count?: number; lines: Line[] }

const MARK: Record<Ci, string> = { success: '✓', failure: '✗', pending: '●', none: '–' }
const CI_TONE: Record<Ci, Tone> = { success: 'success', failure: 'danger', pending: 'warning', none: 'muted' }
const MAX_THREADS = 8

export function ciOf(state: string): Ci {
  if (['SUCCESS', 'passed'].includes(state)) return 'success'
  if (['FAILURE', 'ERROR', 'failed', 'failing', 'canceled', 'timed_out'].includes(state)) return 'failure'
  return 'pending'
}

const mark = (ci: Ci): Span => ({ text: MARK[ci], tone: CI_TONE[ci] })
const say = (text: string, tone: Tone = 'muted'): Line => ({ spans: [{ text, tone }] })
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
const separated = (groups: Span[][]): Span[] =>
  groups.flatMap((group, index) => (index === 0 ? group : [{ text: ' · ', tone: 'muted' as Tone }, ...group]))

/** The first readable line of a comment: bot markers, headings and emoji shortcodes are dropped. */
export function firstLine(text: string): string {
  const line = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(^|\s):[a-z][a-z0-9_+-]*:(?=\s|$)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .split('\n')
    .map(l => l.replace(/^[#>\s*-]+/, '').trim())
    .find(Boolean)
  return (line ?? '').slice(0, 160)
}

export const shortPath = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+/, '~')

// Formatted by hand: the desktop's script runtime has no locale data to rely on.
const two = (n: number): string => String(n).padStart(2, '0')
export function clock(at: number): string {
  const d = new Date(at)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
export function stamp(at: number): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const d = new Date(at)
  return `${d.getDate()} ${months[d.getMonth()]}, ${clock(at)}`
}

export const mergedCount = (data: Data): number => data.stack.filter(p => p.state !== 'OPEN').length

function changes(data: Data, stack: StackPr[]): Section {
  const sum = (pick: (p: StackPr) => number): number => stack.reduce((total, p) => total + pick(p), 0)
  const lines: Line[] = []
  if (stack.length > 0) {
    lines.push({
      spans: [
        { text: `${plural(stack.length, 'PR')} · ${plural(sum(p => p.files), 'file')} · ` },
        { text: `+${sum(p => p.additions)}`, tone: 'success' },
        { text: ` −${sum(p => p.deletions)}`, tone: 'danger' },
      ],
    })
  } else {
    lines.push(say('No open PR for this branch.'))
  }
  if (data.uncommitted > 0) lines.push(say(plural(data.uncommitted, 'uncommitted file'), 'warning'))
  for (const commit of data.stack.find(p => p.isCurrent)?.commits ?? []) lines.push(say(`• ${commit}`))
  return { id: 'changes', title: 'Changes', lines }
}

function pullRequest(p: StackPr, index: number): Line[] {
  const isOpen = p.state === 'OPEN'
  const status: Span[][] = [
    [{ text: `+${p.additions}`, tone: 'success' }, { text: ` −${p.deletions}`, tone: 'danger' }],
  ]
  const add = (text: string, tone: Tone): unknown => status.push([{ text, tone }])
  if (!isOpen) add(p.state.toLowerCase(), 'merged')
  if (p.isDraft) add('draft', 'muted')
  if (p.approvals > 0) add(`${p.approvals} approved`, 'success')
  else if (p.review === 'CHANGES_REQUESTED') add('changes requested', 'danger')
  else if (p.review === 'REVIEW_REQUIRED') add('review needed', 'warning')
  if (p.queue) add(p.queue, 'success')
  if (p.threads.length > 0) add(`${p.threads.length} unresolved`, 'warning')
  if (p.merge) add(p.merge, 'warning')

  const links: Span[][] = []
  if (p.build) {
    links.push([
      { text: 'build ', href: p.build.url },
      { ...mark(ciOf(p.build.state)), href: p.build.url },
      ...(p.build.number ? [{ text: ` #${p.build.number}`, href: p.build.url }] : []),
    ])
  }
  if (p.preview) links.push([{ text: 'preview ↗', href: p.preview }])
  for (const d of p.deploys) {
    links.push([
      { text: `${d.env} `, href: d.url },
      { ...mark(ciOf(d.state)), href: d.url },
      { text: ` #${d.number}`, href: d.url },
      ...(d.envUrl ? [{ text: ' ↗', href: d.envUrl }] : []),
    ])
  }

  return [
    {
      href: p.url,
      gap: index > 0,
      marked: p.isCurrent,
      spans: [
        isOpen ? mark(p.ci) : { text: '●', tone: 'merged' },
        { text: ` #${p.number} `, tone: 'strong', bold: true },
        { text: p.title, tone: isOpen ? 'base' : 'muted' },
      ],
    },
    { depth: 1, wrap: true, spans: separated(status) },
    ...(links.length > 0 ? [{ depth: 1, wrap: true, spans: separated(links) }] : []),
    ...p.failing.slice(0, 3).map(f => ({ depth: 1, href: f.url, spans: [{ text: `✗ ${f.name}`, tone: 'danger' as Tone }] })),
  ]
}

function issues(stack: StackPr[]): Section {
  const all = [...new Map(stack.flatMap(p => p.issues).map(i => [i.url, i])).values()]
  const lines = all.map((i): Line => ({
    href: i.url,
    spans: [
      i.state === 'OPEN' ? { text: '○', tone: 'success' } : { text: '●', tone: 'merged' },
      { text: ` #${i.number} `, tone: 'strong', bold: true },
      { text: i.title },
    ],
  }))
  return { id: 'issues', title: 'Issues', count: all.length, lines: lines.length > 0 ? lines : [say('No linked issues.')] }
}

function comments(stack: StackPr[]): Section {
  const threads = stack.flatMap(p => p.threads.map(t => ({ ...t, pr: p.number })))
  const notes = stack.flatMap(p => p.notes.map(n => ({ ...n, pr: p.number }))).slice(-4)
  const lines: Line[] = threads.slice(0, MAX_THREADS).map(t => ({
    href: t.url,
    spans: [
      { text: `#${t.pr} `, tone: 'warning' },
      { text: `${t.path.split('/').pop()}${t.line ? `:${t.line}` : ''} `, tone: 'muted' },
      { text: `@${t.author}: ${t.text}` },
    ],
  }))
  if (threads.length > MAX_THREADS) lines.push(say(`+${plural(threads.length - MAX_THREADS, 'more unresolved thread')}`))
  for (const n of notes) {
    lines.push({ href: n.url, spans: [{ text: `#${n.pr} `, tone: 'info' }, { text: `@${n.author}: ${n.text}` }] })
  }
  return {
    id: 'comments',
    title: 'Comments',
    count: threads.length + notes.length,
    lines: lines.length > 0 ? lines : [say('No open comments.')],
  }
}

function background(jobs: Job[]): Section {
  const running = jobs.filter(j => j.status === 'running')
  const lines = running.map((j): Line => ({
    spans: [
      { text: j.kind === 'shell' ? '$ ' : '⟳ ', tone: 'warning' },
      { text: `${j.agent ?? j.kind}: `, tone: 'muted' },
      { text: firstLine(j.title ?? j.description ?? j.command ?? j.id) },
    ],
  }))
  return { id: 'background', title: 'Background', count: running.length, lines: lines.length > 0 ? lines : [say('Nothing running.')] }
}

function scheduled(schedules: Schedule[]): Section {
  const lines = schedules.map((s): Line => ({
    spans: [
      { text: s.repeats ? '↻ ' : '→ ', tone: 'info' },
      { text: `${s.when} `, tone: 'muted' },
      { text: s.name },
      ...(s.paused ? [{ text: ' · paused', tone: 'warning' as Tone }] : []),
    ],
  }))
  return { id: 'schedules', title: 'Schedules', count: schedules.length, lines: lines.length > 0 ? lines : [say('None scheduled.')] }
}

/** Every section between the summary and the footer, in order. */
export function sections(snapshot: Snapshot, jobs: Job[], showMerged: boolean): Section[] {
  const data = snapshot.data
  if (!data) return []
  const stack = showMerged ? data.stack : data.stack.filter(p => p.state === 'OPEN')
  return [
    changes(data, stack),
    { id: 'stack', title: 'Stack', count: stack.length, lines: stack.length > 0 ? stack.flatMap(pullRequest) : [say('Nothing stacked.')] },
    issues(stack),
    comments(stack),
    background(jobs),
    scheduled(snapshot.schedules),
  ]
}

export function footer(snapshot: Snapshot, cost: number | undefined): string {
  const spent = cost === undefined ? 'cost n/a' : `cost $${cost.toFixed(2)}`
  if (snapshot.isRefreshing) return `${spent} · refreshing…`
  return snapshot.data ? `${spent} · updated ${clock(snapshot.data.at)}` : spent
}
