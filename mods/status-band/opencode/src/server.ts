import { execFile } from 'node:child_process'

import { Plugin } from '@opencode/plugin'

import type { Limits, Picked, Pr, Status } from '../gui/band.ts'
import { readClaude, readFrame, readHeaders } from './limits.ts'
import type { Reported } from './limits.ts'
import { readPr, readWorktree } from './read.ts'
import type { Run } from './read.ts'
import { StatusBand } from './rpc.ts'

const STALE_MS = 110_000 // clients ask every minute; GitHub is asked every other time
const CHANGES_PR = /\b(gh\s+(pr|stack)|git\s+(push|checkout|switch|worktree|commit|merge))\b/

// The desktop app's server may start without the shell's PATH.
const PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':')

const runIn = (cwd: string): Run => (program, args) =>
  new Promise(resolve => {
    execFile(program, args, { cwd, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 20_000 }, (error, stdout) =>
      resolve(error ? null : stdout),
    )
  })

type Repo = { worktree: string | null; pr: Pr | null; at: number }
type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

const NOTHING: Limits = { windows: [], credits: null, isUsingExtra: false, refused: null }

const total = (t: Tokens): number => t.input + t.output + t.reasoning + t.cache.read + t.cache.write

export default Plugin.define({
  id: 'status-band',
  async setup(ctx) {
    const repos = new Map<string, Repo>() // by session, for sessions a client has asked about
    const reading = new Map<string, Promise<Repo>>()

    async function readRepo(sessionID: string, cwd: string): Promise<Repo> {
      const run = runIn(cwd)
      const [worktree, pr] = await Promise.all([readWorktree(run), readPr(run)])
      // A failed lookup keeps the last answer.
      const repo = { worktree, pr: pr === undefined ? (repos.get(sessionID)?.pr ?? null) : pr, at: Date.now() }
      repos.set(sessionID, repo)
      return repo
    }

    function repoOf(sessionID: string, cwd: string): Promise<Repo> | Repo {
      const known = repos.get(sessionID)
      if (known && Date.now() - known.at < STALE_MS) return known
      const running = reading.get(sessionID) ?? readRepo(sessionID, cwd).finally(() => reading.delete(sessionID))
      reading.set(sessionID, running)
      return running
    }

    // Limits belong to a login, so they are kept by login and shared by every session and folder that uses it.
    async function keyOf(providerID: string, credentialID: string | undefined): Promise<string> {
      const connection = credentialID ? undefined : await ctx.integration.connection.active(providerID)
      return `usage/${credentialID ?? (connection?.type === 'credential' ? connection.id : providerID)}`
    }
    const limitsAt = async (key: string): Promise<Limits | null> => ((await ctx.storage.get(key)) as Limits | undefined) ?? null

    // Claude Code reports its limits when a step ends. Others send them along with the reply, so they wait here until then.
    const reported = new Map<string, Reported>() // by session
    const keep = (event: { sessionID: string; kind: string }, limits: Reported | null): void => {
      if (limits && event.kind === 'primary') reported.set(event.sessionID, limits)
    }
    for (const providerID of ['github-copilot', 'openai'])
      await ctx.session.hook('http.response', event => keep(event, readHeaders(event.response.headers)), { providerID })
    await ctx.session.hook('experimental.ws.receive', event => keep(event, readFrame(event.frame)), { providerID: 'openai' })

    async function status({ sessionID, model: picked }: { sessionID: string; model?: Picked }): Promise<Status> {
      const session = await ctx.session.get({ sessionID })
      const [messages, models, repo] = await Promise.all([
        ctx.session.context({ sessionID }),
        ctx.model.list(),
        repoOf(sessionID, session.location.directory),
      ])
      const last = messages.findLast(m => m.type === 'assistant' && m.tokens !== undefined)
      const step = last?.type === 'assistant' ? last : undefined
      const used = picked ?? session.model ?? step?.model
      const model = models.data.find(m => m.providerID === used?.providerID && m.id === used.id)
      const login = step?.model.providerID === used?.providerID ? step?.credentialID : undefined
      return {
        model: model?.name.replace(/^Claude /, '') ?? used?.id ?? null,
        effort: used?.variant && used.variant !== 'default' ? used.variant : null,
        tokens: step?.tokens ? total(step.tokens) : 0,
        window: model?.limit.context || null,
        limits: used ? await limitsAt(await keyOf(used.providerID, login)) : null,
        cost: session.cost,
        worktree: repo.worktree,
        pr: repo.pr,
      }
    }

    const registration = await ctx.rpc.register(StatusBand, {
      status: async input => ({ ...(await status(input as { sessionID: string; model?: Picked })) }),
    })
    const changed = (sessionID: string): Promise<void> => registration.events.emit('updated', { sessionID })

    const stop = new AbortController()
    const logins = new Map<string, { providerID: string; credentialID?: string }>() // the login of each running step, by message
    const calls = new Set<string>() // running commands that may change the pull request
    const follow = async (): Promise<void> => {
      const events = ctx.event.subscribe({
        types: [
          'session.step.started', 'session.step.ended', 'session.step.failed', 'session.model.selected',
          'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.deleted',
        ],
        signal: stop.signal,
      })
      for await (const event of events) {
        const { sessionID } = event.data
        switch (event.type) {
          case 'session.step.started':
            logins.set(event.data.assistantMessageID, { providerID: event.data.model.providerID, credentialID: event.data.credentialID })
            break
          case 'session.step.failed':
          case 'session.step.ended': {
            const login = logins.get(event.data.assistantMessageID)
            const news = readClaude(event.data.native) ?? reported.get(sessionID)
            logins.delete(event.data.assistantMessageID)
            reported.delete(sessionID)
            const error = event.type === 'session.step.failed' ? event.data.error : undefined
            if (login && (!error || error.type === 'provider.quota')) {
              const key = await keyOf(login.providerID, login.credentialID)
              const known = await limitsAt(key)
              const refused = error ? { until: error.retryAfterMs === undefined ? null : Date.now() + error.retryAfterMs } : null
              // Most providers say nothing about limits, which leaves nothing to write down.
              if (news || refused || known?.refused) await ctx.storage.set(key, { ...NOTHING, ...known, ...news, refused })
            }
            if (repos.has(sessionID)) await changed(sessionID)
            break
          }
          case 'session.model.selected':
            if (repos.has(sessionID)) await changed(sessionID)
            break
          case 'session.tool.called':
            if (repos.has(sessionID) && CHANGES_PR.test(String(event.data.input.command ?? ''))) calls.add(event.data.id)
            break
          case 'session.tool.success':
          case 'session.tool.failed': {
            const repo = repos.get(sessionID)
            if (!calls.delete(event.data.id) || !repo) break
            repo.at = 0
            await changed(sessionID)
            break
          }
          case 'session.deleted':
            repos.delete(sessionID)
            reported.delete(sessionID)
        }
      }
    }
    follow().catch(error => {
      if (!stop.signal.aborted) console.error('status-band: event stream ended', error)
    })

    return () => stop.abort()
  },
})
