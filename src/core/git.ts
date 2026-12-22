import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, rmSync } from 'node:fs'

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

/**
 * The ref a branch is measured against when none is named: the remote's
 * default branch (a local `main` may be stale, and would count other people's
 * merged work as this branch's), else a local `main` or `master`. Null when
 * the checkout has none of them.
 */
export function upstreamDefault(cwd: string): string | null {
  const head = git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  return [head, 'origin/main', 'origin/master', 'main', 'master'].find((r) => r && git(cwd, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]) !== null) ?? null
}

/** Why a branch cannot be compared with a ref, for a person; `commit` is their merge base when it can. */
export function mergeBaseWith(cwd: string, ref: string): { commit: string } | { why: string } {
  if (git(cwd, ['rev-parse', '--git-dir']) === null) return { why: 'this is not a git repository' }
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) === null) return { why: `no commit ${ref} in this checkout: fetch it first (git fetch origin), or name another ref` }
  const commit = git(cwd, ['merge-base', 'HEAD', ref])
  return commit ? { commit } : { why: `HEAD and ${ref} share no history here: a shallow clone hides it (git fetch --unshallow, or fetch-depth: 0 in CI)` }
}

/**
 * Commit the working tree as it stands (tracked and untracked files git does
 * not ignore) without touching the index, HEAD or any ref, and return the
 * commit's id; null outside a repository. `scratch` is a file bbyu owns, used
 * as the index for the snapshot.
 */
export function snapshotCommit(cwd: string, scratch: string): string | null {
  const real = git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])
  if (real === null) return null
  try {
    copyFileSync(real, scratch)
  } catch {
    rmSync(scratch, { force: true })
  }
  const env = { ...process.env, GIT_INDEX_FILE: scratch, GIT_AUTHOR_NAME: 'bbyu', GIT_AUTHOR_EMAIL: 'bbyu@localhost', GIT_COMMITTER_NAME: 'bbyu', GIT_COMMITTER_EMAIL: 'bbyu@localhost' }
  const run = (args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  try {
    const top = run(['rev-parse', '--show-toplevel'])
    execFileSync('git', ['add', '-A', '--', '.'], { cwd: top, env, stdio: 'ignore' })
    const tree = run(['write-tree'])
    const head = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    return run(['commit-tree', '--no-gpg-sign', tree, ...(head ? ['-p', head] : []), '-m', 'bbyu snapshot'])
  } catch {
    return null
  } finally {
    rmSync(scratch, { force: true })
  }
}

/**
 * The code a run saw: HEAD's tree, plus a hash of the working diff and the
 * untracked files when the tree is dirty; null outside a repository. bbyu's own
 * state under `.bbyu` is left out. Nothing is written to the object store.
 */
export function gitTreeHash(cwd: string): string | null {
  const tree = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'])
  if (!tree) return null
  const own = ':(exclude,top).bbyu'
  const diff = git(cwd, ['diff', 'HEAD', '--binary', '--', '.', own])
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '--', '.', own])
  if (diff === null || untracked === null) return null
  if (!diff && !untracked) return tree
  const h = createHash('sha1').update(diff)
  const top = gitToplevel(cwd)
  for (const f of untracked.split('\n').filter(Boolean).sort()) {
    h.update(`\0${f}\0${(top && git(top, ['hash-object', '--', f])) ?? ''}`)
  }
  return `${tree}+${h.digest('hex').slice(0, 16)}`
}

/** The tree of `commit` when this repository has it, else `commit:<sha>` so reports of one commit still group. */
export function commitTreeHash(cwd: string, commit: string): string {
  return git(cwd, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]) ?? `commit:${commit}`
}
