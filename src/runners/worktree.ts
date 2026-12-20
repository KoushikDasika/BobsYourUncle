import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export class WorktreeError extends Error {
  override name = 'WorktreeError'
}

/** Where byu keeps its worktrees: `<root>/.byu/worktrees`. */
export function worktreesDir(root: string): string {
  return path.join(root, '.byu', 'worktrees')
}

function gitRun(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    const err = e as { stderr?: string; message: string }
    throw new WorktreeError(`git ${args.join(' ')}: ${(err.stderr || err.message).trim()}`)
  }
}

/** True when `p` resolves to a path strictly inside `<root>/.byu/worktrees`. */
export function insideWorktrees(root: string, p: string): boolean {
  const base = path.resolve(worktreesDir(root))
  const real = (x: string) => {
    // Resolve symlinks on the deepest existing ancestor so a link cannot escape.
    let cur = path.resolve(x)
    const tail: string[] = []
    while (!existsSync(cur)) {
      const up = path.dirname(cur)
      if (up === cur) break
      tail.unshift(path.basename(cur))
      cur = up
    }
    return path.join(existsSync(cur) ? realpathSync(cur) : cur, ...tail)
  }
  const rel = path.relative(real(base), real(p))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Create a clean, detached worktree of `ref` at `<root>/.byu/worktrees/<name>`.
 * An old worktree of the same name is removed first.
 */
export function createWorktree(root: string, ref: string, name: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new WorktreeError(`bad worktree name ${JSON.stringify(name)}`)
  const dir = path.join(worktreesDir(root), name)
  if (existsSync(dir)) removeWorktree(root, dir)
  mkdirSync(worktreesDir(root), { recursive: true })
  gitRun(root, ['worktree', 'add', '--detach', '--force', dir, ref])
  return dir
}

/** Remove a worktree byu made. Refuses any path outside `<root>/.byu/worktrees`. */
export function removeWorktree(root: string, dir: string): void {
  if (!insideWorktrees(root, dir)) throw new WorktreeError(`refusing to remove ${dir}: not inside ${worktreesDir(root)}`)
  try {
    gitRun(root, ['worktree', 'remove', '--force', '--force', dir])
  } catch {
    // Not registered (or already half gone): delete the directory, still inside the guard.
    rmSync(dir, { recursive: true, force: true })
  }
  gitRun(root, ['worktree', 'prune'])
}
