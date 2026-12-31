/** @jsxImportSource @opentui/solid */
import { execFile } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'

import { Plugin, usePlugin } from '@opencode/plugin/tui'
import type { Context } from '@opencode/plugin/tui/context'
import type { RGBA } from '@opentui/core'
import { createEffect, createMemo, createSignal, For, on, onCleanup } from 'solid-js'

import { RETRY_SECONDS, segments } from '../gui/band.ts'
import type { Status, Tone } from '../gui/band.ts'
import { StatusBand } from './rpc.ts'

const POLL_MS = 60_000

const openLink = (href: string): void => {
  if (!/^https?:\/\//.test(href)) return
  execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [href], () => {})
}

async function read(context: Context, sessionID: string): Promise<Status> {
  const directory = context.data.session.get(sessionID)?.location.directory
  const picked = context.ui.model.current()
  const model = picked && { providerID: picked.providerID, id: picked.modelID, ...(picked.variant ? { variant: picked.variant } : {}) }
  return (await context.client.rpc(StatusBand).status({ sessionID, ...(model ? { model } : {}) }, directory ? { location: { directory } } : undefined)) as Status
}

function Band(props: { sessionID: string }) {
  const context = usePlugin()
  const [status, setStatus] = createSignal<Status>()
  const [now, setNow] = createSignal(Date.now())

  let latest = 0
  async function load(): Promise<void> {
    const { sessionID } = props
    const request = ++latest
    try {
      const answer = await read(context, sessionID)
      if (request !== latest || sessionID !== props.sessionID) return // asked again, or another session is on screen by now
      setStatus(answer)
      setNow(Date.now())
    } catch {
      // leave the band as it was
    }
  }

  async function loadFirst(sessionID: string): Promise<void> {
    await load()
    for (const seconds of RETRY_SECONDS) {
      if (status() || sessionID !== props.sessionID) return
      await wait(seconds * 1000, undefined, { ref: false })
      await load()
    }
  }

  createEffect(
    on(() => props.sessionID, sessionID => {
      setStatus(undefined)
      void loadFirst(sessionID)
    }),
  )
  const picked = createMemo(() => {
    const model = context.ui.model.current()
    return model && [model.providerID, model.modelID, model.variant].join(' ')
  })
  createEffect(on(picked, () => void load(), { defer: true }))
  const timer = setInterval(() => {
    setNow(Date.now())
    void load()
  }, POLL_MS)
  const stop = context.client.rpc(StatusBand).events.on('updated', event => {
    if ((event.data as { sessionID: string }).sessionID === props.sessionID) void load()
  })
  onCleanup(() => {
    clearInterval(timer)
    stop()
  })

  const color = (tone: Tone): RGBA => {
    const { text, hue } = context.theme
    switch (tone) {
      case 'success': return text.feedback.success.base
      case 'info': return text.feedback.info.base
      case 'warning': return text.feedback.warning.base
      case 'danger': return text.feedback.error.base
      case 'merged': return hue.accent[500]
      case 'muted': return text.muted
      default: return text.base
    }
  }

  // Segments never shrink, so a narrow terminal cuts the row at its right edge instead of breaking one in two.
  return (
    <box flexDirection="row" height={status() ? 1 : 0} overflow="hidden" paddingLeft={1}>
      <For each={status() ? segments(status()!, now()) : []}>
        {(segment, index) => (
          <text wrapMode="none" flexShrink={0} onMouseUp={() => segment.href && openLink(segment.href)}>
            <span style={{ fg: color('muted') }}>{index() === 0 ? '' : ' | '}</span>
            <For each={segment.spans}>{span => <span style={{ fg: color(span.tone) }}>{span.text}</span>}</For>
          </text>
        )}
      </For>
    </box>
  )
}

export default Plugin.define({
  id: 'status-band.tui',
  setup(context) {
    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'status-band.open-pr',
          title: 'Open pull request',
          group: 'Session',
          palette: true,
          slash: { name: 'open-pr' },
          run: async () => {
            const route = context.ui.router.current()
            if (route.type !== 'session') return context.ui.toast.show({ message: 'Open a session first.' })
            const { pr } = await read(context, route.sessionID)
            if (pr) openLink(pr.url)
            else context.ui.toast.show({ message: 'No pull request found for the current branch.' })
          },
        },
      ],
    }))
    return context.ui.slot({ append: 'session.composer.top', render: props => <Band sessionID={props.sessionID} /> })
  },
})
