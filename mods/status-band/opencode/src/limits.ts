import type { Limits, Window } from '../gui/band.ts'

/** What a provider said about its limits along with a reply. */
export type Reported = Pick<Limits, 'windows' | 'credits' | 'isUsingExtra'>

type ClaudeWindow = { utilization?: number; resetsAt?: number }
type ClaudeLimit = ClaudeWindow & { rateLimitType?: string; isUsingOverage?: boolean; unifiedWindows?: Record<string, ClaudeWindow | undefined> }
type ChatGptWindow = { used_percent?: number; window_minutes?: number | null; reset_at?: number | null }

const CLAUDE_HOURS = { five_hour: 5, seven_day: 168 }

const reported = (windows: Window[]): Reported | null => (windows.length > 0 ? { windows, credits: null, isUsingExtra: false } : null)

/** Claude Code sends its plan usage with a step, and OpenCode keeps it in the step's `native` metadata. */
export function readClaude(native: unknown): Reported | null {
  const info = (native as { rateLimit?: ClaudeLimit } | undefined)?.rateLimit
  if (!info) return null
  const windows = Object.entries(CLAUDE_HOURS).flatMap(([kind, hours]): Window[] => {
    // Older Claude Code versions report only the window closest to its limit.
    const window = info.unifiedWindows?.[kind] ?? (info.rateLimitType === kind ? info : undefined)
    if (window?.utilization === undefined || window.resetsAt === undefined) return []
    return [{ hours, percent: Math.round(window.utilization * 100), resetsAt: window.resetsAt * 1000 }]
  })
  const limits = reported(windows)
  return limits && { ...limits, isUsingExtra: info.isUsingOverage === true }
}

/** GitHub Copilot describes the month's premium requests in a header: a share of an allowance, or credits when there is no cap. */
function readCopilot(headers: Headers): Reported | null {
  const quota = new URLSearchParams(headers.get('x-quota-snapshot-premium_interactions') ?? '')
  const resetsAt = Date.parse(quota.get('rst') ?? '')
  if (Number.isNaN(resetsAt)) return null
  const remaining = Number.parseFloat(quota.get('rem') ?? '')
  if (Number(quota.get('ent')) > 0 && !Number.isNaN(remaining)) return reported([{ hours: null, percent: Math.round(100 - remaining), resetsAt }])
  const used = Number(quota.get('crUsed'))
  return used > 0 ? { windows: [], credits: { used, resetsAt }, isUsingExtra: false } : null
}

const chatGpt = (windows: (ChatGptWindow | null | undefined)[]): Reported | null =>
  reported(
    windows.flatMap((w): Window[] =>
      w?.used_percent === undefined || !w.window_minutes || !w.reset_at
        ? []
        : [{ hours: Math.round(w.window_minutes / 60), percent: Math.round(w.used_percent), resetsAt: w.reset_at * 1000 }],
    ),
  )

/** The limits in a reply's headers, from GitHub Copilot or a ChatGPT plan. */
export function readHeaders(headers: Headers): Reported | null {
  const number = (name: string): number | undefined => (headers.has(name) ? Number(headers.get(name)) : undefined)
  return (
    readCopilot(headers) ??
    chatGpt(
      ['primary', 'secondary'].map(name => ({
        used_percent: number(`x-codex-${name}-used-percent`),
        window_minutes: number(`x-codex-${name}-window-minutes`),
        reset_at: number(`x-codex-${name}-reset-at`),
      })),
    )
  )
}

/** The same ChatGPT limits when the reply comes over a WebSocket, where they are a message of their own. */
export function readFrame(frame: string): Reported | null {
  if (!frame.includes('"codex.rate_limits"')) return null
  try {
    const event = JSON.parse(frame) as { type?: string; rate_limits?: { primary?: ChatGptWindow | null; secondary?: ChatGptWindow | null } | null }
    return event.type === 'codex.rate_limits' ? chatGpt([event.rate_limits?.primary, event.rate_limits?.secondary]) : null
  } catch {
    return null
  }
}
