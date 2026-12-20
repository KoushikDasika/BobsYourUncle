import { execFileSync } from 'node:child_process'

/** Run git in `cwd`; returns trimmed stdout or null when git fails. */
export function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function gitToplevel(cwd: string): string | null {
  return git(cwd, ['rev-parse', '--show-toplevel'])
}

export function gitHead(cwd: string): string | null {
  return git(cwd, ['rev-parse', 'HEAD'])
}

export function gitDirty(cwd: string): boolean | null {
  const s = git(cwd, ['status', '--porcelain', '--untracked-files=no'])
  return s === null ? null : s.length > 0
}

/** The merge base of HEAD with `main`, else `master`, else HEAD itself; null outside a repository. */
export function defaultBase(cwd: string): string | null {
  const branch = ['main', 'master'].find((b) => git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]) !== null)
  return git(cwd, ['merge-base', 'HEAD', branch ?? 'HEAD'])
}
