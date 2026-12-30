/** @jsxImportSource @opentui/solid */
import { execFile } from 'node:child_process'

import { Plugin, usePlugin } from '@opencode/plugin/tui'
import type { PanelInput } from '@opencode/plugin/tui/context'
import type { RGBA } from '@opentui/core'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

import { footer, mergedCount, sections, shortPath, stamp } from '../gui/model.ts'
import type { Line, Snapshot, Tone } from '../gui/model.ts'
import { SessionPane } from './rpc.ts'

const PANEL = 'session-pane'
const POLL_MS = 120_000

const openLink = (href: string): void => {
  if (!/^https?:\/\//.test(href)) return
  execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [href], () => {})
}

function Pane(props: { panel: PanelInput }) {
  const context = usePlugin()
  const rpc = context.client.rpc(SessionPane)
  const [snapshot, setSnapshot] = createSignal<Snapshot>()
  const [error, setError] = createSignal<string>()
  const [settings, updateSettings] = context.storage.store('settings', { initial: { showMerged: true } })

  const input = (): { sessionID: string } => ({ sessionID: props.panel.sessionID })
  const options = () => {
    const directory = context.data.session.get(props.panel.sessionID)?.location.directory
    return directory ? { location: { directory } } : undefined
  }

  async function call(method: 'snapshot' | 'refresh' | 'summarise'): Promise<void> {
    const { sessionID } = input()
    try {
      const answer = (await rpc[method]({ sessionID }, options())) as Snapshot
      if (sessionID !== props.panel.sessionID) return // the panel moved to another session meanwhile
      setSnapshot(answer)
      setError(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function openWarp(): Promise<void> {
    try {
      const { message } = (await rpc.warp(input(), options())) as { message: string }
      context.ui.toast.show({ message })
    } catch (cause) {
      context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: 'error' })
    }
  }

  const toggleMerged = (): unknown => updateSettings(draft => void (draft.showMerged = !draft.showMerged))

  createEffect(() => {
    input() // again whenever the panel shows another session
    setSnapshot(undefined)
    void call('snapshot')
  })
  const timer = setInterval(() => void call('snapshot'), POLL_MS)
  const stop = rpc.events.on('updated', event => {
    if ((event.data as { sessionID: string }).sessionID === props.panel.sessionID) void call('snapshot')
  })
  onCleanup(() => {
    clearInterval(timer)
    stop()
  })

  context.keymap.layer(() => ({
    commands: [
      { id: 'session-pane.refresh', title: 'Refresh session pane', bind: 'r', run: () => void call('refresh') },
      { id: 'session-pane.summarise', title: 'Regenerate summary', bind: 's', run: () => void call('summarise') },
      { id: 'session-pane.merged', title: 'Show or hide merged PRs', bind: 'm', run: () => void toggleMerged() },
      { id: 'session-pane.warp', title: 'Open the folder in Warp', bind: 'w', enabled: () => !!snapshot()?.warp, run: () => void openWarp() },
      { id: 'session-pane.fullscreen', title: 'Full screen', bind: 'f', run: () => props.panel.toggleFullscreen() },
    ],
    bindings: ['session-pane.refresh', 'session-pane.summarise', 'session-pane.merged', 'session-pane.warp', 'session-pane.fullscreen'],
  }))

  const color = (tone: Tone = 'base'): RGBA => {
    const { text, hue } = context.theme
    switch (tone) {
      case 'success': return text.feedback.success.base
      case 'danger': return text.feedback.error.base
      case 'warning': return text.feedback.warning.base
      case 'info': return text.feedback.info.base
      case 'merged': return hue.accent[500]
      case 'muted': return text.muted
      default: return text.base
    }
  }

  const Action = (action: { label: string; run: () => void }) => (
    <text fg={context.theme.text.feedback.info.base} flexShrink={0} onMouseUp={action.run}>
      {action.label}
    </text>
  )

  const Heading = (heading: { title: string; count?: number; children?: any }) => (
    <box flexDirection="row" justifyContent="space-between">
      <text fg={context.theme.text.base}>
        <b>{heading.title}</b>
        <span style={{ fg: context.theme.text.muted }}>{heading.count === undefined ? '' : ` · ${heading.count}`}</span>
      </text>
      {heading.children}
    </box>
  )

  // A line with one link opens it on a click anywhere; one with several gives each its own target.
  const Row = (row: { line: Line }) => (
    <box flexDirection="row" flexWrap={row.line.wrap ? 'wrap' : 'no-wrap'} paddingLeft={(row.line.depth ?? 0) * 4} marginTop={row.line.gap ? 1 : 0}>
      <Show
        when={row.line.wrap}
        fallback={
          <text
            wrapMode="none"
            truncate
            onMouseUp={() => row.line.href && openLink(row.line.href)}
          >
            <span style={{ fg: color('info') }}>{row.line.marked === undefined ? '' : row.line.marked ? '▸ ' : '  '}</span>
            <For each={row.line.spans}>
              {span => <span style={{ fg: color(span.tone), bold: span.bold }}>{span.text}</span>}
            </For>
          </text>
        }
      >
        <For each={row.line.spans}>
          {span => (
            <text fg={color(span.tone)} onMouseUp={() => span.href && openLink(span.href)}>
              {span.text}
            </text>
          )}
        </For>
      </Show>
    </box>
  )

  const danger = (message: string) => <text fg={context.theme.text.feedback.error.base}>{message}</text>

  return (
    <scrollbox flexGrow={1} paddingLeft={1} paddingRight={1} focused={props.panel.focused}>
      <Show when={error()}>{message => danger(message())}</Show>
      <Show when={snapshot()} fallback={<text fg={context.theme.text.muted}>{error() ? '' : 'Loading…'}</text>}>
        {current => (
          <box flexDirection="column" gap={1}>
            <box flexDirection="column">
              <text fg={context.theme.text.base} wrapMode="none" truncate>
                <b>{shortPath(current().data?.cwd ?? '')}</b>
              </text>
              <box flexDirection="row" justifyContent="space-between">
                <text fg={context.theme.text.feedback.info.base} wrapMode="none" truncate flexShrink={1}>
                  {`⎇ ${current().data?.branch ?? 'no branch'}${current().data?.base ? ` ← ${current().data?.base}` : ''}`}
                </text>
                <Show when={current().warp}>
                  {mode => <Action label={mode() === 'split' ? ' [w] Split in Warp' : ' [w] Open in Warp'} run={() => void openWarp()} />}
                </Show>
              </box>
              <Show when={current().data?.error}>{message => danger(message())}</Show>
            </box>

            <box flexDirection="column">
              <Heading title="Summary">
                <Action
                  label={`${current().summary.at > 0 ? `${stamp(current().summary.at)}  ` : ''}[s] ${current().summary.isBusy ? 'Writing…' : 'Regenerate'}`}
                  run={() => void call('summarise')}
                />
              </Heading>
              <text fg={current().summary.text ? context.theme.text.base : context.theme.text.muted} wrapMode="word">
                {current().summary.text ?? (current().summary.isBusy ? 'Writing summary…' : 'No summary yet.')}
              </text>
              <Show when={current().summary.error}>{message => danger(message())}</Show>
            </box>

            <For each={sections(current(), context.data.job.list(props.panel.sessionID), settings.showMerged)}>
              {section => (
                <box flexDirection="column">
                  <Heading title={section.title} count={section.count}>
                    <Show when={section.id === 'changes' && current().data && mergedCount(current().data!) > 0}>
                      <Action label={`[m] ${settings.showMerged ? 'Hide' : 'Show'} merged · ${mergedCount(current().data!)}`} run={() => void toggleMerged()} />
                    </Show>
                  </Heading>
                  <For each={section.lines}>{line => <Row line={line} />}</For>
                </box>
              )}
            </For>

            <box flexDirection="column">
              <Heading title="Session">
                <Action label="[r] Refresh" run={() => void call('refresh')} />
              </Heading>
              <text fg={context.theme.text.muted}>{footer(current(), context.data.session.cost(props.panel.sessionID))}</text>
            </box>
          </box>
        )}
      </Show>
    </scrollbox>
  )
}

export default Plugin.define({
  id: 'session-pane.tui',
  setup(context) {
    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'session-pane.open',
          title: 'Session pane: Toggle',
          group: 'Session',
          palette: true,
          slash: { name: 'session-pane' },
          run: () => {
            if (context.ui.panel.current()?.name === PANEL) context.ui.panel.close()
            else if (!context.ui.panel.open(PANEL)) context.ui.toast.show({ message: 'Open a session first.' })
          },
        },
      ],
    }))
    return context.ui.slot({
      append: 'session.panel',
      render: panel => (
        <Show when={panel.name === PANEL}>
          <Pane panel={panel} />
        </Show>
      ),
    })
  },
})
