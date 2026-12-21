export type Limit = { kind: string; pct: number; resetsAt?: string }
export type Extra = { used: number; limit: number; pct: number }
export type Pr = { number: number; state: string; isDraft: boolean; url: string }
export type Snap = {
  model: string
  tokens: number
  window: number
  percent: number
  effort: string
  worktree: string | null
  cwd: string
  limits: Limit[]
  extra: Extra | null
  pr: Pr | null
}

declare module 'claude-code' {
  interface PluginState {
    'status-band': { snap: Snap | null }
  }
}
