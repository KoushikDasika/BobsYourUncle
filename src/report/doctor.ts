import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig, type LoadedConfig } from '../core/config.js'
import { SCHEMA_VERSION, Store } from '../store/db.js'
import { conditionsFor, PERTURBATIONS } from '../probes/perturb.js'

export interface Check {
  name: string
  ok: boolean
  detail: string
}

export function nodeVersionOk(version = process.versions.node): boolean {
  const [maj, min] = version.split('.').map(Number)
  return maj > 22 || (maj === 22 && min >= 5)
}

export function doctor(root: string, which?: (tool: string) => string | null): Check[] {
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

  const files = new Map<string, string[]>()
  try {
    const store = new Store(root)
    const v = store.schemaVersion()
    for (const r of store.db.prepare('SELECT DISTINCT suite, file FROM tests ORDER BY suite, file').all() as { suite: string; file: string }[]) files.set(r.suite, [...(files.get(r.suite) ?? []), r.file])
    store.close()
    checks.push({ name: 'store', ok: v === SCHEMA_VERSION, detail: `.bbyu/bbyu.db, schema ${v}` })
  } catch (e) {
    checks.push({ name: 'store', ok: false, detail: (e as Error).message })
  }

  for (const [name, s] of Object.entries(loaded?.config.suites ?? {})) {
    const dir = path.resolve(root, s.cwd)
    const ok = existsSync(dir) && statSync(dir).isDirectory()
    checks.push({ name: `suite ${name}`, ok, detail: ok ? `${s.runner} in ${s.cwd}` : `cwd ${s.cwd} does not exist` })
    // A perturbation that cannot run here is skipped by the flake hunt; it never fails doctor.
    for (const p of PERTURBATIONS) {
      const c = conditionsFor(p, { suite: s, config: loaded!.config, allFiles: files.get(name) ?? [], ...(which ? { which } : {}) })
      checks.push({ name: `  perturb ${p}`, ok: true, detail: Array.isArray(c) ? `available (${c.map((x) => x.label).join('; ')})` : `skipped: ${c.reason}` })
    }
  }
  return checks
}
