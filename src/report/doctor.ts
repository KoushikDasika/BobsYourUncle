import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig, type LoadedConfig } from '../core/config.js'
import { SCHEMA_VERSION, Store } from '../store/db.js'

export interface Check {
  name: string
  ok: boolean
  detail: string
}

export function nodeVersionOk(version = process.versions.node): boolean {
  const [maj, min] = version.split('.').map(Number)
  return maj > 22 || (maj === 22 && min >= 5)
}

export function doctor(root: string): Check[] {
  const checks: Check[] = []
  checks.push({ name: 'node', ok: nodeVersionOk(), detail: `${process.versions.node} (needs >= 22.5 for node:sqlite)` })

  let loaded: LoadedConfig | null = null
  try {
    loaded = loadConfig(root)
    const n = Object.keys(loaded.config.suites).length
    checks.push({ name: 'config', ok: true, detail: `${loaded.file ? path.relative(root, loaded.file) : 'none, using defaults'}; ${n} suite${n === 1 ? '' : 's'}` })
  } catch (e) {
    checks.push({ name: 'config', ok: false, detail: e instanceof ConfigError ? e.message : String(e) })
  }

  try {
    const store = new Store(root)
    const v = store.schemaVersion()
    store.close()
    checks.push({ name: 'store', ok: v === SCHEMA_VERSION, detail: `.bbyu/bbyu.db, schema ${v}` })
  } catch (e) {
    checks.push({ name: 'store', ok: false, detail: (e as Error).message })
  }

  for (const [name, s] of Object.entries(loaded?.config.suites ?? {})) {
    const dir = path.resolve(root, s.cwd)
    const ok = existsSync(dir) && statSync(dir).isDirectory()
    checks.push({ name: `suite ${name}`, ok, detail: ok ? `${s.runner} in ${s.cwd}` : `cwd ${s.cwd} does not exist` })
  }
  return checks
}
