import type { Run } from './stack.ts'

const encode = (folder: string): string => encodeURIComponent(folder).replace(/%2F/g, '/')

/**
 * Splits the focused Warp pane at `folder` through Hammerspoon's warp-split handler (see
 * hammerspoon/warp-split.lua), or opens a new Warp tab when that is not available. Answers what
 * happened, for a toast.
 */
export async function openInWarp(run: Run, folder: string, mode: 'split' | 'tab'): Promise<string> {
  if (mode === 'split') {
    const ready = await run('sh', ['-c', 'pgrep -x Hammerspoon >/dev/null && test -f "$HOME/.hammerspoon/warp-split.ready"'])
    if (ready !== null && (await run('open', ['-g', `hammerspoon://warp-split?path=${encode(folder)}`])) !== null) {
      return 'Asked Hammerspoon to split a Warp pane.'
    }
  }
  if ((await run('open', [`warp://action/new_tab?path=${encode(folder)}`])) === null) return 'Could not open Warp.'
  return mode === 'split' ? 'Hammerspoon’s warp-split handler is not running: opened a new Warp tab instead.' : 'Opened a new Warp tab.'
}
