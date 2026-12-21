import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * bbyu's own files: the grammars, the ExUnit formatter, the probe scripts,
 * package.json. From a checkout they are the package's. The single
 * executable (`pnpm build`, scripts/build-exe.mjs) carries them inside and
 * unpacks them once per build into a cache directory, because other programs
 * read them by path (`elixir -r`, `node --import`, a container mount).
 */

interface Sea {
  isSea(): boolean
  getAsset(key: string): ArrayBuffer
  getAsset(key: string, encoding: string): string
}

/** `node:sea`, where this Node has it (22.5 has not). */
function sea(): Sea | null {
  try {
    return createRequire(path.join(process.cwd(), 'x'))('node:sea') as Sea
  } catch {
    return null
  }
}

/** What the executable carries: every file by its path in the package, and whether it may be run. */
export interface OwnManifest {
  id: string
  files: { path: string; executable: boolean }[]
}

export const MANIFEST = 'bbyu-manifest.json'

/** Where to unpack: `BBYU_OWN_DIR`, the user's cache, or the temp directory when the home is not writable. */
function cacheDirs(): string[] {
  const home = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return [process.env.BBYU_OWN_DIR, path.join(home, 'bbyu'), path.join(os.tmpdir(), `bbyu-${os.userInfo().username}`)].filter((d): d is string => !!d)
}

/** Unpack into a directory of its own, then move it into place: two runs at once never see half of it. */
function unpackInto(base: string, s: Sea, m: OwnManifest): string {
  const dest = path.join(base, `own-${m.id}`)
  if (existsSync(path.join(dest, MANIFEST))) return dest
  mkdirSync(base, { recursive: true })
  const tmp = mkdtempSync(path.join(base, '.unpacking-'))
  for (const f of m.files) {
    const file = path.join(tmp, f.path)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(s.getAsset(f.path)), { mode: f.executable ? 0o755 : 0o644 })
  }
  writeFileSync(path.join(tmp, MANIFEST), JSON.stringify(m))
  try {
    renameSync(tmp, dest)
  } catch (e) {
    // Another run got there first.
    rmSync(tmp, { recursive: true, force: true })
    if (!existsSync(path.join(dest, MANIFEST))) throw e
  }
  dropOld(base, dest)
  return dest
}

const OLD_MS = 7 * 24 * 3600 * 1000

/** Remove what earlier builds unpacked and nothing has needed for a week; a build still in use unpacks again. */
function dropOld(base: string, keep: string): void {
  try {
    for (const name of readdirSync(base)) {
      const dir = path.join(base, name)
      if (name.startsWith('own-') && dir !== keep && Date.now() - statSync(dir).mtimeMs > OLD_MS) rmSync(dir, { recursive: true, force: true })
    }
  } catch {
    /* tidying up must never stop a command */
  }
}

function unpacked(s: Sea): string {
  const m = JSON.parse(s.getAsset(MANIFEST, 'utf8')) as OwnManifest
  let last: unknown
  for (const base of cacheDirs()) {
    try {
      return unpackInto(base, s, m)
    } catch (e) {
      last = e
    }
  }
  throw new Error(`bbyu cannot unpack its own files (tried ${cacheDirs().join(', ')}): ${(last as Error).message}; set BBYU_OWN_DIR to a writable directory`)
}

const built = sea()

/** True in the single executable. */
export const STANDALONE = !!built?.isSea()

/** The directory bbyu's own files are in. */
export const OWN_ROOT = STANDALONE ? unpacked(built!) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** One of bbyu's own files, by its path in the package. */
export const ownFile = (rel: string): string => path.join(OWN_ROOT, rel)

/** The command line that starts this bbyu again: the executable itself, or Node with the package's script. */
export const SELF: readonly string[] = STANDALONE ? [process.execPath] : [process.execPath, ownFile('bin/bbyu.js')]
