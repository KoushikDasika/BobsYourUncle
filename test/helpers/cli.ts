import { main } from '../../src/cli/main.js'

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

async function run(cwd: string, argv: string[], stdin?: string): Promise<CliResult> {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    cwd,
    io: { out: (s) => (stdout += s), err: (s) => (stderr += s) },
    stdin: async () => {
      if (stdin === undefined) throw new Error('this test gives no stdin')
      return stdin
    },
  })
  return { code, stdout, stderr }
}

/** Run the CLI in-process with captured output. */
export async function bbyu(cwd: string, ...argv: string[]): Promise<CliResult> {
  return run(cwd, argv)
}

/** Run the CLI in-process with `stdin` as its standard input. */
bbyu.withStdin = (cwd: string, stdin: string, ...argv: string[]): Promise<CliResult> => run(cwd, argv, stdin)
