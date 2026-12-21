import path from 'node:path'
import type { SuiteConfig } from '../core/config.js'
import { matchAny, normalizePath } from '../core/glob.js'

/** Changed files that are non-test code for this suite (PLAN 4.5). */
export function codeChanges(files: string[], suite: SuiteConfig): string[] {
  return files.filter((f) => {
    const rel = normalizePath(path.relative(suite.cwd, f))
    if (matchAny(suite.tests, rel)) return false
    if (suite.code.length) return !rel.startsWith('../') && matchAny(suite.code, rel)
    // No `code` globs: anything that is not a test file counts, except bbyu's own config.
    return !/^(bbyu\.config\.ya?ml|\.bbyu\/)/.test(f)
  })
}
