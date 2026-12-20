import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { migrate, SCHEMA_VERSION, Store, TABLES } from '../src/store/db.js'
import { tempDir } from './helpers/tmp.js'

describe('Store', () => {
  it('creates every table in PLAN 7.2 and survives reopen', () => {
    const root = tempDir()
    const s = new Store(root)
    expect(s.tables()).toEqual(expect.arrayContaining([...TABLES]))
    expect(s.schemaVersion()).toBe(SCHEMA_VERSION)
    const runId = s.recordRun({ suite: 'u', startedAt: 1, status: 'ingested' }, [{ suite: 'u', file: 'a_test.gd', case: 'test_x', status: 'passed', seconds: 0.5, attempt: 1 }])
    s.close()

    const again = new Store(root)
    expect(again.tables()).toEqual(expect.arrayContaining([...TABLES]))
    expect(again.getRun(runId)?.suite).toBe('u')
    expect(again.results(runId)).toHaveLength(1)
    again.close()
  })

  it('keeps one row per test identity across runs', () => {
    const s = new Store(tempDir())
    const r = (project = '') => ({ suite: 'e2e', file: 'a.spec.js', case: 'works', project, status: 'passed' as const, seconds: 1, attempt: 1 })
    s.recordRun({ suite: 'e2e', startedAt: 1, status: 'ingested' }, [r(), r('mobile')])
    s.recordRun({ suite: 'e2e', startedAt: 2, status: 'ingested' }, [r(), r('mobile')])
    expect(s.countTests()).toBe(2)
    expect(s.countRuns()).toBe(2)
    expect(s.upsertTest({ suite: 'e2e', file: 'a.spec.js', case: 'works', project: '' })).toBe(s.tests()[0].id)
    s.close()
  })

  it('stores run conditions', () => {
    const s = new Store(tempDir())
    const id = s.insertRun({ suite: 'u', variant: 'headless', startedAt: 10, wallSeconds: 2.5, cores: 20, loadBefore: 1.5, commit: 'abc', dirty: true, status: 'passed' })
    expect(s.getRun(id)).toMatchObject({ variant: 'headless', wall_s: 2.5, cores: 20, load_before: 1.5, commit_sha: 'abc', dirty: 1, status: 'passed' })
    s.close()
  })

  it('migrates an older schema and keeps its data', () => {
    const root = tempDir()
    mkdirSync(path.join(root, '.bbyu'))
    const db = new DatabaseSync(path.join(root, '.bbyu', 'bbyu.db'))
    expect(migrate(db, 1)).toBe(1)
    db.prepare("INSERT INTO tests(suite,file,name,project,first_seen) VALUES('u','f','c','',1)").run()
    db.close()

    const s = new Store(root)
    expect(s.schemaVersion()).toBe(SCHEMA_VERSION)
    expect(s.tables()).toEqual(expect.arrayContaining([...TABLES]))
    expect(s.countTests()).toBe(1)
    s.close()
  })

  it('refuses a store from a newer bbyu', () => {
    const root = tempDir()
    mkdirSync(path.join(root, '.bbyu'))
    const db = new DatabaseSync(path.join(root, '.bbyu', 'bbyu.db'))
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
    db.close()
    expect(() => new Store(root)).toThrow(/newer than this bbyu/)
  })
})
