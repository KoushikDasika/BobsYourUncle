import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export class WorktreeError extends Error {
  override name = 'WorktreeError'
}

/** Where bbyu keeps its worktrees: `<root>/.bbyu/worktrees`. */
export function worktreesDir(root: string): string {
  return path.join(root, '.bbyu', 'worktrees')
}

function gitRun(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    const err = e as { stderr?: string; message: string }
    throw new WorktreeError(`git ${args.join(' ')}: ${(err.stderr || err.message).trim()}`)
  }
}

/** True when `p` resolves to a path strictly inside `<root>/.bbyu/worktrees`. */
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
 * Create a clean, detached worktree of `ref` at `<root>/.bbyu/worktrees/<name>`.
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

/** Remove a worktree bbyu made. Refuses any path outside `<root>/.bbyu/worktrees`. */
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

/**
 * Bring the uncommitted state of `root` into worktree `dir` (made at HEAD):
 * the tracked diff against HEAD, then untracked files that git does not ignore.
 */
export function applyWorkingChanges(root: string, dir: string): { patched: boolean; untracked: string[] } {
  if (!insideWorktrees(root, dir)) throw new WorktreeError(`refusing to patch ${dir}: not inside ${worktreesDir(root)}`)
  const diff = execFileSync('git', ['diff', 'HEAD', '--binary'], { cwd: root, maxBuffer: 1 << 30 })
  if (diff.length) {
    try {
      execFileSync('git', ['apply', '--whitespace=nowarn', '-'], { cwd: dir, input: diff, stdio: ['pipe', 'ignore', 'pipe'] })
    } catch (e) {
      throw new WorktreeError(`could not apply the working-tree diff: ${String((e as { stderr?: Buffer }).stderr ?? e).trim()}`)
    }
  }
  const untracked = untrackedFiles(root)
  for (const f of untracked) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    cpSync(path.join(root, f), path.join(dir, f))
  }
  return { patched: diff.length > 0, untracked }
}

/**
 * Untracked files git does not ignore, relative to the repo root. bbyu's own
 * `.bbyu/` never counts, ignored or not: it holds the store and the worktrees
 * themselves, so copying it would copy a worktree into itself.
 */
export function untrackedFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ':(exclude).bbyu'], { cwd: root, encoding: 'utf8' })
  return out.split('\0').filter(Boolean)
}
