import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ReportFormat, ToolRunner } from '../core/model.js'
import { shellQuote } from './quote.js'

/**
 * Runners that write a report bbyu reads when given the right flags, so a
 * suite names the runner and nothing about reports.
 */
export interface Tool {
  /** The command when the suite sets no `run`. */
  run: string
  format: ReportFormat
  /** The report's name in the run's report directory. */
  file: string
  /** The flags that write the report to `report`. */
  flags: (report: string) => string
  /** The tool as a command line names it. */
  word: RegExp
  /** Environment variable the tool reads more arguments from: they reach it through a recipe that passes none on. */
  argsEnv?: string
  /** The flags that leave tests out; without it the suite needs `run_except`. */
  except?: (tests: readonly { file: string; name: string }[]) => string
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/**
 * Jest and Vitest only pick tests by name, in every file: a pattern that
 * matches every other full name. Titles are joined by ` > ` in Vitest 5 and by
 * a space in Jest and older Vitest.
 */
function byName(tests: readonly { name: string }[]): string {
  const names = tests.map((t) => t.name.split(' › ').map(escapeRegex).join('( > | )'))
  return `--testNamePattern=${shellQuote(`^(?!\\s*(${names.join('|')})$)`)}`
}

export const TOOLS: Readonly<Record<ToolRunner, Tool>> = {
  pytest: {
    run: 'pytest',
    format: 'junit',
    file: 'pytest.xml',
    // The default JUnit family leaves out each test's file.
    flags: (r) => `-o junit_family=xunit1 --junitxml=${shellQuote(r)}`,
    word: /\bpytest\b/,
    argsEnv: 'PYTEST_ADDOPTS',
    except: (tests) => tests.map((t) => `--deselect ${shellQuote(`${t.file}::${t.name}`)}`).join(' '),
  },
  vitest: {
    run: 'npx vitest run',
    format: 'jest-json',
    file: 'vitest.json',
    flags: (r) => `--reporter=default --reporter=json --outputFile.json=${shellQuote(r)}`,
    word: /\bvitest\b/,
    except: byName,
  },
  jest: {
    run: 'npx jest',
    format: 'jest-json',
    file: 'jest.json',
    flags: (r) => `--json --outputFile=${shellQuote(r)}`,
    word: /\bjest\b/,
    except: byName,
  },
  phpunit: {
    run: 'vendor/bin/phpunit',
    format: 'junit',
    file: 'phpunit.xml',
    flags: (r) => `--log-junit ${shellQuote(r)}`,
    word: /\b(phpunit|pest)\b|\bartisan test\b/,
    // One class per file, named after it.
    except: (tests) => `--exclude-filter ${shellQuote(`/(^|\\\\)(${tests.map((t) => `${escapeRegex(path.posix.basename(t.file, '.php'))}::${escapeRegex(t.name)}`).join('|')})$/`)}`,
  },
  'node-test': {
    run: 'node --test',
    format: 'junit',
    file: 'node-test.xml',
    flags: (r) => `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${shellQuote(r)}`,
    word: /\bnode\b.*--test\b/,
  },
}

/** Whether the command starts containers, which see neither bbyu's environment nor its report directory. */
export const inContainer = (command: string) => /\b(docker|podman|docker-compose|nerdctl|kubectl)\b/.test(command)

/** A command that takes more arguments at its end: npm hands a script only what follows `--`. */
export function takingArgs(command: string): string {
  return /^\s*npm\s+(run(-script)?\s+\S+|test|t)\b/.test(command) && !/\s--(\s|$)/.test(command) ? `${command} --` : command
}

/** `flags` before the files a template names, else at its end. */
export function withFlags(template: string, flags: string): string {
  const at = template.indexOf('{files')
  return at < 0 ? `${takingArgs(template)} ${flags}` : `${template.slice(0, at)}${flags} ${template.slice(at)}`
}

/** A directory whose `mix` adds bbyu's formatter to `mix test`, for an ExUnit suite started by a recipe or a script. */
export const MIX_WRAPPER = fileURLToPath(new URL('../../src/runners/wrappers', import.meta.url))
