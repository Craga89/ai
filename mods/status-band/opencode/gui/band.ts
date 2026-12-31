// What the band says, shared by the desktop and terminal renderers.

export type Tone = 'strong' | 'base' | 'muted' | 'success' | 'info' | 'warning' | 'danger' | 'merged'
export type Span = { text: string; tone: Tone }
export type Segment = { id: string; spans: Span[]; href?: string }

/** The model picked in the prompt. The session itself only learns of it when the next message is sent. */
export type Picked = { providerID: string; id: string; variant?: string }

/** How much of an allowance is used. `hours` is its length, or null for a calendar month. */
export type Window = { hours: number | null; percent: number; resetsAt: number }
export type Limits = {
  windows: Window[]
  /** Credits used this month, on a plan without a fixed allowance. */
  credits: { used: number; resetsAt: number } | null
  isUsingExtra: boolean
  /** The provider turned the last request down because a limit was reached, until this time if it said. */
  refused: { until: number | null } | null
}
export type Pr = { number: number; state: string; isDraft: boolean; url: string }
export type Status = {
  model: string | null
  effort: string | null
  tokens: number
  window: number | null
  limits: Limits | null
  /** What the session has cost so far, in dollars. Zero on a subscription. */
  cost: number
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
  const { hours } = window
  const name = hours === null ? 'month' : hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`
  return {
    id: name,
    spans: [
      { text: `${name} `, tone: 'base' },
      { text: `${window.percent}%`, tone: toneOf(window.percent) },
      { text: ` @${clock(window.resetsAt, hours === null || hours >= 24)}`, tone: 'muted' },
    ],
  }
}

function refusal(until: number | null, now: number): Segment {
  const spans: Span[] = [{ text: 'limit reached', tone: 'danger' }]
  if (until !== null) spans.push({ text: ` @${clock(until, new Date(until).toDateString() !== new Date(now).toDateString())}`, tone: 'muted' })
  return { id: 'refused', spans }
}

function pullRequest(pr: Pr): Segment {
  const isDraft = pr.isDraft && pr.state === 'OPEN'
  const tone: Tone = isDraft ? 'muted' : pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'danger' : 'success'
  return { id: 'pr', spans: [{ text: `PR #${pr.number} ${isDraft ? 'draft' : pr.state.toLowerCase()}`, tone }], href: pr.url }
}

export function segments(status: Status, now: number): Segment[] {
  const { model, effort, tokens, window, limits, cost, worktree, pr } = status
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
  if (limits?.credits && limits.credits.resetsAt > now) out.push({ id: 'credits', spans: [{ text: `${compact(limits.credits.used)} credits`, tone: 'base' }] })
  if (!limits?.windows.length && !limits?.credits && cost >= 0.005) out.push({ id: 'cost', spans: [{ text: `$${cost.toFixed(2)} this session`, tone: 'base' }] })
  if (limits?.refused && (limits.refused.until ?? Infinity) > now) out.push(refusal(limits.refused.until, now))
  if (limits?.isUsingExtra) out.push({ id: 'extra', spans: [{ text: 'on extra usage', tone: 'warning' }] })
  if (pr) out.push(pullRequest(pr))
  return out
}
