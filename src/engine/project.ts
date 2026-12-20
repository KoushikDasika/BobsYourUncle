import { existsSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_FILES } from '../core/config.js'
import { gitToplevel } from '../core/git.js'

/**
 * The project root: the nearest directory at or above `start` holding a bbyu
 * config, else the git top level, else `start`.
 */
export function findRoot(start: string): string {
  let dir = path.resolve(start)
  for (;;) {
    if (CONFIG_FILES.some((f) => existsSync(path.join(dir, f)))) return dir
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return gitToplevel(start) ?? path.resolve(start)
}
