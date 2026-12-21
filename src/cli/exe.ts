/**
 * The entry of the single executable (scripts/build-exe.mjs). It is bundled
 * as CommonJS, so there is no top-level await here.
 */
import { main } from './main.js'

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (e: unknown) => {
    console.error(e)
    process.exitCode = 1
  },
)
