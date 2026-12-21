export type Thread = { path: string; line: number | null; author: string; text: string; url: string }
export type Note = { author: string; text: string; url: string }
export type Link = { name: string; url: string }
export type Issue = { number: number; title: string; url: string; state: string }
export type Deploy = { env: string; state: string; number: number; url: string; envUrl: string | null }
export type Task = { id: string; type: string; status: string; description: string }
export type Cron = { id: string; schedule: string; recurring: boolean; prompt: string }
export type Summary = { text: string | null; at: number; isBusy: boolean; error: string | null }
export type Work = { tasks: Task[]; crons: Cron[]; at: number }
export type Prefs = { showMerged: boolean }
export type StackPr = {
  number: number
  state: string
  title: string
  url: string
  branch: string
  isDraft: boolean
  isCurrent: boolean
  ci: 'success' | 'failure' | 'pending' | 'none'
  review: string | null
  additions: number
  deletions: number
  files: number
  commits: string[]
  threads: Thread[]
  notes: Note[]
  noteCount: number
  build: { state: string; number: number | null; url: string } | null
  failing: Link[]
  deploys: Deploy[]
  preview: string | null
  merge: string | null
  issues: Issue[]
  approvals: number
  queue: string | null
}
export type Data = {
  repo: string | null
  cwd: string | null
  branch: string | null
  base: string | null
  stack: StackPr[]
  uncommitted: number
  costUsd: number | null
  at: number
  error: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'session-pane': { data: Data | null; work: Work; summary: Summary; prefs: Prefs }
  }
}
