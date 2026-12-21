/**
 * Stopping bbyu stops what it started. A run is a process group of its own, so
 * a Ctrl-C in the terminal reaches bbyu alone: bbyu passes it on, then lets
 * the signal do what it would have done. A second signal does not wait.
 */
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const actions = new Set<() => Promise<unknown> | void>()
let stopping = false

const handlers = new Map(SIGNALS.map((s) => [s, () => void interrupted(s)]))

function uninstall(): void {
  for (const [s, h] of handlers) process.off(s, h)
}

/** On a signal: every action, then the signal itself. */
export async function interrupted(sig: NodeJS.Signals, raise: (sig: NodeJS.Signals) => void = (s) => process.kill(process.pid, s)): Promise<void> {
  if (!stopping) {
    stopping = true
    await Promise.allSettled([...actions].map(async (a) => a()))
  }
  stopping = false
  uninstall()
  raise(sig)
}

/** Do `action` if bbyu is stopped before the returned function is called. */
export function onInterrupt(action: () => Promise<unknown> | void): () => void {
  if (!actions.size) for (const [s, h] of handlers) process.on(s, h)
  actions.add(action)
  return () => {
    actions.delete(action)
    if (!actions.size) uninstall()
  }
}
