/**
 * `bbyu sample --out <file> -- <command>`: sample the host's load around any
 * command, for CI where bbyu does not start the run (docs/FLAKINESS.md 14.1).
 * `bbyu ingest --samples <file>` attaches the file to the run it ingests.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../core/config.js'
import { METRICS, startSampling, type Sample, type SamplerOptions } from '../runners/sampler.js'
import { UsageError, type Args } from './args.js'

export const SAMPLE_USAGE = `  sample --out <file> [--every MS] -- <command> [args...]
                             run a command and sample the host's load around it (CPU, pressure, memory,
                             GPU; own and foreign) into <file>; exits with the command's code.
                             \`bbyu ingest <report> --samples <file>\` attaches it to the ingested run
`

export const SAMPLES_VERSION = 1

/** What `bbyu sample` writes. */
export interface SamplesFile {
  version: number
  /** Epoch ms when the command started: offsets count from here. */
  started_at: number
  finished_at: number
  sample_ms: number
  command: string[]
  exit_code: number | null
  samples: Sample[]
}

export class SamplesError extends Error {
  override name = 'SamplesError'
}

/** Read and check a samples file. */
export function readSamples(file: string): SamplesFile {
  let doc: Partial<SamplesFile>
  try {
    doc = JSON.parse(readFileSync(file, 'utf8')) as Partial<SamplesFile>
  } catch (e) {
    throw new SamplesError(`${file}: not a samples file (${(e as Error).message})`)
  }
  if (doc.version !== SAMPLES_VERSION) throw new SamplesError(`${file}: samples file version ${String(doc.version)}, this bbyu reads version ${SAMPLES_VERSION}`)
  if (typeof doc.started_at !== 'number' || typeof doc.sample_ms !== 'number' || !Array.isArray(doc.samples)) throw new SamplesError(`${file}: needs started_at, sample_ms and samples`)
  const samples = doc.samples.map((s) => {
    const row = { offset_ms: Number(s.offset_ms) } as Sample
    for (const m of METRICS) row[m] = typeof s[m] === 'number' && Number.isFinite(s[m]) ? s[m] : null
    return row
  })
  return { version: SAMPLES_VERSION, started_at: doc.started_at, finished_at: Number(doc.finished_at ?? doc.started_at), sample_ms: doc.sample_ms, command: doc.command ?? [], exit_code: doc.exit_code ?? null, samples }
}

/** Run `argv` in its own process group, sampling until it exits. Output passes through. */
export function sampleCommand(argv: string[], o: { cwd: string; sampleMs: number; out: (s: string) => void; err: (s: string) => void; sampling?: Partial<SamplerOptions> }): Promise<SamplesFile> {
  const sampling = startSampling(o.sampleMs, o.sampling)
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    if (child.pid !== undefined) sampling.attach(child.pid)
    child.stdout.setEncoding('utf8').on('data', o.out)
    child.stderr.setEncoding('utf8').on('data', o.err)
    child.on('error', (e) => {
      sampling.stop(started)
      reject(new SamplesError(`could not run ${argv[0]}: ${e.message}`))
    })
    child.on('close', (code, signal) => {
      const samples = sampling.stop(started)
      resolve({ version: SAMPLES_VERSION, started_at: started, finished_at: Date.now(), sample_ms: o.sampleMs, command: argv, exit_code: code ?? (signal ? 128 : null), samples })
    })
  })
}

export async function sampleCli(args: Args, root: string, io: { out(s: string): void; err(s: string): void }, sampling?: Partial<SamplerOptions>): Promise<number> {
  const out = args.opt('--out')
  const every = args.opt('--every')
  const argv = args.afterDashes()
  args.done()
  if (!out) throw new UsageError('sample needs --out <file>')
  if (!argv.length) throw new UsageError('sample needs a command after --')
  const sampleMs = every === undefined ? loadConfig(root).config.load.sample_ms || 1000 : Number(every)
  if (!Number.isInteger(sampleMs) || sampleMs < 100) throw new UsageError('--every expects milliseconds, at least 100')
  const file = await sampleCommand(argv, { cwd: root, sampleMs, out: (s) => io.out(s), err: (s) => io.err(s), ...(sampling ? { sampling } : {}) })
  const dest = path.resolve(root, out)
  mkdirSync(path.dirname(dest), { recursive: true })
  writeFileSync(dest, JSON.stringify(file) + '\n')
  io.err(`bbyu sample: ${file.samples.length} samples every ${sampleMs} ms into ${path.relative(root, dest) || dest}; the command exited ${file.exit_code ?? 'by signal'}\n`)
  return file.exit_code ?? 1
}
