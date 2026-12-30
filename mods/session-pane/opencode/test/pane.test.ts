import assert from 'node:assert/strict'
import { test } from 'node:test'

import { sections } from '../gui/model.ts'
import type { Snapshot } from '../gui/model.ts'
import { latestChecks, readStack, walkStack } from '../src/stack.ts'
import type { Run } from '../src/stack.ts'
import { digest } from '../src/summary.ts'

const row = (number: number, head: string, base: string) => ({ number, head, base, title: head, url: `https://example.com/${number}`, draft: false, state: 'OPEN' })

test('walkStack orders layers from the trunk up and stops at the trunk', () => {
  const [a, b, c, other] = [row(1, 'a', 'main'), row(2, 'b', 'a'), row(3, 'c', 'b'), row(4, 'x', 'main')] as const
  assert.deepEqual(walkStack(b, [other, c, b, a]).map(r => r.number), [1, 2, 3])
})

test('walkStack survives branches based on each other', () => {
  const [a, b] = [row(1, 'a', 'b'), row(2, 'b', 'a')] as const
  assert.deepEqual(walkStack(a, [a, b]).map(r => r.number).toSorted(), [1, 2])
})

test('readStack reads a single PR and leaves out ignored bot comments', async () => {
  const pr = {
    additions: 5, deletions: 2, changedFiles: 1, reviewDecision: 'REVIEW_REQUIRED',
    head: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://example.com/lint' }] } } } }] },
    comments: { nodes: [{ body: '<!-- bot -->\nnoise', author: { login: 'bot' } }, { body: '## Hello', author: { login: 'sam' } }] },
  }
  const run: Run = async (program, args) => {
    const line = [program, ...args].join(' ')
    if (line.startsWith('git rev-parse')) return 'feat\n'
    if (line.startsWith('git status')) return ' M a.ts\n'
    if (line.startsWith('gh repo view')) return '{"nameWithOwner":"o/r"}'
    if (line.includes('state=all')) return `${JSON.stringify(row(7, 'unrelated', 'main'))}\n${JSON.stringify(row(9, 'feat', 'main'))}\n`
    if (line.includes('stack{')) return '{"data":{"repository":{"pullRequest":{"stack":null}}}}'
    if (line.includes('state=open')) return `${JSON.stringify(row(9, 'feat', 'main'))}\n`
    if (line.includes('p9:pullRequest')) return JSON.stringify({ data: { repository: { p9: pr } } })
    return null
  }
  const data = await readStack(run, '/repo', { pipeline: '', ignore: ['bot'] })
  assert.equal(data.error, null)
  assert.equal(data.uncommitted, 1)
  assert.deepEqual(data.stack.map(p => [p.number, p.ci, p.isCurrent]), [[9, 'failure', true]])
  assert.deepEqual(data.stack[0]?.notes.map(n => n.text), ['Hello'])

  const snapshot: Snapshot = { data, summary: { text: null, at: 0, isBusy: false, error: null }, schedules: [], isRefreshing: false, warp: null }
  const drawn = sections(snapshot, [], true)
  assert.deepEqual(drawn.map(s => s.id), ['changes', 'stack', 'issues', 'comments', 'background', 'schedules'])
  const stack = drawn[1]!.lines.map(l => l.spans.map(s => s.text).join(''))
  assert.deepEqual(stack, ['✗ #9 feat', '+5 −2 · review needed', '✗ lint'])
})

test('latestChecks keeps only the newest run of a check', () => {
  const run = (conclusion: string, startedAt: string) => ({ __typename: 'CheckRun', name: 'label', conclusion, startedAt })
  const [cancelled, rerun] = [run('CANCELLED', '2026-01-01T10:00:00Z'), run('SUCCESS', '2026-01-01T10:05:00Z')]
  assert.deepEqual(latestChecks([rerun, cancelled]), [rerun])
  assert.deepEqual(latestChecks([cancelled, rerun]), [rerun])
})

test('digest keeps requests, final replies, edited files and notable commands', () => {
  const time = { created: 1 }
  const tool = (name: string, input: object) => ({ type: 'tool', id: name, name, time, state: { status: 'completed', input, content: [] } })
  const messages = [
    { type: 'user', id: '1', time, text: 'Fix it <system-reminder>secret</system-reminder>' },
    { type: 'assistant', id: '2', time, finish: 'tool-calls', content: [{ type: 'text', text: 'Looking.' }, tool('mcp__opencode__edit', { path: '/Users/sam/a.ts' }), tool('shell', { command: 'cd /repo\ngit push && ls' }), tool('shell', { command: 'ls' })] },
    { type: 'assistant', id: '3', time, finish: 'stop', content: [{ type: 'text', text: 'Fixed.' }] },
  ]
  const { text, isEmpty } = digest(messages as never)
  assert.equal(isEmpty, false)
  assert.match(text, /- Fix it\n/)
  assert.match(text, /- Fixed\./)
  assert.match(text, /~\/a\.ts/)
  assert.match(text, /- git push/)
  assert.doesNotMatch(text, /secret|Looking|- ls/)
})

test('digest of a compacted session starts from the compaction summary', () => {
  assert.equal(digest([]).isEmpty, true)
  const compacted = digest([{ type: 'compaction', id: '1', status: 'completed', summary: 'Ported the pane.', time: { created: 1 } }] as never)
  assert.equal(compacted.isEmpty, false)
  assert.match(compacted.text, /Ported the pane\./)
})
