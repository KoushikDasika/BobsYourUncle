import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach } from 'vitest'

const made: string[] = []

/** A temp directory owned by the current test file, removed after each test. */
export function tempDir(prefix = 'bbyu-test-'): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix))
  made.push(d)
  return d
}

afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true })
})

/** A temp git repository with one commit. */
export function tempRepo(prefix = 'bbyu-repo-'): string {
  const d = tempDir(prefix)
  const g = (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'user.name', 'bbyu test')
  g('config', 'commit.gpgsign', 'false')
  g('commit', '-q', '--allow-empty', '-m', 'init')
  return d
}
