import { execFile } from 'node:child_process'

import { Plugin } from '@opencode/plugin'

import type { Limits, Pr, Status } from '../gui/band.ts'
import { readLimits, readPr, readWorktree } from './read.ts'
import type { Run } from './read.ts'
import { StatusBand } from './rpc.ts'

const CLAUDE = 'claude-agent'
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

    // Plan usage belongs to a Claude login, so it is kept by login and shared by every session and folder that uses it.
    async function limitsOf(credentialID: string | undefined): Promise<Limits | null> {
      const connection = credentialID ? undefined : await ctx.integration.connection.active(CLAUDE)
      const id = credentialID ?? (connection?.type === 'credential' ? connection.id : undefined)
      return id ? (((await ctx.storage.get(`limits/${id}`)) as Limits | undefined) ?? null) : null
    }

    async function status(sessionID: string): Promise<Status> {
      const session = await ctx.session.get({ sessionID })
      const [messages, models, repo] = await Promise.all([
        ctx.session.context({ sessionID }),
        ctx.model.list(),
        repoOf(sessionID, session.location.directory),
      ])
      const last = messages.findLast(m => m.type === 'assistant' && m.tokens !== undefined)
      const step = last?.type === 'assistant' ? last : undefined
      const used = session.model ?? step?.model
      const model = models.data.find(m => m.providerID === used?.providerID && m.id === used.id)
      const isClaude = used?.providerID === CLAUDE
      return {
        model: model?.name.replace(/^Claude /, '') ?? used?.id ?? null,
        effort: used?.variant && used.variant !== 'default' ? used.variant : null,
        tokens: step?.tokens ? total(step.tokens) : 0,
        window: model?.limit.context || null,
        limits: isClaude ? await limitsOf(step?.model.providerID === CLAUDE ? step.credentialID : undefined) : null,
        worktree: repo.worktree,
        pr: repo.pr,
      }
    }

    const registration = await ctx.rpc.register(StatusBand, {
      status: async input => ({ ...(await status((input as { sessionID: string }).sessionID)) }),
    })
    const changed = (sessionID: string): Promise<void> => registration.events.emit('updated', { sessionID })

    const stop = new AbortController()
    const logins = new Map<string, string>() // the Claude login of each running step, by message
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
            if (event.data.credentialID) logins.set(event.data.assistantMessageID, event.data.credentialID)
            break
          case 'session.step.failed':
            logins.delete(event.data.assistantMessageID)
            break
          case 'session.step.ended': {
            const login = logins.get(event.data.assistantMessageID)
            logins.delete(event.data.assistantMessageID)
            const limits = readLimits(event.data.native)
            if (login && limits) await ctx.storage.set(`limits/${login}`, limits)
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
        }
      }
    }
    follow().catch(error => {
      if (!stop.signal.aborted) console.error('status-band: event stream ended', error)
    })

    return () => stop.abort()
  },
})
