import plugin from '@opencode/plugin'
import ui from '@opencode/ui'

import { footer, mergedCount, sections, shortPath, stamp } from './model'
import type { Job, Line, Section, Snapshot, Tone } from './model'

const PANEL = 'main'
const POLL_SECONDS = 120

// Font sizes in points; the chat beside the pane is drawn at about TEXT.
const TEXT = 14
const TITLE = 15
const SMALL = 13

const COLOR: Record<Exclude<Tone, 'merged'>, Color> = {
  strong: 'text-strong',
  base: 'text-base',
  muted: 'text-weak',
  success: 'status-success',
  danger: 'status-danger',
  warning: 'status-warning',
  info: 'text-interactive',
}
// The theme has no purple meant for text, so this is GitHub's own merged colour.
const colorOf = (view: View, tone: Tone = 'base'): Color => (tone === 'merged' ? ui.hex(view.dark ? '#A371F7' : '#8250DF') : COLOR[tone])

type Loaded = { snapshot: Snapshot | null; jobs: Job[]; error: string | null; isLoading: boolean; isOutdated: boolean }

export default plugin.defineWindow(ctx => {
  const Layout = ctx.GetService('Layout')
  const Links = ctx.GetService('Links')
  const Server = ctx.GetService('Server')
  const Sessions = ctx.GetService('Sessions')
  const Store = ctx.GetService('Store')
  const Terminal = ctx.GetService('Terminal')
  const Toast = ctx.GetService('Toast')

  const showMerged = Store.Value('show-merged', true)
  const changed = ctx.CreateSignal()
  const loaded = new Map<string, Loaded>()

  const entry = (sessionId: string): Loaded => {
    const known = loaded.get(sessionId)
    if (known) return known
    const fresh: Loaded = { snapshot: null, jobs: [], error: null, isLoading: false, isOutdated: false }
    loaded.set(sessionId, fresh)
    return fresh
  }

  // Requests go to the server and folder that own the session, which may not be this machine's.
  const target = (sessionId: string): ServerRequestOptions => {
    const session = Sessions.Get(sessionId)
    return session ? { server: session.serverId, directory: session.directory, timeout: 120 } : { timeout: 120 }
  }

  // The app hands back the response body as it is, with the method's answer under `output`.
  const rpc = async <T>(sessionId: string, method: string): Promise<{ output?: T; error: string }> => {
    const res = await Server.RpcAsync<{ output: T }>('session-pane', method, { sessionID: sessionId }, target(sessionId))
    if (res.ok && res.json) return { output: res.json.output, error: '' }
    return { error: res.error ?? `The server part of session-pane did not answer (${res.status}).` }
  }

  async function call(sessionId: string, method: 'snapshot' | 'refresh' | 'summarise'): Promise<void> {
    const state = entry(sessionId)
    if (method === 'snapshot') {
      if (state.isLoading) {
        state.isOutdated = true // asked again meanwhile: read once more when this one lands
        return
      }
      state.isLoading = true
    }
    const { output, error } = await rpc<Snapshot>(sessionId, method)
    if (method === 'snapshot') state.isLoading = false
    if (output) {
      state.snapshot = output
      state.error = null
    } else {
      state.error = error
    }
    changed.Fire()
    if (method === 'snapshot' && state.isOutdated) {
      state.isOutdated = false
      await call(sessionId, 'snapshot')
    }
  }

  async function loadJobs(sessionId: string): Promise<void> {
    const query = `sessionID=${Server.EncodeUri(sessionId)}&status=running&descendants=true`
    const res = await Server.RequestAsync<{ data: Job[] }>('GET', `/api/experimental/job?${query}`, undefined, target(sessionId))
    if (!res.ok || !res.json) return
    entry(sessionId).jobs = res.json.data
    changed.Fire()
  }

  const load = (sessionId: string): void => {
    task.spawn(() => call(sessionId, 'snapshot'))
    task.spawn(() => loadJobs(sessionId))
  }

  // The app's own terminal for the session: the one it has, or a new one in the session's folder.
  async function openTerminal(sessionId: string): Promise<void> {
    const { id } = await Terminal.OpenAsync(sessionId)
    if (id) Terminal.Select(sessionId, id, true)
    else Toast.Error('Could not open a terminal for this session')
  }

  Server.OnEvent<{ sessionID: string }>('rpc.session-pane.updated', { server: '*' }).Connect(event => {
    if (loaded.has(event.data.sessionID)) load(event.data.sessionID)
  })
  Server.OnEvent<{ info: { sessionID: string } }>('experimental.job.updated', { server: '*' }).Connect(() => {
    // The job may belong to a subagent of a session on show, so ask again for the one on screen.
    const routed = Sessions.Routed()
    if (routed && loaded.has(routed.id)) task.spawn(() => loadJobs(routed.id))
  })
  task.spawn(async () => {
    for (;;) {
      await task.wait(POLL_SECONDS)
      const routed = Sessions.Routed()
      if (routed && loaded.has(routed.id) && Layout.RegionOpen(routed.id)) load(routed.id)
    }
  })

  function drawLine(view: View, line: Line, key: string): UiNode {
    const { href } = line
    const spans = line.spans.map(s => ({
      text: s.text,
      color: colorOf(view, s.tone),
      ...(s.bold ? { bold: true } : {}),
      ...(s.href ? { href: s.href } : {}),
    }))
    const text = ui.rich(spans, {
      size: TEXT,
      grow: 1,
      shrink: true,
      ...(line.wrap ? { wrap: true } : { truncate: true }),
      onLink: view.Handler(event => {
        if (event.href) Links.Open({ href: event.href })
      }),
    })
    return ui.row(
      {
        key,
        w: 'full',
        align: 'center',
        pr: 6,
        py: 2,
        radius: 4,
        pl: line.depth ? 42 : line.marked === undefined ? 6 : 4,
        mt: line.gap ? 6 : 0,
        ...(href
          ? {
              hover: 'surface-hover' as const,
              cursor: 'pointer' as const,
              role: 'link' as const,
              label: line.spans.map(s => s.text).join(''),
              onPress: view.Handler(() => {
                Links.Open({ href })
              }),
            }
          : {}),
      },
      [
        line.marked === undefined ? null : ui.box({ w: 20, shrink: false }, [line.marked ? ui.icon('chevron-right', { size: 16, color: 'text-interactive' }) : null]),
        text,
      ],
    )
  }

  const heading = (title: string, count: number | undefined, trailing: (UiNode | null)[] = []): UiNode =>
    ui.row({ w: 'full', px: 6, gap: 6, align: 'center', minH: 24 }, [
      ui.text(title, { size: TITLE, weight: 'semibold', color: 'text-strong' }),
      count === undefined ? null : ui.text(count, { size: TEXT, color: 'text-weak', tabular: true }),
      ui.spacer(),
      ...trailing,
    ])

  function drawSection(view: View, section: Section, snapshot: Snapshot): UiNode {
    const merged = snapshot.data ? mergedCount(snapshot.data) : 0
    const toggle =
      section.id === 'changes' && merged > 0
        ? ui.button({
            key: 'merged',
            text: `${showMerged.Get() ? 'Hide' : 'Show'} merged · ${merged}`,
            size: 'normal',
            variant: 'ghost',
            onPress: view.Handler(() => showMerged.Set(!showMerged.Get())),
          })
        : null
    return ui.col({ key: section.id, w: 'full' }, [
      heading(section.title, section.count, [toggle]),
      ...section.lines.map((line, index) => drawLine(view, line, `${section.id}-${index}`)),
    ])
  }

  function draw(view: View, sessionId: string, directory: string, cost: number | undefined): UiNode {
    const { snapshot, jobs, error } = entry(sessionId)
    const problem = (text: string): UiNode => ui.text(text, { size: TEXT, px: 6, color: 'status-danger', wrap: true })
    const data = snapshot?.data
    const summary = snapshot?.summary

    return ui.col({ w: 'full', h: 'full', scrollY: true, pad: 10, gap: 14, fill: 'bg-base' }, [
      ui.col({ w: 'full', gap: 2 }, [
        ui.text(shortPath(data?.cwd ?? directory), { size: TITLE, px: 6, weight: 'semibold', color: 'text-strong', truncate: true, help: data?.cwd ?? directory }),
        ui.row({ w: 'full', px: 6, gap: 6, align: 'center' }, [
          ui.icon('branch', { size: 16, color: 'text-weak' }),
          ui.text(data ? `${data.branch ?? 'no branch'}${data.base ? ` ← ${data.base}` : ''}` : '…', { size: TEXT, color: 'text-interactive', truncate: true, grow: 1, shrink: true }),
          Terminal.Available()
            ? ui.button({
                key: 'terminal',
                text: 'Open in Terminal',
                size: 'normal',
                variant: 'ghost',
                onPress: view.Handler(() => openTerminal(sessionId)),
              })
            : null,
        ]),
      ]),
      error ? problem(error) : null,
      data?.error ? problem(data.error) : null,
      snapshot && summary
        ? ui.col({ key: 'summary', w: 'full', gap: 2 }, [
            heading('Summary', undefined, [
              summary.at > 0 ? ui.text(stamp(summary.at), { size: SMALL, color: 'text-weak' }) : null,
              ui.button({
                key: 'regenerate',
                text: 'Regenerate',
                size: 'normal',
                variant: 'ghost',
                loading: summary.isBusy,
                onPress: view.Handler(() => call(sessionId, 'summarise')),
              }),
            ]),
            ui.text(summary.text ?? (summary.isBusy ? 'Writing summary…' : 'No summary yet.'), {
              size: TEXT,
              px: 6,
              lineHeight: 21,
              color: summary.text ? 'text-base' : 'text-weak',
              wrap: true,
              selectable: true,
            }),
            summary.error ? problem(summary.error) : null,
          ])
        : null,
      ...(snapshot ? sections(snapshot, jobs, showMerged.Get()).map(section => drawSection(view, section, snapshot)) : []),
      snapshot
        ? ui.col({ key: 'session', w: 'full' }, [
            heading('Session', undefined, [
              ui.button({
                key: 'refresh',
                text: 'Refresh',
                size: 'normal',
                variant: 'ghost',
                loading: snapshot.isRefreshing,
                onPress: view.Handler(() => call(sessionId, 'refresh')),
              }),
            ]),
            ui.text(footer(snapshot, cost), { size: TEXT, px: 6, color: 'text-weak' }),
          ])
        : error
          ? null
          : ui.text('Loading…', { size: TEXT, px: 6, color: 'text-weak' }),
    ])
  }

  ctx.AddCommand({
    id: 'toggle',
    title: 'Session pane: Toggle',
    description: 'Branch, PR stack, CI, deployments, comments and background work',
    slash: { name: 'session-pane' },
    requiresSession: true,
    run: () => Layout.TogglePanel(PANEL),
  })

  ctx.AddPanel({
    id: PANEL,
    title: 'Session',
    description: 'PR stack, CI, comments and background work',
    icon: 'branch',
    mobile: { kind: 'drawer', title: 'Session', order: 50 },
    onFocus: props => load(props.sessionId),
    render: (view, props) => {
      const session = Sessions.Get(props.sessionId)
      const state = entry(props.sessionId)
      if (!state.snapshot && !state.error && !state.isLoading) task.defer(() => load(props.sessionId))
      const version = [props.sessionId, changed.Version(), showMerged.Version(), session?.cost ?? '', props.directory, Terminal.Available()].join(':')
      return view.Memo('session-pane', version, () => draw(view, props.sessionId, props.directory, session?.cost))
    },
  })
})
