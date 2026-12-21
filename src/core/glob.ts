/**
 * Glob matching for config paths: `**` crosses directories, `*` and `?` do not,
 * `{a,b}` alternates. Paths use forward slashes. A pattern ending in `/**`
 * matches the directory's contents at any depth.
 */
const cache = new Map<string, RegExp>()

export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob)
  if (hit) return hit
  let re = ''
  let depth = 0
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slashAfter = glob[i + 2] === '/'
        re += slashAfter ? '(?:.*/)?' : '.*'
        i += slashAfter ? 2 : 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c === '{') {
      re += '(?:'
      depth++
    } else if (c === '}' && depth > 0) {
      re += ')'
      depth--
    } else if (c === ',' && depth > 0) re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  const out = new RegExp('^' + re + '$')
  cache.set(glob, out)
  return out
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

/** `file` relative to `dir` when it is an absolute path under it; normalised as it is otherwise. */
export function relativeTo(file: string, dir?: string): string {
  const p = normalizePath(file)
  const root = dir ? `${normalizePath(dir).replace(/\/$/, '')}/` : null
  return root && p.startsWith(root) ? p.slice(root.length) : p
}

export function matchGlob(glob: string, file: string): boolean {
  return globToRegExp(normalizePath(glob)).test(normalizePath(file))
}

export function matchAny(globs: readonly string[], file: string): boolean {
  return globs.some((g) => matchGlob(g, file))
}
