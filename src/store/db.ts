import { DatabaseSync } from 'node:sqlite'
import { fingerprint } from '../core/fingerprint.js'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { RunInfo, RunPurpose, TestKey, TestResult, TestStatus } from '../core/model.js'
import { METRICS, summarize, type LoadSummary, type Sample } from '../runners/sampler.js'

/**
 * Migrations, oldest first. The schema version is `PRAGMA user_version`, which
 * equals the number of migrations applied. Append; never edit a shipped one.
 */
/** The metric columns of `run_samples`, in the order the sampler gives them. */
const SAMPLE_COLUMNS = METRICS
/** The columns migration 8 created. Fixed: a shipped migration names them; later ones add the rest. */
const SAMPLE_COLUMNS_8 = METRICS.slice(0, METRICS.indexOf('gpu_temp') + 1)
const CGROUP_COLUMNS = METRICS.slice(METRICS.indexOf('gpu_temp') + 1)

export const MIGRATIONS: readonly string[] = [
  // 1: the ledger
  `
  CREATE TABLE tests (
    id INTEGER PRIMARY KEY,
    suite TEXT NOT NULL,
    file TEXT NOT NULL,
    name TEXT NOT NULL,
    project TEXT NOT NULL DEFAULT '',
    first_seen INTEGER NOT NULL,
    UNIQUE (suite, file, name, project)
  );
  CREATE TABLE runs (
    id INTEGER PRIMARY KEY,
    suite TEXT NOT NULL,
    variant TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    wall_s REAL,
    cpu_s REAL,
    exit_code INTEGER,
    status TEXT NOT NULL,
    load_before REAL,
    load_after REAL,
    cores INTEGER,
    commit_sha TEXT,
    dirty INTEGER,
    source TEXT,
    format TEXT,
    command TEXT,
    cwd TEXT,
    experiment_id INTEGER
  );
  CREATE INDEX runs_suite ON runs (suite, id);
  CREATE TABLE results (
    run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    test_id INTEGER NOT NULL REFERENCES tests (id),
    attempt INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    seconds REAL NOT NULL,
    message TEXT,
    PRIMARY KEY (run_id, test_id, attempt)
  );
  CREATE INDEX results_test ON results (test_id);
  `,
  // 2: quality axes, findings and experiments
  `
  CREATE TABLE mutant_sets (
    id INTEGER PRIMARY KEY,
    suite TEXT NOT NULL,
    tree_hash TEXT NOT NULL,
    seed INTEGER NOT NULL,
    cap INTEGER NOT NULL,
    engine TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (suite, tree_hash, seed, engine)
  );
  CREATE TABLE mutants (
    id INTEGER PRIMARY KEY,
    set_id INTEGER NOT NULL REFERENCES mutant_sets (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    file TEXT NOT NULL,
    line INTEGER,
    end_line INTEGER,
    operator TEXT NOT NULL,
    description TEXT,
    original TEXT,
    replacement TEXT,
    waived_reason TEXT,
    UNIQUE (set_id, key)
  );
  CREATE TABLE kills (
    id INTEGER PRIMARY KEY,
    mutant_id INTEGER NOT NULL REFERENCES mutants (id) ON DELETE CASCADE,
    test_id INTEGER REFERENCES tests (id),
    context TEXT NOT NULL,
    killed INTEGER NOT NULL,
    seconds REAL,
    at INTEGER NOT NULL
  );
  CREATE INDEX kills_mutant ON kills (mutant_id, context);
  CREATE TABLE replay_cases (
    id INTEGER PRIMARY KEY,
    suite TEXT NOT NULL,
    fix_commit TEXT NOT NULL,
    title TEXT,
    files TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    UNIQUE (suite, fix_commit)
  );
  CREATE TABLE resources (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    UNIQUE (kind, name)
  );
  CREATE TABLE touches (
    test_id INTEGER NOT NULL REFERENCES tests (id),
    resource_id INTEGER NOT NULL REFERENCES resources (id),
    mode TEXT NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (test_id, resource_id, mode)
  );
  CREATE TABLE claims (
    id INTEGER PRIMARY KEY,
    test_id INTEGER NOT NULL REFERENCES tests (id),
    source_hash TEXT NOT NULL,
    text TEXT,
    model TEXT,
    prompt_version TEXT,
    input_hash TEXT,
    embedding BLOB,
    created_at INTEGER NOT NULL,
    UNIQUE (test_id, source_hash)
  );
  CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    rule TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    file TEXT,
    line INTEGER,
    value REAL NOT NULL DEFAULT 1,
    severity TEXT NOT NULL,
    message TEXT NOT NULL,
    fix TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    confirmed INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE TABLE acks (
    finding_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    value REAL NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE baselines (
    finding_id TEXT PRIMARY KEY,
    value REAL NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE experiments (
    id INTEGER PRIMARY KEY,
    suite TEXT NOT NULL,
    arm_a TEXT NOT NULL,
    arm_b TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    verdict TEXT,
    record TEXT
  );
  CREATE TABLE experiment_reps (
    id INTEGER PRIMARY KEY,
    experiment_id INTEGER NOT NULL REFERENCES experiments (id) ON DELETE CASCADE,
    arm TEXT NOT NULL,
    rep INTEGER NOT NULL,
    cold INTEGER NOT NULL DEFAULT 0,
    run_id INTEGER REFERENCES runs (id),
    wall_s REAL,
    load REAL,
    skipped INTEGER NOT NULL DEFAULT 0,
    reason TEXT
  );
  `,
  // 3: run purpose, mutant ranges and kill outcomes
  `
  ALTER TABLE runs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'suite';
  ALTER TABLE mutants ADD COLUMN start_offset INTEGER;
  ALTER TABLE mutants ADD COLUMN end_offset INTEGER;
  ALTER TABLE mutants ADD COLUMN source TEXT;
  ALTER TABLE mutants ADD COLUMN extreme INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mutants ADD COLUMN invalid_reason TEXT;
  ALTER TABLE kills ADD COLUMN outcome TEXT;
  ALTER TABLE kills ADD COLUMN detail TEXT;
  CREATE INDEX kills_context ON kills (context);
  `,
  // 4: runtime probe records (PLAN 6.2)
  `
  CREATE TABLE probes (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    suite TEXT NOT NULL,
    at INTEGER NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX probes_suite ON probes (suite, kind);
  `,
  // 5: replay cases carry their reverse patch; one row per case and tree (PLAN 4.1)
  `
  ALTER TABLE replay_cases ADD COLUMN patch TEXT NOT NULL DEFAULT '';
  CREATE TABLE replay_results (
    id INTEGER PRIMARY KEY,
    case_id INTEGER NOT NULL REFERENCES replay_cases(id) ON DELETE CASCADE,
    context TEXT NOT NULL,
    outcome TEXT NOT NULL,
    catchers TEXT NOT NULL DEFAULT '[]',
    detail TEXT,
    run_id INTEGER,
    at INTEGER NOT NULL
  );
  CREATE INDEX replay_results_case ON replay_results (case_id, context);
  `,
  // 6: claims carry their code files and embedding model; nominations and convictions (PLAN 6.3, 6.4)
  `
  ALTER TABLE claims ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE claims ADD COLUMN embedding_model TEXT;
  CREATE TABLE nominations (
    id INTEGER PRIMARY KEY,
    rule TEXT NOT NULL,
    suite TEXT NOT NULL,
    subject TEXT NOT NULL,
    input_hash TEXT NOT NULL UNIQUE,
    model TEXT NOT NULL,
    prompt_version TEXT NOT NULL,
    answer INTEGER NOT NULL,
    critique TEXT,
    data TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'nominated',
    conviction_id INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE convictions (
    id INTEGER PRIMARY KEY,
    nomination_id INTEGER NOT NULL REFERENCES nominations (id),
    rule TEXT NOT NULL,
    verdict TEXT NOT NULL,
    record TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  `,
  // 7: the code tree a run saw, and a failure's fingerprint (docs/FLAKINESS.md 3, 5)
  `
  ALTER TABLE runs ADD COLUMN tree_hash TEXT;
  ALTER TABLE results ADD COLUMN fingerprint TEXT;
  CREATE INDEX runs_tree ON runs (suite, tree_hash);
  `,
  // 8: host load sampled during a run, its summary, and when each test started (docs/FLAKINESS.md 14)
  `
  CREATE TABLE run_samples (
    run_id INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    offset_ms INTEGER NOT NULL,
    ${SAMPLE_COLUMNS_8.map((c) => `${c} REAL`).join(',\n    ')},
    PRIMARY KEY (run_id, offset_ms)
  );
  ALTER TABLE runs ADD COLUMN sample_ms INTEGER;
  ALTER TABLE runs ADD COLUMN load_summary TEXT;
  ALTER TABLE results ADD COLUMN start_ms INTEGER;
  `,
  // 9: the reduced-hardware profile a run used (docs/FLAKINESS.md 14.3)
  `
  ALTER TABLE runs ADD COLUMN profile TEXT;
  `,
  // 10: the gap record: what bbyu could not handle here (PLAN 14.2). Nothing from the project is in a fingerprint or detail.
  `
  CREATE TABLE gaps (
    fingerprint TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    stack TEXT,
    detail TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 1,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    bbyu_version TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    issue_url TEXT,
    note TEXT
  );
  `,
  // 11: where a run ran (host or container: engine, image id, limits, start-up time) and its own cgroup's evidence (docs/FLAKINESS.md 14.5)
  `
  ALTER TABLE runs ADD COLUMN backend TEXT;
  ALTER TABLE runs ADD COLUMN engine TEXT;
  ALTER TABLE runs ADD COLUMN image_id TEXT;
  ALTER TABLE runs ADD COLUMN limits TEXT;
  ALTER TABLE runs ADD COLUMN container_start_ms INTEGER;
  ALTER TABLE runs ADD COLUMN throttled_share REAL;
  ALTER TABLE runs ADD COLUMN mem_peak_mb REAL;
  ALTER TABLE runs ADD COLUMN oom_kills INTEGER;
  ${CGROUP_COLUMNS.map((c) => `ALTER TABLE run_samples ADD COLUMN ${c} REAL;`).join('\n  ')}
  `,
]

export const SCHEMA_VERSION = MIGRATIONS.length

/** The environment columns of a run: backend, engine, image id, limits, start-up, throttled share, peak memory, out-of-memory kills. */
function environmentValues(e: RunInfo['environment']): (string | number | null | undefined)[] {
  if (!e) return [null, null, null, null, null, null, null, null]
  return [e.backend, e.engine, e.imageId, e.limits ? JSON.stringify(e.limits) : null, e.containerStartMs, e.throttledShare, e.memPeakMb, e.oomKills]
}

/** Every table the store holds (PLAN 7.2), plus `meta`. */
export const TABLES = [
  'tests',
  'runs',
  'results',
  'mutant_sets',
  'mutants',
  'kills',
  'replay_cases',
  'replay_results',
  'resources',
  'touches',
  'claims',
  'findings',
  'acks',
  'baselines',
  'experiments',
  'experiment_reps',
  'probes',
  'nominations',
  'convictions',
  'run_samples',
  'gaps',
  'meta',
] as const

/** Apply migrations up to `target` (default: all). Exported so tests can build an older store. */
export function migrate(db: DatabaseSync, target = SCHEMA_VERSION): number {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)')
  let version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  if (version > SCHEMA_VERSION) throw new Error(`store schema ${version} is newer than this bbyu (${SCHEMA_VERSION}); upgrade bbyu`)
  while (version < target) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[version])
      version += 1
      db.exec(`PRAGMA user_version = ${version}`)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  return version
}

export interface TestRow {
  id: number
  suite: string
  file: string
  name: string
  project: string
}

export interface RunRow {
  id: number
  suite: string
  variant: string | null
  started_at: number
  finished_at: number | null
  wall_s: number | null
  cpu_s: number | null
  exit_code: number | null
  status: string
  load_before: number | null
  load_after: number | null
  cores: number | null
  commit_sha: string | null
  dirty: number | null
  source: string | null
  format: string | null
  command: string | null
  cwd: string | null
  experiment_id: number | null
  purpose: string
  tree_hash: string | null
  sample_ms: number | null
  load_summary: string | null
  profile: string | null
  backend: string | null
  engine: string | null
  image_id: string | null
  limits: string | null
  container_start_ms: number | null
  throttled_share: number | null
  mem_peak_mb: number | null
  oom_kills: number | null
}

export interface ResultRow {
  run_id: number
  test_id: number
  attempt: number
  status: TestStatus
  seconds: number
  message: string | null
  fingerprint: string | null
  start_ms: number | null
}

/** The SQLite store at `<root>/.bbyu/bbyu.db`. */
export class Store {
  readonly db: DatabaseSync
  readonly file: string

  constructor(root: string, opts: { file?: string } = {}) {
    const dir = path.join(root, '.bbyu')
    this.file = opts.file ?? path.join(dir, 'bbyu.db')
    mkdirSync(path.dirname(this.file), { recursive: true })
    this.db = new DatabaseSync(this.file)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    migrate(this.db)
  }

  close() {
    this.db.close()
  }

  schemaVersion(): number {
    return Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  }

  tables(): string[] {
    return (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
  }

  getMeta(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined
    return r?.value ?? null
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  /** Run `fn` in one transaction. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN')
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  // ---- tests ----

  /** Insert the test if new; return its id either way. Identity is suite, file, case and project. */
  upsertTest(k: TestKey): number {
    this.db
      .prepare('INSERT INTO tests(suite,file,name,project,first_seen) VALUES(?,?,?,?,?) ON CONFLICT(suite,file,name,project) DO NOTHING')
      .run(k.suite, k.file, k.case, k.project, Date.now())
    const r = this.db.prepare('SELECT id FROM tests WHERE suite=? AND file=? AND name=? AND project=?').get(k.suite, k.file, k.case, k.project) as { id: number }
    return Number(r.id)
  }

  tests(suite?: string): TestRow[] {
    const sql = 'SELECT id, suite, file, name, project FROM tests' + (suite ? ' WHERE suite=?' : '') + ' ORDER BY id'
    const rows = (suite ? this.db.prepare(sql).all(suite) : this.db.prepare(sql).all()) as unknown as TestRow[]
    return rows.map((r) => ({ ...r, id: Number(r.id) }))
  }

  countTests(suite?: string): number {
    const r = (suite ? this.db.prepare('SELECT COUNT(*) n FROM tests WHERE suite=?').get(suite) : this.db.prepare('SELECT COUNT(*) n FROM tests').get()) as { n: number }
    return Number(r.n)
  }

  // ---- runs and results ----

  insertRun(r: RunInfo): number {
    const res = this.db
      .prepare(
        `INSERT INTO runs(suite,variant,started_at,finished_at,wall_s,cpu_s,exit_code,status,load_before,load_after,cores,commit_sha,dirty,source,format,command,cwd,experiment_id,purpose,tree_hash,profile,
           backend,engine,image_id,limits,container_start_ms,throttled_share,mem_peak_mb,oom_kills)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        ...[
          r.suite,
          r.variant,
          r.startedAt,
          r.finishedAt,
          r.wallSeconds,
          r.cpuSeconds,
          r.exitCode,
          r.status,
          r.loadBefore,
          r.loadAfter,
          r.cores,
          r.commit,
          typeof r.dirty === 'boolean' ? Number(r.dirty) : null,
          r.source,
          r.format,
          r.command,
          r.cwd,
          r.experimentId,
          r.purpose ?? 'suite',
          r.treeHash,
          r.profile,
          ...environmentValues(r.environment),
        ].map((v) => v ?? null),
      )
    return Number(res.lastInsertRowid)
  }

  /** Store a run's results; tests are upserted. Returns the number of result rows written. */
  insertResults(runId: number, results: TestResult[]): number {
    const st = this.db.prepare('INSERT OR REPLACE INTO results(run_id,test_id,attempt,status,seconds,message,fingerprint,start_ms) VALUES(?,?,?,?,?,?,?,?)')
    let n = 0
    this.tx(() => {
      for (const t of results) {
        const id = this.upsertTest({ suite: t.suite, file: t.file, case: t.case, project: t.project ?? '' })
        const failed = t.status === 'failed' || t.status === 'error'
        st.run(runId, id, t.attempt, t.status, t.seconds, t.message ?? null, failed ? fingerprint(t.message, t.detail) : null, t.startMs ?? null)
        n += 1
      }
    })
    return n
  }

  /**
   * Keep a run's load samples and their summary. Samples of runs older than
   * the suite's latest `keepRuns` sampled runs are dropped; summaries stay.
   */
  recordSamples(runId: number, sampleMs: number, samples: readonly Sample[], keepRuns: number): LoadSummary {
    const summary = summarize(samples, sampleMs)
    const cols = ['run_id', 'offset_ms', ...SAMPLE_COLUMNS]
    const st = this.db.prepare(`INSERT OR REPLACE INTO run_samples(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`)
    this.tx(() => {
      for (const s of samples) st.run(runId, Math.round(s.offset_ms), ...SAMPLE_COLUMNS.map((c) => s[c]))
      this.db.prepare('UPDATE runs SET sample_ms=?, load_summary=? WHERE id=?').run(sampleMs, JSON.stringify(summary), runId)
      const suite = (this.db.prepare('SELECT suite FROM runs WHERE id=?').get(runId) as { suite: string }).suite
      this.db
        .prepare(
          `DELETE FROM run_samples WHERE run_id IN (SELECT id FROM runs WHERE suite=? AND sample_ms IS NOT NULL AND id NOT IN (SELECT id FROM runs WHERE suite=? AND sample_ms IS NOT NULL ORDER BY id DESC LIMIT ?))`,
        )
        .run(suite, suite, keepRuns)
    })
    return summary
  }

  /** A run's samples, oldest first. */
  samples(runId: number): Sample[] {
    return (this.db.prepare(`SELECT offset_ms, ${SAMPLE_COLUMNS.join(', ')} FROM run_samples WHERE run_id=? ORDER BY offset_ms`).all(runId) as unknown as Sample[]).map((r) => ({ ...r, offset_ms: Number(r.offset_ms) }))
  }

  /** Record a whole run with its results in one go. */
  recordRun(info: RunInfo, results: TestResult[]): number {
    const id = this.insertRun(info)
    this.insertResults(id, results)
    return id
  }

  getRun(id: number): RunRow | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as unknown as RunRow | undefined
    return r ? { ...r, id: Number(r.id) } : null
  }

  runs(suite?: string, purpose?: RunPurpose): RunRow[] {
    const where = [suite ? 'suite=?' : '', purpose ? 'purpose=?' : ''].filter(Boolean)
    const sql = 'SELECT * FROM runs' + (where.length ? ` WHERE ${where.join(' AND ')}` : '') + ' ORDER BY id'
    const params = [suite, purpose].filter((x): x is string => !!x)
    return (this.db.prepare(sql).all(...params) as unknown as RunRow[]).map((r) => ({ ...r, id: Number(r.id) }))
  }

  results(runId: number): ResultRow[] {
    return this.db.prepare('SELECT * FROM results WHERE run_id=? ORDER BY test_id, attempt').all(runId) as unknown as ResultRow[]
  }

  countRuns(): number {
    return Number((this.db.prepare('SELECT COUNT(*) n FROM runs').get() as { n: number }).n)
  }

  countOpenFindings(): number {
    return Number((this.db.prepare("SELECT COUNT(*) n FROM findings WHERE status='open' AND confirmed=1").get() as { n: number }).n)
  }
}
