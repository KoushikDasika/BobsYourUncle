/**
 * A small, tolerant XML reader: enough for JUnit reports. It yields open,
 * close and text events with decoded attributes. No DTDs, no namespaces.
 */
export type XmlEvent =
  | { type: 'open'; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { type: 'close'; name: string }
  | { type: 'text'; text: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
    return ENTITIES[e] ?? m
  })
}

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g
  for (let m = re.exec(s); m; m = re.exec(s)) out[m[1]] = decodeEntities(m[3] ?? m[4] ?? '')
  return out
}

export function* xmlEvents(src: string): Generator<XmlEvent> {
  let i = 0
  while (i < src.length) {
    const lt = src.indexOf('<', i)
    if (lt < 0) {
      if (src.slice(i).trim()) yield { type: 'text', text: decodeEntities(src.slice(i)) }
      return
    }
    if (lt > i) {
      const t = src.slice(i, lt)
      if (t.trim()) yield { type: 'text', text: decodeEntities(t) }
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4)
      i = end < 0 ? src.length : end + 3
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9)
      yield { type: 'text', text: src.slice(lt + 9, end < 0 ? src.length : end) }
      i = end < 0 ? src.length : end + 3
    } else if (src.startsWith('<?', lt) || src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt)
      i = end < 0 ? src.length : end + 1
    } else {
      const end = findTagEnd(src, lt)
      const body = src.slice(lt + 1, end)
      i = end + 1
      if (body.startsWith('/')) yield { type: 'close', name: body.slice(1).trim() }
      else {
        const selfClosing = body.endsWith('/')
        const inner = selfClosing ? body.slice(0, -1) : body
        const sp = inner.search(/\s/)
        const name = sp < 0 ? inner : inner.slice(0, sp)
        yield { type: 'open', name, attrs: parseAttrs(sp < 0 ? '' : inner.slice(sp)), selfClosing }
        if (selfClosing) yield { type: 'close', name }
      }
    }
  }
}

/** The `>` that ends a tag, skipping quoted attribute values. */
function findTagEnd(src: string, from: number): number {
  let quote = ''
  for (let j = from + 1; j < src.length; j++) {
    const c = src[j]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === '>') return j
  }
  return src.length - 1
}
