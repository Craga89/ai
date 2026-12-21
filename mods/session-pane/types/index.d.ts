export type Thread = { path: string; line: number | null; author: string; text: string; url: string }
export type Note = { author: string; text: string; url: string }
export type Link = { name: string; url: string }
export type Issue = { number: number; title: string; url: string; state: string }
export type Deploy = { env: string; state: string; number: number; url: string }
export type StackPr = {
  number: number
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
    'session-pane': { data: Data | null }
  }
}
