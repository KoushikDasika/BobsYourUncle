// A stand-in for a container engine CLI, for bbyu's own tests: it takes the
// docker flags bbyu uses, keeps its containers as JSON files under --state,
// and runs a container's command on the host in the directory its workdir
// is mounted from. Exit status 137 from the command reads as killed for
// memory, unless `kill` stopped it; so does any exit while <state>/oom-child
// exists (a child killed for memory, the command going on).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
if (argv[0] !== '--state') throw new Error('fake engine: --state <dir> first')
const state = argv[1]
const args = argv.slice(2)
mkdirSync(path.join(state, 'containers'), { recursive: true })
mkdirSync(path.join(state, 'images'), { recursive: true })
appendFileSync(path.join(state, 'calls.log'), JSON.stringify(args) + '\n')

const file = (id) => path.join(state, 'containers', `${id}.json`)
const load = (id) => {
  const full = readdirSync(path.join(state, 'containers')).map((f) => f.replace(/\.json$/, '')).find((x) => x === id || x.startsWith(id))
  return full ? JSON.parse(readFileSync(file(full), 'utf8')) : null
}
const save = (c) => writeFileSync(file(c.id), JSON.stringify(c))
const now = () => {
  const t = process.hrtime.bigint() % 1000000n
  return new Date().toISOString().replace(/\.(\d{3})Z$/, (_, ms) => `.${ms}${String(t).padStart(6, '0')}Z`)
}
const VALUED = new Set(['--label', '-v', '--workdir', '-e', '--user', '--network', '--cpus', '--cpuset-cpus', '--memory', '--memory-swap', '--device-read-bps', '--device-write-bps', '--device-read-iops', '--device-write-iops', '--shm-size', '--pids-limit', '--device', '--gpus', '--name', '--entrypoint'])

function parseCreate(rest) {
  const c = { labels: {}, mounts: [], env: {}, flags: [], workdir: '/', status: 'created' }
  let i = 0
  for (; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('-')) break
    if (!VALUED.has(a)) {
      c.flags.push(a)
      continue
    }
    const v = rest[++i]
    c.flags.push(a, v)
    if (a === '--label') c.labels[v.split('=')[0]] = v.split('=').slice(1).join('=')
    if (a === '-v') c.mounts.push(v)
    if (a === '--workdir') c.workdir = v
    if (a === '-e') c.env[v] = process.env[v] ?? ''
    if (a === '--cpus') c.env.FAKE_CPUS = v
    if (a === '--cpuset-cpus') c.env.FAKE_CPUSET = v
    if (a === '--memory') c.env.FAKE_MEMORY = v
    if (a === '--entrypoint') c.entrypoint = v
  }
  c.env.FAKE_CONTAINER = '1'
  c.image = rest[i]
  c.cmd = [...(c.entrypoint ? [c.entrypoint] : []), ...rest.slice(i + 1)]
  return c
}

/** The host directory a container path is mounted from: the longest mount target that holds it. */
function hostPath(c, p) {
  let best = null
  for (const m of c.mounts) {
    const [host, target] = m.split(':')
    if ((p === target || p.startsWith(target + '/')) && (!best || target.length > best.target.length)) best = { host, target }
  }
  return best ? path.join(best.host, p.slice(best.target.length)) : p
}

function create(rest) {
  const c = parseCreate(rest)
  c.id = createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex')
  save(c)
  process.stdout.write(c.id + '\n')
}

function start(id, done) {
  const c = load(id)
  if (!c) return done(1, `no such container ${id}`)
  // A slow start-up (an image to unpack): <state>/start-delay holds milliseconds.
  const delay = existsSync(path.join(state, 'start-delay')) ? Number(readFileSync(path.join(state, 'start-delay'), 'utf8')) : 0
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
  const child = spawn(c.cmd[0], c.cmd.slice(1), { cwd: hostPath(c, c.workdir), env: { ...process.env, ...c.env }, stdio: 'inherit', detached: true })
  c.status = 'running'
  c.pid = child.pid
  c.startedAt = now()
  save(c)
  child.on('close', (code, sig) => {
    const d = load(c.id)
    if (!d) return done(137)
    d.status = 'exited'
    d.pid = 0
    d.finishedAt = now()
    d.exitCode = code ?? (sig === 'SIGKILL' ? 137 : 143)
    // <state>/oom-child: a child process was killed for memory and the command went on; the engine still sets OOMKilled.
    d.oomKilled = (d.exitCode === 137 && !d.killed) || existsSync(path.join(state, 'oom-child'))
    save(d)
    done(d.exitCode)
  })
}

function kill(id) {
  const c = load(id)
  if (!c) return 1
  if (c.pid) {
    c.killed = true
    save(c)
    try {
      process.kill(-c.pid, 'SIGKILL')
    } catch {}
  }
  return 0
}

const [cmd, ...rest] = args
switch (cmd) {
  case 'version':
    console.log('29.0.0-fake')
    break
  case 'info':
    if (rest.join(' ').includes('DiscoveredDevices')) console.log(existsSync(path.join(state, 'cdi')) ? '[{"Source":"cdi","ID":"nvidia.com/gpu=all"}]' : '[]')
    else console.log(JSON.stringify({ CgroupVersion: '2', CgroupDriver: 'systemd', CpuCfsQuota: true, CPUSet: true, MemoryLimit: true, SwapLimit: true, PidsLimit: true }))
    break
  case 'image': {
    const name = rest.at(-1)
    // By name, or by id.
    const byId = readdirSync(path.join(state, 'images')).find((x) => readFileSync(path.join(state, 'images', x), 'utf8').trim() === name)
    const f = path.join(state, 'images', byId ?? name.replace(/\//g, '_'))
    if (!existsSync(f)) {
      console.error(`Error: No such image: ${name}`)
      process.exit(1)
    }
    console.log(readFileSync(f, 'utf8').trim())
    break
  }
  case 'build': {
    const tag = rest[rest.indexOf('-t') + 1]
    writeFileSync(path.join(state, 'images', tag), `sha256:${createHash('sha256').update(tag).digest('hex')}\n`)
    break
  }
  case 'create':
    create(rest)
    break
  case 'start':
    start(rest.at(-1), (code, err) => {
      if (err) console.error(err)
      process.exit(code)
    })
    break
  case 'run': {
    const rm = rest[0] === '--rm'
    const c = parseCreate(rm ? rest.slice(1) : rest)
    c.id = createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex')
    save(c)
    start(c.id, (code) => {
      if (rm) rmSync(file(c.id), { force: true })
      process.exit(code)
    })
    break
  }
  case 'inspect': {
    const id = rest.at(-1)
    const c = load(id)
    if (!c) {
      console.error(`Error: No such object: ${id}`)
      process.exit(1)
    }
    if (rest[0] === '--format') console.log(c.status === 'running' ? c.pid : 0)
    else console.log(JSON.stringify([{ Id: c.id, State: { Status: c.status, Pid: c.pid ?? 0, ExitCode: c.exitCode ?? 0, OOMKilled: !!c.oomKilled, StartedAt: c.startedAt ?? '0001-01-01T00:00:00Z', FinishedAt: c.finishedAt ?? '0001-01-01T00:00:00Z' } }]))
    break
  }
  case 'kill':
    process.exit(kill(rest.at(-1)))
    break
  case 'rm':
    for (const id of rest.filter((x) => !x.startsWith('-'))) {
      kill(id)
      const c = load(id)
      if (c) rmSync(file(c.id), { force: true })
    }
    break
  case 'ps': {
    const filter = rest[rest.indexOf('--filter') + 1] ?? ''
    const [, want] = /^label=(.*)$/.exec(filter) ?? []
    const [k, v] = (want ?? '').split('=')
    const all = readdirSync(path.join(state, 'containers')).map((f) => JSON.parse(readFileSync(path.join(state, 'containers', f), 'utf8')))
    const hit = all.filter((c) => k in c.labels && (v === undefined || c.labels[k] === v))
    for (const c of hit) console.log(rest.includes('-aq') ? c.id.slice(0, 12) : `${c.id.slice(0, 12)} ${c.labels[k]}`)
    break
  }
  case 'exec':
    process.exit(1)
    break
  default:
    console.error(`fake engine: unknown command ${cmd}`)
    process.exit(2)
}
