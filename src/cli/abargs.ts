/** The options of `bbyu ab`, read and checked; shared by the command and by `bbyu suite advise`'s tests of the commands it prints. */
import { parseArm, type ArmSpec } from '../engine/ab.js'
import { UsageError, type Args } from './args.js'

export interface AbArgs {
  suite: string | undefined
  /** Undefined: the default (A: the merge base, B: the working tree). */
  a: ArmSpec | undefined
  b: ArmSpec | undefined
  reps: number | undefined
  /** Untimed repetitions per arm for quality only (F and O), each with its own order seed where the runner takes one. */
  flakeReps: number | undefined
  seed: number | undefined
  timeoutSeconds: number | undefined
  /** A hardware profile both arms run under. */
  profile: string | undefined
  /** The image both arms run in, under the container backend. */
  image: string | undefined
  speedOnly: boolean
  allowCodeDiff: boolean
  keepWorktrees: boolean
  json: boolean
  last: boolean
}

const whole = (name: string, v: string | undefined, min: number) => {
  if (v === undefined) return undefined
  const n = Number(v)
  if (!Number.isInteger(n) || n < min) throw new UsageError(`${name} expects a whole number of at least ${min}`)
  return n
}

export function parseAbArgs(args: Args): AbArgs {
  const suite = args.opt('--suite')
  const aSpec = args.opt('--a')
  const bSpec = args.opt('--b')
  const reps = whole('--reps', args.opt('--reps'), 1)
  const flakeReps = whole('--flake-reps', args.opt('--flake-reps'), 1)
  const seed = whole('--seed', args.opt('--seed'), 0)
  const timeout = args.opt('--timeout')
  const out = {
    suite,
    a: aSpec !== undefined ? parseArm('A', aSpec) : undefined,
    b: bSpec !== undefined ? parseArm('B', bSpec) : undefined,
    reps,
    flakeReps,
    seed,
    timeoutSeconds: timeout === undefined ? undefined : Number(timeout),
    profile: args.opt('--profile'),
    image: args.opt('--image'),
    speedOnly: args.flag('--speed-only'),
    allowCodeDiff: args.flag('--allow-code-diff'),
    keepWorktrees: args.flag('--keep'),
    json: args.flag('--json'),
    last: args.flag('--last'),
  }
  args.done()
  if (out.timeoutSeconds !== undefined && !(out.timeoutSeconds > 0)) throw new UsageError('--timeout expects seconds above 0')
  if (!out.last && !suite) throw new UsageError('ab needs --suite')
  return out
}
