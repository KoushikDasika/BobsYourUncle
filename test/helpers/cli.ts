import { main } from '../../src/cli/main.js'

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

/** Run the CLI in-process with captured output. */
export async function bbyu(cwd: string, ...argv: string[]): Promise<CliResult> {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, { cwd, io: { out: (s) => (stdout += s), err: (s) => (stderr += s) } })
  return { code, stdout, stderr }
}
