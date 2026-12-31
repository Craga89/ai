import type { Pr } from '../gui/band.ts'

/** Runs a program in the session's folder. Null when it fails. */
export type Run = (program: string, args: string[]) => Promise<string | null>

const TRUNK = new Set(['master', 'main'])

/** The linked worktree's folder name. Null in a main checkout or outside a repository. */
export async function readWorktree(run: Run): Promise<string | null> {
  const out = await run('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])
  const [gitDir, commonDir, root] = out?.trim().split('\n') ?? []
  return root && gitDir !== commonDir ? (root.split('/').at(-1) ?? null) : null
}

/** The branch's newest pull request. Undefined when GitHub could not be asked. */
export async function readPr(run: Run): Promise<Pr | null | undefined> {
  const branch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  if (!branch || branch === 'HEAD' || TRUNK.has(branch)) return null
  const found = await run('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json', 'number,state,isDraft,url'])
  return found === null ? undefined : ((JSON.parse(found) as Pr[])[0] ?? null)
}
