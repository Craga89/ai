// What the band says, shared by the desktop and terminal renderers.

export type Tone = 'strong' | 'base' | 'muted' | 'success' | 'info' | 'warning' | 'danger' | 'merged'
export type Span = { text: string; tone: Tone }
export type Segment = { id: string; spans: Span[]; href?: string }

export type Window = { kind: 'five_hour' | 'seven_day'; percent: number; resetsAt: number }
export type Limits = { windows: Window[]; isUsingExtra: boolean }
export type Pr = { number: number; state: string; isDraft: boolean; url: string }
export type Status = {
  model: string | null
  effort: string | null
  tokens: number
  window: number | null
  limits: Limits | null
  worktree: string | null
  pr: Pr | null
}

// Right after a reload the server part may not answer yet, so a session's first read is tried again after each of these.
export const RETRY_SECONDS = [1, 2, 4, 8, 16]

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const compact = (n: number): string =>
  n >= 999_500 ? `${(n / 1_000_000).toFixed(1)}m` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`

export const toneOf = (percent: number): Tone => (percent >= 90 ? 'danger' : percent >= 70 ? 'warning' : percent >= 50 ? 'info' : 'success')

function clock(at: number, isDated: boolean): string {
  const d = new Date(at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return isDated ? `${d.getDate()} ${MONTHS[d.getMonth()]}, ${time}` : time
}

function usage(window: Window): Segment {
  const isWeek = window.kind === 'seven_day'
  return {
    id: window.kind,
    spans: [
      { text: isWeek ? '7d ' : '5h ', tone: 'base' },
      { text: `${window.percent}%`, tone: toneOf(window.percent) },
      { text: ` @${clock(window.resetsAt, isWeek)}`, tone: 'muted' },
    ],
  }
}

function pullRequest(pr: Pr): Segment {
  const isDraft = pr.isDraft && pr.state === 'OPEN'
  const tone: Tone = isDraft ? 'muted' : pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'danger' : 'success'
  return { id: 'pr', spans: [{ text: `PR #${pr.number} ${isDraft ? 'draft' : pr.state.toLowerCase()}`, tone }], href: pr.url }
}

export function segments(status: Status, now: number): Segment[] {
  const { model, effort, tokens, window, limits, worktree, pr } = status
  const out: Segment[] = []
  if (model) out.push({ id: 'model', spans: [{ text: model, tone: 'strong' }] })
  if (tokens > 0) {
    const spans: Span[] = [{ text: window ? `${compact(tokens)}/${compact(window)}` : compact(tokens), tone: 'base' }]
    if (window) {
      const percent = Math.round((tokens / window) * 100)
      spans.push({ text: ' (', tone: 'muted' }, { text: `${percent}%`, tone: toneOf(percent) }, { text: ')', tone: 'muted' })
    }
    out.push({ id: 'context', spans })
  }
  if (effort) out.push({ id: 'effort', spans: [{ text: `effort: ${effort}`, tone: 'base' }] })
  if (worktree) out.push({ id: 'worktree', spans: [{ text: `wt: ${worktree}`, tone: 'info' }] })
  // A window that has reset since the last reply says nothing about the new one.
  out.push(...(limits?.windows ?? []).filter(w => w.resetsAt > now).map(usage))
  if (limits?.isUsingExtra) out.push({ id: 'extra', spans: [{ text: 'on extra usage', tone: 'warning' }] })
  if (pr) out.push(pullRequest(pr))
  return out
}
