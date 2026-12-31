import plugin from '@opencode/plugin'
import ui from '@opencode/ui'

import { RETRY_SECONDS, segments } from './band'
import type { Picked, Segment, Status, Tone } from './band'

const POLL_SECONDS = 60

const COLOR: Record<Exclude<Tone, 'merged'>, Color> = {
  strong: 'text-strong',
  base: 'text-base',
  muted: 'text-weak',
  success: 'status-success',
  info: 'text-interactive',
  warning: 'status-warning',
  danger: 'status-danger',
}
// The theme has no purple meant for text, so this is GitHub's own merged colour.
const colorOf = (view: View, tone: Tone): Color => (tone === 'merged' ? ui.hex(view.dark ? '#A371F7' : '#8250DF') : COLOR[tone])

type Loaded = { status: Status | null; picked: string; isLoading: boolean; isOutdated: boolean }

const keyOf = (picked: Picked | undefined): string => (picked ? [picked.providerID, picked.id, picked.variant].join(' ') : '')

export default plugin.defineWindow(ctx => {
  const Composer = ctx.GetService('Composer')
  const Links = ctx.GetService('Links')
  const Server = ctx.GetService('Server')
  const Sessions = ctx.GetService('Sessions')
  const Terminal = ctx.GetService('Terminal')
  const Toast = ctx.GetService('Toast')

  const changed = ctx.CreateSignal()
  const loaded = new Map<string, Loaded>()

  // Only the session on screen has a prompt to pick a model in.
  function pickedIn(sessionId: string): Picked | undefined {
    const model = Sessions.Routed()?.id === sessionId && Composer.Active() ? Composer.Model() : null
    return model ? { providerID: model.providerId, id: model.modelId, ...(model.variant ? { variant: model.variant } : {}) } : undefined
  }

  async function load(sessionId: string): Promise<void> {
    const state = loaded.get(sessionId) ?? { status: null, picked: '', isLoading: false, isOutdated: false }
    loaded.set(sessionId, state)
    if (state.isLoading) {
      state.isOutdated = true // asked again meanwhile: read once more when this one lands
      return
    }
    state.isLoading = true
    do {
      state.isOutdated = false
      const model = pickedIn(sessionId)
      state.picked = keyOf(model)
      // The request goes to the server and folder that own the session, which may not be this machine's.
      const session = Sessions.Get(sessionId)
      const target: ServerRequestOptions = session ? { server: session.serverId, directory: session.directory, timeout: 60 } : { timeout: 60 }
      const res = await Server.RpcAsync<{ output: Status }>('status-band', 'status', { sessionID: sessionId, ...(model ? { model } : {}) }, target)
      // A failed read leaves the band as it was.
      if (res.ok && res.json) state.status = res.json.output
      changed.Fire()
    } while (state.isOutdated)
    state.isLoading = false
  }

  async function loadFirst(sessionId: string): Promise<void> {
    if (loaded.has(sessionId)) return // the window can draw twice before this runs
    await load(sessionId)
    for (const seconds of RETRY_SECONDS) {
      if (loaded.get(sessionId)?.status) return
      await task.wait(seconds)
      await load(sessionId)
    }
  }

  Server.OnEvent<{ sessionID: string }>('rpc.status-band.updated', { server: '*' }).Connect(event => {
    if (event.data.sessionID === Sessions.Routed()?.id) task.spawn(() => load(event.data.sessionID))
  })
  task.spawn(async () => {
    for (;;) {
      await task.wait(POLL_SECONDS)
      const routed = Sessions.Routed()
      if (routed) await load(routed.id)
    }
  })

  // The app's own terminal for the session: the one it has, or a new one in the session's folder.
  async function openTerminal(sessionId: string): Promise<void> {
    const { id } = await Terminal.OpenAsync(sessionId)
    if (id) Terminal.Select(sessionId, id, true)
    else Toast.Error('Could not open a terminal for this session')
  }

  function pressOf(view: View, { id, href }: Segment, sessionId: string): Pick<UiBoxProps, 'role' | 'help' | 'onPress'> | null {
    if (href) return { role: 'link', onPress: view.Handler(() => void Links.Open({ href })) }
    if (id !== 'worktree' || !Terminal.Available()) return null
    return { role: 'button', help: 'Open in Terminal', onPress: view.Handler(() => openTerminal(sessionId)) }
  }

  function drawSegment(view: View, segment: Segment, sessionId: string): UiNode {
    const press = pressOf(view, segment, sessionId)
    const text = ui.rich(
      segment.spans.map(s => ({ text: s.text, color: colorOf(view, s.tone) })),
      { size: 13, tabular: true },
    )
    return ui.row(
      {
        key: segment.id,
        h: 'full',
        px: 8,
        align: 'center',
        shrink: false,
        ...(press ? { ...press, hover: 'surface-hover', cursor: 'pointer', label: segment.spans.map(s => s.text).join('') } : {}),
      },
      [text],
    )
  }

  ctx.AddSlot({
    id: 'band',
    at: 'window.bottom',
    render: (view, { sessionId }) => {
      if (!sessionId) return null
      const state = loaded.get(sessionId)
      const picked = keyOf(pickedIn(sessionId))
      if (!state) task.defer(() => loadFirst(sessionId))
      else if (state.picked !== picked) {
        state.picked = picked // once per pick, however often the window draws meanwhile
        task.defer(() => load(sessionId))
      }
      const status = state?.status
      if (!status) return null
      // The minute is part of the version so that a usage window disappears once it has reset.
      const version = [sessionId, changed.Version(), Math.floor(Date.now() / 60_000), Terminal.Available()].join(':')
      return view.Memo('band', version, () =>
        ui.row(
          { w: 'full', h: 28, px: 6, align: 'center', clip: true, shrink: false },
          segments(status, Date.now()).map(segment => drawSegment(view, segment, sessionId)),
        ),
      )
    },
  })

  ctx.AddCommand({
    id: 'open-pr',
    title: 'Open pull request',
    description: "Open the current branch's pull request in the browser",
    slash: { name: 'open-pr' },
    requiresSession: true,
    run: async () => {
      const routed = Sessions.Routed()
      if (!routed) return
      await load(routed.id)
      const pr = loaded.get(routed.id)?.status?.pr
      if (pr) Links.Open({ href: pr.url })
      else Toast.Info('No pull request found for the current branch.')
    },
  })
})
