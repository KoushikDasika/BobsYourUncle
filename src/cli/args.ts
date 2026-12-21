/** Minimal argument reader: flags and options are removed as they are read; leftovers are an error. */
export class UsageError extends Error {
  override name = 'UsageError'
}

export class Args {
  private readonly rest: string[]
  constructor(argv: readonly string[]) {
    this.rest = [...argv]
  }

  /** Remove `--name` and return whether it was present. */
  flag(name: string): boolean {
    const i = this.rest.indexOf(name)
    if (i < 0) return false
    this.rest.splice(i, 1)
    return true
  }

  /** Remove `--name value` (or `--name=value`) and return the value. */
  opt(name: string): string | undefined {
    const eq = this.rest.findIndex((a) => a.startsWith(name + '='))
    if (eq >= 0) return this.rest.splice(eq, 1)[0].slice(name.length + 1)
    const i = this.rest.indexOf(name)
    if (i < 0) return undefined
    if (i + 1 >= this.rest.length || this.rest[i + 1].startsWith('--')) throw new UsageError(`${name} needs a value`)
    return this.rest.splice(i, 2)[1]
  }

  /** Every repetition of `--name value`. */
  opts(name: string): string[] {
    const out: string[] = []
    for (let v = this.opt(name); v !== undefined; v = this.opt(name)) out.push(v)
    return out
  }

  int(name: string, fallback: number, min = 0): number {
    const v = this.opt(name)
    if (v === undefined) return fallback
    const n = Number(v)
    if (!Number.isInteger(n) || n < min) throw new UsageError(`${name} expects a whole number of at least ${min}`)
    return n
  }

  /** Remove and return the next positional argument. */
  shift(): string | undefined {
    const i = this.rest.findIndex((a) => !a.startsWith('--') || a === '--')
    if (i < 0 || this.rest[i] === '--') return undefined
    return this.rest.splice(i, 1)[0]
  }

  /** Remove and return everything after `--`, verbatim (a command line to run); empty when there is no `--`. */
  afterDashes(): string[] {
    const i = this.rest.indexOf('--')
    return i < 0 ? [] : this.rest.splice(i).slice(1)
  }

  /** All remaining positionals; fails on any unknown option left over. */
  positionals(): string[] {
    this.done(true)
    const out = [...this.rest].filter((a) => a !== '--')
    this.rest.length = 0
    return out
  }

  /** What is left to read, as given. */
  peek(): readonly string[] {
    return [...this.rest]
  }

  /** Fail when anything is left unread. */
  done(allowPositionals = false) {
    const unknown = this.rest.find((a) => a.startsWith('--') && a !== '--')
    if (unknown) throw new UsageError(`unknown option ${unknown}`)
    if (!allowPositionals && this.rest.length) throw new UsageError(`unexpected argument ${this.rest[0]}`)
  }
}
