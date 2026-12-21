import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Suite holds: a run of a suite leaves `.bbyu/holds/<suite>.<pid>.<n>` while it
 * runs, so the turn-end hook can see that another bbyu process is using the
 * suite and not start a hunt beside it. A hold whose process is gone counts
 * for nothing and is cleared by the next look.
 */

const dir = (root: string) => path.join(root, '.bbyu', 'holds')
let seq = 0

/** Mark the suite as in use by this process; call the result to release it. */
export function holdSuite(root: string, suite: string): () => void {
  mkdirSync(dir(root), { recursive: true })
  const file = path.join(dir(root), `${encodeURIComponent(suite)}.${process.pid}.${++seq}`)
  writeFileSync(file, '')
  return () => rmSync(file, { force: true })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The pid of a live process holding the suite, or null. Clears holds whose process is gone. */
export function suiteHolder(root: string, suite: string): number | null {
  let names: string[]
  try {
    names = readdirSync(dir(root))
  } catch {
    return null
  }
  const prefix = `${encodeURIComponent(suite)}.`
  for (const name of names.filter((n) => n.startsWith(prefix)).sort()) {
    const pid = Number(name.slice(prefix.length).split('.')[0])
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) return pid
    rmSync(path.join(dir(root), name), { force: true })
  }
  return null
}
