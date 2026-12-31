import assert from 'node:assert/strict'
import { test } from 'node:test'

import { compact, segments, toneOf } from '../gui/band.ts'
import type { Limits, Status } from '../gui/band.ts'
import { readClaude, readFrame, readHeaders } from '../src/limits.ts'
import { readPr, readWorktree } from '../src/read.ts'
import type { Run } from '../src/read.ts'

const NOW = new Date(2027, 0, 5, 9, 0).getTime()
const status: Status = { model: 'Opus 5.6', effort: 'high', tokens: 208_000, window: 432_000, limits: null, cost: 0, worktree: null, pr: null }
const texts = (s: Status) => segments(s, NOW).map(segment => segment.spans.map(span => span.text).join(''))

const RESET = Date.parse('2027-02-01T00:00:00Z')
const only = (windows: Limits['windows']) => ({ windows, credits: null, isUsingExtra: false })

test('readClaude reads both windows from a step', () => {
  const native = {
    rateLimit: {
      status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1798680600, isUsingOverage: false,
      unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1798680600 }, seven_day: { utilization: 0.15, resetsAt: 1798794000 } },
    },
  }
  assert.deepEqual(readClaude(native), only([{ hours: 5, percent: 5, resetsAt: 1798680600_000 }, { hours: 168, percent: 15, resetsAt: 1798794000_000 }]))
})

test('readClaude falls back to the single window older versions report, and ignores steps without one', () => {
  assert.deepEqual(readClaude({ rateLimit: { rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 1, isUsingOverage: true } }), {
    ...only([{ hours: 168, percent: 80, resetsAt: 1000 }]),
    isUsingExtra: true,
  })
  assert.equal(readClaude({ rateLimit: { rateLimitType: 'five_hour', resetsAt: 1 } }), null)
  assert.equal(readClaude(undefined), null)
})

test('readHeaders reads a Copilot allowance, or the credits used when there is none', () => {
  const copilot = (quota: string) => readHeaders(new Headers({ 'x-quota-snapshot-premium_interactions': `${quota}&rst=2027-02-01T00%3A00%3A00Z&totRem=-1` }))
  assert.deepEqual(copilot('ent=300&ov=0.0&ovPerm=false&rem=62.5'), only([{ hours: null, percent: 38, resetsAt: RESET }]))
  assert.deepEqual(copilot('crUsed=12400&ent=-1&ov=0.0&ovPerm=false&rem=100.0'), { ...only([]), credits: { used: 12400, resetsAt: RESET } })
  assert.equal(copilot('crUsed=0&ent=-1&rem=100.0'), null)
})

test('readHeaders and readFrame read the same ChatGPT windows', () => {
  const windows = only([{ hours: 5, percent: 13, resetsAt: RESET }, { hours: 168, percent: 40, resetsAt: RESET }])
  const at = RESET / 1000
  assert.deepEqual(
    readHeaders(new Headers({
      'x-codex-primary-used-percent': '12.5', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': `${at}`,
      'x-codex-secondary-used-percent': '40', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': `${at}`,
    })),
    windows,
  )
  const primary = { used_percent: 12.5, window_minutes: 300, reset_at: at }
  assert.deepEqual(readFrame(JSON.stringify({ type: 'codex.rate_limits', rate_limits: { primary, secondary: { used_percent: 40, window_minutes: 10080, reset_at: at } } })), windows)
  assert.deepEqual(readFrame(JSON.stringify({ type: 'codex.rate_limits', rate_limits: { primary, secondary: null } }))?.windows.length, 1)
})

test('a reply without limits says nothing', () => {
  assert.equal(readHeaders(new Headers({ 'content-type': 'text/event-stream' })), null)
  assert.equal(readFrame('{"type":"response.output_text.delta","delta":"\\"codex.rate_limits\\""}'), null)
  assert.equal(readFrame('"codex.rate_limits" is not JSON'), null)
})

test('segments shows everything known, in order, and drops a window that has reset', () => {
  const full: Status = {
    ...status,
    worktree: 'jolly-mountain',
    cost: 1.5,
    limits: {
      isUsingExtra: true,
      credits: null,
      refused: null,
      windows: [{ hours: 5, percent: 72, resetsAt: new Date(2027, 0, 5, 13, 5).getTime() }, { hours: 168, percent: 15, resetsAt: new Date(2027, 0, 8, 7, 0).getTime() }],
    },
    pr: { number: 12, state: 'OPEN', isDraft: true, url: 'https://example.com/12' },
  }
  assert.deepEqual(texts(full), [
    'Opus 5.6', '208k/432k (48%)', 'effort: high', 'wt: jolly-mountain', '5h 72% @13:05', '7d 15% @8 Jan, 07:00', 'on extra usage', 'PR #12 draft',
  ])
  full.limits!.windows[0]!.resetsAt = NOW - 1
  assert.ok(!texts(full).some(t => t.startsWith('5h')))
})

test('segments shows the cost only when nothing is known about limits', () => {
  const bare: Status = { ...status, model: null, effort: null, tokens: 0, cost: 0.418 }
  const limits: Limits = { ...only([]), refused: null }
  const soon = new Date(2027, 0, 5, 9, 30).getTime()
  assert.deepEqual(texts(bare), ['$0.42 this session'])
  assert.deepEqual(texts({ ...bare, limits: { ...limits, credits: { used: 12400, resetsAt: soon } } }), ['12k credits'])
  assert.deepEqual(texts({ ...bare, limits: { ...limits, windows: [{ hours: null, percent: 38, resetsAt: soon }] } }), ['month 38% @5 Jan, 09:30'])
})

test('segments shows a refusal until it is over', () => {
  const at = (until: number | null) => texts({ ...status, model: null, effort: null, tokens: 0, limits: { ...only([]), refused: { until } } })
  assert.deepEqual(at(new Date(2027, 0, 5, 9, 30).getTime()), ['limit reached @09:30'])
  assert.deepEqual(at(new Date(2027, 1, 1, 0, 0).getTime()), ['limit reached @1 Feb, 00:00'])
  assert.deepEqual(at(null), ['limit reached'])
  assert.deepEqual(at(NOW - 1), [])
})

test('segments leaves out what is unknown', () => {
  assert.deepEqual(texts({ ...status, model: null, effort: null, tokens: 0, window: null }), [])
  assert.deepEqual(texts({ ...status, effort: null, window: null }), ['Opus 5.6', '208k'])
})

test('compact and toneOf change at their limits', () => {
  assert.deepEqual([999, 1000, 999_499, 999_500, 1_240_000].map(compact), ['999', '1k', '999k', '1.0m', '1.2m'])
  assert.deepEqual([49, 50, 70, 90].map(toneOf), ['success', 'info', 'warning', 'danger'])
})

const answer = (answers: Record<string, string | null>): Run => async (program, args) => {
  const line = [program, ...args].join(' ')
  return Object.entries(answers).find(([start]) => line.startsWith(start))?.[1] ?? null
}

test('readWorktree names a linked worktree only', async () => {
  assert.equal(await readWorktree(answer({ git: '/r/.git/worktrees/a\n/r/.git\n/w/fix-login\n' })), 'fix-login')
  assert.equal(await readWorktree(answer({ git: '/r/.git\n/r/.git\n/r\n' })), null)
  assert.equal(await readWorktree(answer({})), null)
})

test('readPr tells no pull request from a failed lookup, and skips the trunk', async () => {
  const pr = { number: 1, state: 'OPEN', isDraft: false, url: 'https://example.com/1' }
  assert.deepEqual(await readPr(answer({ git: 'feat\n', gh: JSON.stringify([pr]) })), pr)
  assert.equal(await readPr(answer({ git: 'feat\n', gh: '[]' })), null)
  assert.equal(await readPr(answer({ git: 'feat\n' })), undefined)
  assert.equal(await readPr(answer({ git: 'main\n', gh: JSON.stringify([pr]) })), null)
})
