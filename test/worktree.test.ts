import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { applyWorkingChanges, createWorktree, insideWorktrees, removeWorktree, untrackedFiles, worktreesDir } from '../src/runners/worktree.js'
import { tempDir } from './helpers/tmp.js'
import { toyProject } from './helpers/toy.js'

describe('worktrees', () => {
  it('creates a clean worktree at a ref and removes it', () => {
    const root = toyProject()
    const first = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    writeFileSync(path.join(root, 'src/sum.txt'), '7\n')
    execFileSync('git', ['commit', '-qam', 'seven'], { cwd: root })
    writeFileSync(path.join(root, 'src/sum.txt'), 'dirty\n')

    const wt = createWorktree(root, first, 'arm-a')
    expect(wt).toBe(path.join(worktreesDir(root), 'arm-a'))
    expect(readFileSync(path.join(wt, 'src/sum.txt'), 'utf8')).toBe('4\n')
    const head = createWorktree(root, 'HEAD', 'arm-b')
    expect(readFileSync(path.join(head, 'src/sum.txt'), 'utf8')).toBe('7\n')

    removeWorktree(root, wt)
    expect(existsSync(wt)).toBe(false)
    expect(execFileSync('git', ['worktree', 'list'], { cwd: root, encoding: 'utf8' })).not.toContain('arm-a')
    expect(readFileSync(path.join(root, 'src/sum.txt'), 'utf8')).toBe('dirty\n')
  })

  it('never copies .bbyu into a worktree, even where git does not ignore it', () => {
    const root = toyProject()
    writeFileSync(path.join(root, '.gitignore'), '.toy-runs\n')
    execFileSync('git', ['commit', '-qam', 'track no .bbyu ignore'], { cwd: root })
    writeFileSync(path.join(root, 'notes.txt'), 'new\n')
    mkdirSync(path.join(root, '.bbyu'), { recursive: true })
    writeFileSync(path.join(root, '.bbyu/bbyu.db'), 'store')
    const first = createWorktree(root, 'HEAD', 'mut-1')
    const wt = createWorktree(root, 'HEAD', 'mut-2')
    expect(untrackedFiles(root)).toEqual(['notes.txt'])
    expect(applyWorkingChanges(root, wt).untracked).toEqual(['notes.txt'])
    expect(readFileSync(path.join(wt, 'notes.txt'), 'utf8')).toBe('new\n')
    expect(existsSync(path.join(wt, '.bbyu'))).toBe(false)
    expect(existsSync(first)).toBe(true)
  })

  it('replaces a worktree of the same name', () => {
    const root = toyProject()
    const a = createWorktree(root, 'HEAD', 'arm')
    writeFileSync(path.join(a, 'scratch'), 'x')
    const b = createWorktree(root, 'HEAD', 'arm')
    expect(b).toBe(a)
    expect(existsSync(path.join(b, 'scratch'))).toBe(false)
  })

  it('refuses to remove a path outside .bbyu/worktrees', () => {
    const root = toyProject()
    const outside = tempDir()
    writeFileSync(path.join(outside, 'keep'), 'x')
    expect(() => removeWorktree(root, outside)).toThrow(/refusing to remove/)
    expect(() => removeWorktree(root, root)).toThrow(/refusing to remove/)
    expect(() => removeWorktree(root, worktreesDir(root))).toThrow(/refusing to remove/)
    expect(() => removeWorktree(root, path.join(worktreesDir(root), '..', '..', 'src'))).toThrow(/refusing to remove/)
    expect(existsSync(path.join(outside, 'keep'))).toBe(true)
    expect(existsSync(path.join(root, 'src/sum.txt'))).toBe(true)
  })

  it('refuses a symlink inside .bbyu/worktrees that points outside', () => {
    const root = toyProject()
    const outside = tempDir()
    writeFileSync(path.join(outside, 'keep'), 'x')
    mkdirSync(worktreesDir(root), { recursive: true })
    const link = path.join(worktreesDir(root), 'sneaky')
    symlinkSync(outside, link)
    expect(insideWorktrees(root, link)).toBe(false)
    expect(() => removeWorktree(root, link)).toThrow(/refusing to remove/)
    expect(existsSync(path.join(outside, 'keep'))).toBe(true)
  })

  it('rejects worktree names with path separators', () => {
    const root = toyProject()
    expect(() => createWorktree(root, 'HEAD', '../escape')).toThrow(/bad worktree name/)
  })
})
