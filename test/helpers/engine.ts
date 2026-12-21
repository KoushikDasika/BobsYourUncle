import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './tmp.js'

const FAKE = fileURLToPath(new URL('../fixtures/container/fake-engine.mjs', import.meta.url))

export interface FakeEngine {
  /** The engine CLI, for hardware.container.engine. */
  engine: string
  state: string
  /** Give the engine an image by name; returns its id. */
  addImage(name: string, id?: string): string
  /** Containers that exist now, with their labels and flags. */
  containers(): { id: string; labels: Record<string, string>; flags: string[]; status: string; image: string }[]
  /** Every call bbyu made, as argument lists. */
  calls(): string[][]
  /** List the CDI GPU device from now on. */
  listCdiGpu(): void
  /** Each container takes this long to start from now on. */
  startDelay(ms: number): void
  /** From now on, a child of each container's command is killed for memory, and the command goes on. */
  oomChild(): void
}

/** A container engine that runs each container's command on the host: bbyu's tests need no real engine. */
export function fakeEngine(): FakeEngine {
  const dir = tempDir('bbyu-engine-')
  const state = path.join(dir, 'state')
  mkdirSync(path.join(state, 'images'), { recursive: true })
  mkdirSync(path.join(state, 'containers'), { recursive: true })
  const engine = path.join(dir, 'fake-docker')
  writeFileSync(engine, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} --state ${JSON.stringify(state)} "$@"\n`)
  chmodSync(engine, 0o755)
  return {
    engine,
    state,
    addImage: (name, id = `sha256:${name.replace(/[^a-z0-9]/gi, '').padEnd(64, '0').slice(0, 64)}`) => {
      writeFileSync(path.join(state, 'images', name.replace(/\//g, '_')), id + '\n')
      return id
    },
    containers: () => readdirSync(path.join(state, 'containers')).map((f) => JSON.parse(readFileSync(path.join(state, 'containers', f), 'utf8'))),
    calls: () => (existsSync(path.join(state, 'calls.log')) ? readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    listCdiGpu: () => writeFileSync(path.join(state, 'cdi'), ''),
    startDelay: (ms) => writeFileSync(path.join(state, 'start-delay'), String(ms)),
    oomChild: () => writeFileSync(path.join(state, 'oom-child'), ''),
  }
}
