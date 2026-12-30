import { ciOf, firstLine } from '../gui/model.ts'
import type { Ci, Data, Deploy, Issue, Named, Note, StackPr, Thread } from '../gui/model.ts'

/** Runs a command in the session's folder and answers its stdout, or null when it fails. */
export type Run = (program: string, args: string[]) => Promise<string | null>

export interface StackOptions {
  /** Slug of the Buildkite pipeline whose builds are deployments; empty hides them. */
  pipeline: string
  /** Hidden markers of bot comments to leave out. */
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

const SAFE_NAME = /^[\w.-]+$/

const FIELDS =
  'reviewDecision isDraft additions deletions changedFiles mergeStateStatus ' +
  'closingIssuesReferences(first:5){nodes{number title url state}} ' +
  'mergeQueueEntry{position state} autoMergeRequest{mergeMethod} ' +
  'latestOpinionatedReviews(first:20){nodes{state}} ' +
  'commits(last:8){nodes{commit{messageHeadline}}} ' +
  'head:commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){totalCount nodes{__typename ... on CheckRun{name status conclusion startedAt detailsUrl checkSuite{workflowRun{event workflow{name}}}} ... on StatusContext{context state targetUrl}}}}}}} ' +
  'reviewThreads(first:50){nodes{isResolved isOutdated path line comments(first:1){nodes{author{login} body url}}}} ' +
  'comments(last:10){nodes{author{login} body url}}'

const ROW = '{number, title, url: .html_url, draft, head: .head.ref, base: .base.ref'

const rows = (text: string | null): Row[] => (text ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line) as Row)

/** GitHub's native stack: every layer, merged ones too, from the trunk up. Empty when there is none. */
async function nativeStack(run: Run, owner: string, name: string, number: number): Promise<Row[]> {
  const raw = await run('gh', [
    'api', 'graphql', '-f',
    `query=query{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${number}){stack{entries(first:50){nodes{position pullRequest{number title url isDraft state merged headRefName baseRefName}}}}}}}`,
  ])
  if (!raw) return []
  const entries: { position: number; pullRequest: any }[] = JSON.parse(raw)?.data?.repository?.pullRequest?.stack?.entries?.nodes ?? []
  return entries
    .toSorted((x, y) => x.position - y.position)
    .map(({ pullRequest: pr }) => ({
      number: pr.number,
      title: pr.title,
      url: pr.url,
      draft: pr.isDraft,
      head: pr.headRefName,
      base: pr.baseRefName,
      state: pr.merged ? 'MERGED' : pr.state,
    }))
}

/** Without a native stack: down from `start` to the trunk, then up through every open PR based on it. */
export function walkStack(start: Row, open: Row[]): Row[] {
  const byHead = new Map(open.map(r => [r.head, r]))
  const down = [start]
  while (down.length < 20) {
    const parent = byHead.get(down[0]!.base)
    if (!parent || down.includes(parent)) break
    down.unshift(parent)
  }
  const up: Row[] = []
  const seen = new Set(down.map(r => r.head))
  const queue = [start.head]
  while (queue.length > 0 && up.length < 12) {
    const head = queue.shift()!
    for (const child of open.filter(r => r.base === head).toSorted((x, y) => x.number - y.number)) {
      if (seen.has(child.head)) continue
      seen.add(child.head)
      up.push(child)
      queue.push(child.head)
    }
  }
  return [...down, ...up]
}

/** The newest build per environment for each branch, from the deployments pipeline. */
async function deployments(run: Run, pipeline: string, branches: string[]): Promise<Map<string, Deploy[]>> {
  const found = new Map<string, Deploy[]>()
  if (!SAFE_NAME.test(pipeline)) return found
  const raw = await run('bk', ['build', 'list', '--pipeline', pipeline, '--branch', branches.join(','), '--limit', '40', '--json'])
  for (const build of raw ? (JSON.parse(raw) as any[]) : []) {
    const env: string = build.env?.BUILDKITE_GITHUB_DEPLOYMENT_ENVIRONMENT ?? 'deploy'
    const list = found.get(build.branch) ?? []
    if (list.some(d => d.env === env)) continue // newest first
    list.push({
      env,
      state: build.state,
      number: build.number,
      url: build.web_url,
      envUrl: build.meta_data?.['github_deployment_status:environment_url'] ?? null,
    })
    found.set(build.branch, list)
  }
  return found
}

const FAILED = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']

/** The newest run of each check: GitHub also lists the cancelled or failed runs a re-run replaced. */
export function latestChecks(contexts: any[]): any[] {
  const newest = new Map<string, any>()
  for (const check of contexts) {
    const run = check.checkSuite?.workflowRun
    const key = check.__typename === 'CheckRun' ? [run?.workflow?.name, run?.event, check.name].join('/') : `status/${check.context}`
    const known = newest.get(key)
    if (!known || String(check.startedAt ?? '') >= String(known.startedAt ?? '')) newest.set(key, check)
  }
  return [...newest.values()]
}

function toCi(rollup: any, checks: any[]): Ci {
  if (!rollup) return 'none'
  if (rollup.contexts.totalCount > rollup.contexts.nodes.length) return ciOf(rollup.state) // not all listed: trust GitHub
  const states = checks.map((c): Ci => {
    if (c.__typename !== 'CheckRun') return ciOf(c.state)
    if (c.status !== 'COMPLETED') return 'pending'
    return FAILED.includes(c.conclusion) ? 'failure' : 'success'
  })
  return states.includes('failure') ? 'failure' : states.includes('pending') ? 'pending' : 'success'
}

function toStackPr(row: Row, pr: any, branch: string, deploys: Deploy[], ignore: string[]): StackPr {
  const rollup = pr?.head?.nodes?.[0]?.commit?.statusCheckRollup
  const contexts = latestChecks(rollup?.contexts?.nodes ?? [])
  const status = (pattern: RegExp): any => contexts.find(c => c.__typename === 'StatusContext' && pattern.test(c.targetUrl ?? ''))
  const build = status(/^https:\/\/buildkite\.com\//)
  const issues: Issue[] = pr?.closingIssuesReferences?.nodes ?? []

  // Merged and closed PRs keep their size and issues; what only matters while open is left empty.
  const closed: StackPr = {
    number: row.number,
    state: row.state,
    title: row.title,
    url: row.url,
    branch: row.head,
    isDraft: row.draft,
    isCurrent: row.head === branch,
    ci: toCi(rollup, contexts),
    additions: pr?.additions ?? 0,
    deletions: pr?.deletions ?? 0,
    files: pr?.changedFiles ?? 0,
    commits: (pr?.commits?.nodes ?? []).map((c: any) => c.commit.messageHeadline),
    issues,
    review: null, threads: [], notes: [], build: null, failing: [], deploys: [], preview: null, merge: null, approvals: 0, queue: null,
  }
  if (row.state !== 'OPEN') return closed

  const threads: Thread[] = (pr?.reviewThreads?.nodes ?? [])
    .filter((t: any) => !t.isResolved && !t.isOutdated)
    .map((t: any) => {
      const comment = t.comments.nodes[0]
      return { path: t.path, line: t.line ?? null, author: comment?.author?.login ?? 'unknown', text: firstLine(comment?.body ?? ''), url: comment?.url ?? row.url }
    })
  const notes: Note[] = (pr?.comments?.nodes ?? [])
    .filter((n: any) => !ignore.some(marker => String(n.body ?? '').includes(`<!-- ${marker}`)))
    .map((n: any) => ({ author: n.author?.login ?? 'unknown', text: firstLine(n.body ?? ''), url: n.url ?? row.url }))
  const failing: Named[] = contexts
    .filter(c => c.__typename === 'CheckRun' && FAILED.includes(c.conclusion))
    .map(c => ({ name: c.name, url: c.detailsUrl ?? row.url }))
  const lower = (value: unknown): string => String(value).toLowerCase().replace(/_/g, ' ')

  return {
    ...closed,
    review: pr?.reviewDecision ?? null,
    threads,
    notes,
    failing,
    deploys,
    build: build ? { state: build.state, number: Number(/builds\/(\d+)/.exec(build.targetUrl)?.[1]) || null, url: build.targetUrl } : null,
    preview: status(/preview/i)?.targetUrl ?? null,
    merge: pr?.mergeStateStatus === 'DIRTY' ? 'conflicts' : pr?.mergeStateStatus === 'BEHIND' ? 'behind base' : null,
    approvals: (pr?.latestOpinionatedReviews?.nodes ?? []).filter((r: any) => r.state === 'APPROVED').length,
    queue: pr?.mergeQueueEntry
      ? `queued #${pr.mergeQueueEntry.position} (${lower(pr.mergeQueueEntry.state)})`
      : pr?.autoMergeRequest
        ? `auto-merge on (${lower(pr.autoMergeRequest.mergeMethod)})`
        : null,
  }
}

/** Everything about the branch and its stack, asked fresh. */
export async function readStack(run: Run, cwd: string, options: StackOptions): Promise<Data> {
  const [head, status, repoInfo] = await Promise.all([
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
    run('git', ['status', '--porcelain']),
    run('gh', ['repo', 'view', '--json', 'nameWithOwner']),
  ])
  const branch = head?.trim() || null
  const uncommitted = (status ?? '').split('\n').filter(Boolean).length
  const repo: string | null = repoInfo ? JSON.parse(repoInfo).nameWithOwner : null
  const data: Data = { cwd, repo, branch, base: null, stack: [], uncommitted, at: Date.now(), error: null }

  const [owner, name] = repo?.split('/') ?? []
  if (!branch) return { ...data, error: 'This folder is not a git repository.' }
  if (!owner || !name || !SAFE_NAME.test(owner) || !SAFE_NAME.test(name)) {
    return { ...data, error: 'No GitHub repository found for this folder (is gh logged in?).' }
  }

  const found = await run('gh', [
    'api', `repos/${repo}/pulls?state=all&head=${owner}:${encodeURIComponent(branch)}&per_page=5`,
    '--jq', `.[] | ${ROW}, state: (if .merged_at != null then "MERGED" elif .state == "open" then "OPEN" else "CLOSED" end)} | @json`,
  ])
  if (found === null) return { ...data, error: 'Could not look up the pull request (is gh logged in?).' }

  // GitHub ignores the head filter when nothing matches and lists unrelated PRs, so check the branch.
  const own = rows(found).filter(r => r.head === branch)
  const current = own.find(r => r.state === 'OPEN') ?? own[0]
  if (!current) return data

  let chain = await nativeStack(run, owner, name, current.number)
  if (chain.length === 0 && current.state === 'OPEN') {
    const open = await run('gh', [
      'api', '--paginate', `repos/${repo}/pulls?state=open&per_page=100`, '--jq', `.[] | ${ROW}, state: "OPEN"} | @json`,
    ])
    chain = walkStack(current, rows(open))
  }
  if (chain.length === 0) chain = [current]

  const query = chain.map(r => `p${r.number}:pullRequest(number:${r.number}){${FIELDS}}`).join(' ')
  const [raw, deploys] = await Promise.all([
    run('gh', ['api', 'graphql', '-f', `query=query{repository(owner:"${owner}",name:"${name}"){${query}}}`]),
    options.pipeline ? deployments(run, options.pipeline, chain.map(r => r.head)) : new Map<string, Deploy[]>(),
  ])
  const details = raw ? (JSON.parse(raw)?.data?.repository ?? {}) : {}

  return {
    ...data,
    base: current.base,
    // `chain` runs from the trunk up; the pane lists the top of the stack first.
    stack: chain.map(r => toStackPr(r, details[`p${r.number}`], branch, deploys.get(r.head) ?? [], options.ignore)).reverse(),
    error: raw ? null : 'Could not read the pull requests from GitHub.',
  }
}
