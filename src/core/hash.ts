import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** A file's content hash (16 hex digits), or null when it cannot be read. */
export function fileHash(file: string): string | null {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}
