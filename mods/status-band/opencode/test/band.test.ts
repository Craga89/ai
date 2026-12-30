import assert from 'node:assert/strict'
import { test } from 'node:test'

import { compact, segments, toneOf } from '../gui/band.ts'
import type { Status } from '../gui/band.ts'
import { readLimits, readPr, readWorktree } from '../src/read.ts'
import type { Run } from '../src/read.ts'

const NOW = new Date(2027, 0, 5, 9, 0).getTime()
const status: Status = { model: 'Opus 5.6', effort: 'high', tokens: 208_000, window: 432_000, limits: null, worktree: null, pr: null }
const texts = (s: Status) => segments(s, NOW).map(segment => segment.spans.map(span => span.text).join(''))

test('readLimits reads both windows from a step', () => {
  const native = {
    rateLimit: {
      status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1798680600, isUsingOverage: false,
      unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: 1798680600 }, seven_day: { utilization: 0.15, resetsAt: 1798794000 } },
    },
  }
  assert.deepEqual(readLimits(native), {
    windows: [{ kind: 'five_hour', percent: 5, resetsAt: 1798680600_000 }, { kind: 'seven_day', percent: 15, resetsAt: 1798794000_000 }],
    isUsingExtra: false,
  })
})

test('readLimits falls back to the single window older versions report, and ignores steps without one', () => {
  assert.deepEqual(readLimits({ rateLimit: { rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 1, isUsingOverage: true } }), {
    windows: [{ kind: 'seven_day', percent: 80, resetsAt: 1000 }],
    isUsingExtra: true,
  })
  assert.equal(readLimits({ rateLimit: { rateLimitType: 'five_hour', resetsAt: 1 } }), null)
  assert.equal(readLimits(undefined), null)
})

test('segments shows everything known, in order, and drops a window that has reset', () => {
  const full: Status = {
    ...status,
    worktree: 'jolly-mountain',
    limits: {
      isUsingExtra: true,
      windows: [{ kind: 'five_hour', percent: 72, resetsAt: new Date(2027, 0, 5, 13, 5).getTime() }, { kind: 'seven_day', percent: 15, resetsAt: new Date(2027, 0, 8, 7, 0).getTime() }],
    },
    pr: { number: 12, state: 'OPEN', isDraft: true, url: 'https://example.com/12' },
  }
  assert.deepEqual(texts(full), [
    'Opus 5.6', '208k/432k (48%)', 'effort: high', 'wt: jolly-mountain', '5h 72% @13:05', '7d 15% @8 Jan, 07:00', 'on extra usage', 'PR #12 draft',
  ])
  full.limits!.windows[0]!.resetsAt = NOW - 1
  assert.ok(!texts(full).some(t => t.startsWith('5h')))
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
