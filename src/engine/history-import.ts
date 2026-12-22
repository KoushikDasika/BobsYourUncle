import { commitTime, historyFile, readHistory, recordHistory, repoName, type HistoryEvent } from '../core/history.js'
import type { Store } from '../store/db.js'
import { historyEvent, type ExperimentRecord } from './ab.js'

/**
 * Bring what a repository's own store holds into the history kept outside it:
 * its whole-suite runs and its finished experiments, for a repository bbyu
 * measured before it kept that history. What is there already is not added
 * again, so it can be run twice.
 */
export function importStore(root: string, store: Store, file: string | null = historyFile()): { runs: number; experiments: number; known: number } {
  const repo = repoName(root)
  const key = (e: HistoryEvent) => (e.kind === 'run' ? `run|${e.repo}|${e.suite}|${e.at}|${e.tests}|${e.testSeconds}` : `experiment|${e.repo}|${e.suite}|${e.verdict}|${e.wallA}|${e.wallB}`)
  const have = new Set(readHistory(file).map(key))
  const out = { runs: 0, experiments: 0, known: 0 }
  const add = (e: HistoryEvent) => {
    if (have.has(key(e))) return void out.known++
    have.add(key(e))
    recordHistory(e, file)
    e.kind === 'run' ? out.runs++ : out.experiments++
  }
  // `bbyu suite run` and a report read in are whole runs; triage's own runs are, the stale reports it found on disk are not.
  const runs = store.db
    .prepare(
      `SELECT r.id, r.suite, r.variant, r.started_at, r.wall_s, r.status, r.commit_sha, r.dirty, count(DISTINCT x.test_id) AS tests, coalesce(sum(x.seconds), 0) AS seconds
       FROM runs r LEFT JOIN results x ON x.run_id = r.id
       WHERE r.experiment_id IS NULL AND r.profile IS NULL
         AND ((r.purpose = 'suite' AND r.status IN ('passed', 'failed', 'ingested')) OR (r.purpose = 'triage' AND r.status IN ('passed', 'failed')))
       GROUP BY r.id ORDER BY r.started_at`,
    )
    .all() as { suite: string; variant: string | null; started_at: number; wall_s: number | null; status: string; commit_sha: string | null; dirty: number | null; tests: number; seconds: number }[]
  for (const r of runs) {
    // A report read in is dated by its commit: the store only knows when it was read.
    const at = (r.status === 'ingested' ? commitTime(root, r.commit_sha) : null) ?? Number(r.started_at)
    add({ kind: 'run', at, repo, suite: r.variant ? `${r.suite}@${r.variant}` : r.suite, commit: r.commit_sha, dirty: !!r.dirty, tests: Number(r.tests), wall: r.status === 'ingested' ? null : r.wall_s, testSeconds: r.seconds, status: r.status })
  }
  const experiments = store.db.prepare('SELECT finished_at, started_at, record FROM experiments WHERE record IS NOT NULL ORDER BY id').all() as { finished_at: number | null; started_at: number; record: string }[]
  for (const x of experiments) add(historyEvent(root, JSON.parse(x.record) as ExperimentRecord, Number(x.finished_at ?? x.started_at)))
  return out
}
