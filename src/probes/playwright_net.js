// Which URLs the bbyu Playwright fixture lets through: loopback hosts and
// schemes that never reach the network. Pure, so it can be tested on its own.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])

/** True for a URL that stays on this machine. */
export function isLoopback(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return true
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return true // data:, blob:, about:, file:
  return LOOPBACK.has(u.hostname) || u.hostname.endsWith('.localhost') || /^127\./.test(u.hostname)
}
