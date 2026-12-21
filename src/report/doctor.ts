import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, loadConfig, type LoadedConfig } from '../core/config.js'
import { SCHEMA_VERSION, Store } from '../store/db.js'
import { listGaps } from '../store/gaps.js'
import { GAP_KINDS } from '../core/gaps.js'
import { conditionsFor, PERTURBATIONS, whichOnPath } from '../probes/perturb.js'
import { allProfiles, applyProfile, containerMachine, controls, describeProfile, hostMachine, type Machine } from '../runners/profile.js'
import { engineFacts } from '../runners/container.js'
import { capabilities } from '../runners/sampler.js'

export interface Check {
  name: string
  ok: boolean
  detail: string
  /** Works, but is worth a look: an installed file that holds an old spelling (PLAN 15). Never fails doctor. */
  warn?: boolean
}

export function nodeVersionOk(version = process.versions.node): boolean {
  const [maj, min] = version.split('.').map(Number)
  return maj > 22 || (maj === 22 && min >= 5)
}

/** What the load sampler can read here (docs/FLAKINESS.md 14.1); a metric it cannot read is `not measured`, never a failure. */
function loadChecks(loaded: LoadedConfig | null): Check[] {
  const sampling = loaded ? loaded.config.load.sample_ms : 1000
  return capabilities().map((c) => ({ name: `  load ${c.metric}`, ok: true, detail: !sampling ? 'off (load.sample_ms is 0)' : c.ok ? `sampled (${c.why})` : `not measured: ${c.why}` }))
}

/** Hardware controls, and what each profile applies here (docs/FLAKINESS.md 14.3); a control that is missing never fails doctor. */
function profileChecks(loaded: LoadedConfig | null, which?: (tool: string) => string | null): Check[] {
  if (!loaded) return []
  const m = hostMachine(which ?? ((t) => whichOnPath(t)))
  const out: Check[] = controls(loaded.config, m).map((c) => ({ name: `  control ${c.name}`, ok: true, detail: c.available ? `available (${c.detail})` : `not available: ${c.detail}` }))
  for (const [name, spec] of Object.entries(allProfiles(loaded.config))) out.push({ name: `  profile ${name}`, ok: true, detail: describeProfile(applyProfile(name, spec, loaded.config, m)).replace(/^profile \S+: /, '') })
  return out
}

/** The container backend, when the config or a profile asks for it (docs/FLAKINESS.md 14.5); nothing here fails doctor. */
function containerChecks(loaded: LoadedConfig | null, root: string, which?: (tool: string) => string | null): Check[] {
  if (!loaded) return []
  const m: Machine = hostMachine(which ?? ((t) => whichOnPath(t)))
  const cfg = loaded.config
  const wanted = cfg.hardware.backend === 'container' || Object.values(cfg.profiles).some((p) => p.backend === 'container')
  if (!wanted) return [{ name: 'container backend', ok: true, detail: 'off (hardware.backend: host, and no profile asks for a container)' }]
  return [{ name: 'container backend', ok: true, detail: `on (${cfg.hardware.backend === 'container' ? 'hardware.backend: container' : 'a profile asks for it'})` }, ...engineFacts(cfg, root, containerMachine(m)).map((f) => ({ name: `  ${f.name}`, ok: true, detail: f.available ? f.detail : `not available: ${f.detail}` }))]
}

/** Open gaps by kind (PLAN 14.2): what bbyu could not handle here. A gap is bbyu's to fix, so it never fails doctor. */
function gapChecks(gaps: readonly { kind: string; count: number }[]): Check[] {
  const out: Check[] = [{ name: 'gaps', ok: true, detail: gaps.length ? `${gaps.length} open (bbyu gap list)` : 'none open' }]
  for (const kind of GAP_KINDS) {
    const of = gaps.filter((g) => g.kind === kind)
    if (of.length) out.push({ name: `  gap ${kind}`, ok: true, detail: `${of.length} open, seen ${of.reduce((n, g) => n + g.count, 0)} times` })
  }
  return out
}

export function doctor(root: string, which?: (tool: string) => string | null): Check[] {
  const checks: Check[] = []
  checks.push({ name: 'node', ok: nodeVersionOk(), detail: `${process.versions.node} (needs >= 22.5 for node:sqlite)` })

  let loaded: LoadedConfig | null = null
  try {
    loaded = loadConfig(root)
    const n = Object.keys(loaded.config.suites).length
    checks.push({ name: 'config', ok: true, detail: `${loaded.file ? path.relative(root, loaded.file) : 'none, using defaults (bbyu triage says what bbyu finds here)'}; ${n} suite${n === 1 ? '' : 's'}` })
  } catch (e) {
    checks.push({ name: 'config', ok: false, detail: e instanceof ConfigError ? e.message : String(e) })
  }

  const files = new Map<string, string[]>()
  try {
    const store = new Store(root)
    const v = store.schemaVersion()
    for (const r of store.db.prepare('SELECT DISTINCT suite, file FROM tests ORDER BY suite, file').all() as { suite: string; file: string }[]) files.set(r.suite, [...(files.get(r.suite) ?? []), r.file])
    const gaps = listGaps(store)
    store.close()
    checks.push({ name: 'store', ok: v === SCHEMA_VERSION, detail: `.bbyu/bbyu.db, schema ${v}` })
    checks.push(...gapChecks(gaps))
  } catch (e) {
    checks.push({ name: 'store', ok: false, detail: (e as Error).message })
  }

  checks.push(...loadChecks(loaded))
  checks.push(...profileChecks(loaded, which))
  checks.push(...containerChecks(loaded, root, which))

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
