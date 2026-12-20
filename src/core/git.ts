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
