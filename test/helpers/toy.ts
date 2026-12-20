import { cpSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tempDir } from './tmp.js'

const TOY = fileURLToPath(new URL('../fixtures/toy', import.meta.url))

/** A fresh copy of the toy project, git-initialised with one commit. */
export function toyProject(): string {
  const d = tempDir('bbyu-toy-')
  cpSync(TOY, d, { recursive: true })
  const g = (...a: string[]) => execFileSync('git', a, { cwd: d, stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'user.name', 'bbyu test')
  g('config', 'commit.gpgsign', 'false')
  g('add', '-A')
  g('commit', '-q', '-m', 'toy')
  return d
}
