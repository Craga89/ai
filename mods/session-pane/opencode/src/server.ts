import { execFile } from 'node:child_process'

import type { AutomationInfo } from '@opencode/client'
import { Plugin } from '@opencode/plugin'

import type { Data, Schedule, Snapshot, Summary } from '../gui/model.ts'
import { SessionPane } from './rpc.ts'
import { readStack } from './stack.ts'
import type { Run } from './stack.ts'
import { digest, prompt } from './summary.ts'
import { openInWarp } from './warp.ts'

const STALE_MS = 110_000 // clients ask every two minutes
const WATCHED_MS = 5 * 60_000 // a session nobody has asked about for this long is left alone
const DAY_MS = 24 * 60 * 60_000
const CHANGES_PR = /\b(gh\s+(pr|stack)|git\s+(push|checkout|switch|worktree|commit|merge|rebase))\b/

// The desktop app's server may start without the shell's PATH.
const PATH = ['/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':')

const runIn = (cwd: string): Run => (program, args) =>
  new Promise(resolve => {
    execFile(
      program,
      args,
      { cwd, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout),
    )
  })

interface State {
  data: Data | null
  summary: Summary
  schedules: Schedule[]
  askedAt: number
  refreshing: Promise<void> | null
}

function toSchedule(a: AutomationInfo): Schedule {
  const t = a.trigger
  const when = t.type === 'cron' ? t.cron : t.type === 'every' ? `every ${t.every}` : t.type === 'at' ? t.at : `on ${t.server} ${t.event}`
  return { id: a.id, name: a.name, when, repeats: t.type !== 'at', paused: a.status === 'paused' }
}

function toModel(option: unknown): { providerID: string; id: string } | undefined {
  if (typeof option !== 'string') return undefined
  const slash = option.indexOf('/')
  return slash > 0 ? { providerID: option.slice(0, slash), id: option.slice(slash + 1) } : undefined
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export default Plugin.define({
  id: 'session-pane',
  async setup(ctx) {
    const text = (name: string): string => (typeof ctx.options[name] === 'string' ? (ctx.options[name] as string) : '')
    const pipeline = text('deploymentsPipeline')
    const ignore = text('ignoreCommentMarkers').split(',').map(m => m.trim()).filter(Boolean)
    const warpMode = text('warpOpenMode') === 'tab' ? 'tab' : 'split'
    const warp = process.platform === 'darwin' ? warpMode : null
    const model = toModel(ctx.options.summaryModel)

    const states = new Map<string, State>()

    async function stateOf(sessionID: string): Promise<State> {
      const known = states.get(sessionID)
      if (known) return known
      const saved = (await ctx.storage.get(`summary/${sessionID}`)) as { text: string; at: number } | undefined
      const state: State = states.get(sessionID) ?? {
        data: null,
        summary: { text: saved?.text ?? null, at: saved?.at ?? 0, isBusy: false, error: null },
        schedules: [],
        askedAt: 0,
        refreshing: null,
      }
      states.set(sessionID, state)
      return state
    }

    const view = (state: State): Snapshot => ({
      data: state.data,
      summary: state.summary,
      schedules: state.schedules,
      isRefreshing: state.refreshing !== null,
      warp,
    })

    const changed = (sessionID: string): Promise<void> => registration.events.emit('updated', { sessionID })

    async function read(sessionID: string, state: State): Promise<void> {
      try {
        const { location } = await ctx.session.get({ sessionID })
        const [data, automations] = await Promise.all([
          readStack(runIn(location.directory), location.directory, { pipeline, ignore }),
          ctx.experimental.automation.list({ sessionID }).catch(() => []),
        ])
        // A failed lookup keeps the last stack on screen, under the error.
        const kept = data.error && state.data?.branch === data.branch ? { stack: state.data.stack, base: state.data.base } : {}
        state.data = { ...data, ...kept }
        state.schedules = automations.filter(a => a.status !== 'done').map(toSchedule)
      } catch (error) {
        if (state.data) state.data = { ...state.data, at: Date.now(), error: `Refresh failed: ${reason(error)}` }
        else throw error
      }
    }

    // Callers that arrive during a refresh share it.
    function refresh(sessionID: string, state: State): Promise<void> {
      state.refreshing ??= read(sessionID, state).finally(() => {
        state.refreshing = null
        void changed(sessionID)
        // Written unasked at most once a day, and not retried after a failure: that is what Regenerate is for.
        if (!state.summary.error && Date.now() - state.summary.at > DAY_MS) void summarise(sessionID, state)
      })
      return state.refreshing
    }

    async function summarise(sessionID: string, state: State): Promise<void> {
      if (state.summary.isBusy || !state.data) return
      const { data } = state
      const run = runIn(data.cwd)
      state.summary = { ...state.summary, isBusy: true, error: null }
      void changed(sessionID)
      try {
        const [session, messages] = await Promise.all([ctx.session.get({ sessionID }), ctx.session.context({ sessionID })])
        const since = new Date(session.time.created).toISOString()
        const [commits, diffStat] = await Promise.all([
          run('git', ['log', `--since=${since}`, '--format=%h %s', '-n', '30']),
          run('git', ['diff', '--stat', 'HEAD']),
        ])
        const conversation = digest(messages)
        if (conversation.isEmpty && !commits?.trim() && data.uncommitted === 0) {
          state.summary = { text: 'Nothing has changed in this session yet.', at: 0, isBusy: false, error: null }
          return
        }
        // Never the server's default model: the session's content only goes to a provider the user chose.
        const used = model ?? session.model ?? messages.findLast(m => m.type === 'assistant')?.model
        if (!used) {
          state.summary = { ...state.summary, isBusy: false }
          return
        }
        const reply = await ctx.experimental.generate.text({
          model: { providerID: used.providerID, id: used.id },
          prompt: prompt(conversation, data, commits?.trim() ?? '', diffStat?.trim() ?? ''),
        })
        const written = { text: reply.text.trim(), at: Date.now() }
        state.summary = { ...written, isBusy: false, error: null }
        await ctx.storage.set(`summary/${sessionID}`, written)
      } catch (error) {
        state.summary = { ...state.summary, isBusy: false, error: `Summary failed: ${reason(error)}` }
      } finally {
        void changed(sessionID)
      }
    }

    const registration = await ctx.rpc.register(SessionPane, {
      snapshot: async input => {
        const { sessionID } = input as { sessionID: string }
        const state = await stateOf(sessionID)
        state.askedAt = Date.now()
        if (!state.data || Date.now() - state.data.at > STALE_MS) {
          const refreshed = refresh(sessionID, state)
          if (state.data) refreshed.catch(() => {})
          else await refreshed
        }
        return { ...view(state) }
      },
      refresh: async input => {
        const { sessionID } = input as { sessionID: string }
        const state = await stateOf(sessionID)
        state.askedAt = Date.now()
        await refresh(sessionID, state)
        return { ...view(state) }
      },
      summarise: async input => {
        const { sessionID } = input as { sessionID: string }
        const state = await stateOf(sessionID)
        if (!state.data) await refresh(sessionID, state)
        await summarise(sessionID, state)
        return { ...view(state) }
      },
      warp: async input => {
        const { sessionID } = input as { sessionID: string }
        if (!warp) return { message: 'Warp can only be opened on macOS.' }
        const { location } = await ctx.session.get({ sessionID })
        return { message: await openInWarp(runIn(location.directory), location.directory, warp) }
      },
    })

    // Refresh a session someone is looking at when a turn ends or a git/gh command finishes.
    const stop = new AbortController()
    const calls = new Set<string>()
    const follow = async (): Promise<void> => {
      const events = ctx.event.subscribe({
        types: [
          'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
          'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.deleted',
        ],
        signal: stop.signal,
      })
      for await (const event of events) {
        const { sessionID } = event.data
        const state = states.get(sessionID)
        if (!state) continue
        if (event.type === 'session.deleted') {
          states.delete(sessionID)
          await ctx.storage.remove(`summary/${sessionID}`)
          continue
        }
        if (event.type === 'session.tool.called') {
          if (CHANGES_PR.test(String(event.data.input.command ?? ''))) calls.add(event.data.id)
          continue
        }
        if ((event.type === 'session.tool.success' || event.type === 'session.tool.failed') && !calls.delete(event.data.id)) continue
        if (Date.now() - state.askedAt < WATCHED_MS) refresh(sessionID, state).catch(() => {})
      }
    }
    follow().catch(error => {
      if (!stop.signal.aborted) console.error('session-pane: event stream ended', error)
    })

    return () => stop.abort()
  },
})
