import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

type $ = EngineInterface

/** How many scout ids are remembered. */
const SCOUTS_LIMIT = 200

export const scouts = atom({ plugin: 'eco-router', key: 'scouts' } as const, [])

/** The only programs a scout may run, each with the arguments that would write or start a program. */
const READERS = new Map<string, RegExp | undefined>([
  ...['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pwd', 'stat', 'du', 'df', 'cut', 'tr', 'nl'].map(
    name => [name, undefined] as const,
  ),
  ...['basename', 'dirname', 'realpath', 'which', 'echo', 'cd'].map(name => [name, undefined] as const),
  ['find', /^-(exec|ok|delete|fprint|fls)/],
  ['rg', /^--(pre|hostname-bin)(=|$)/],
])
const GIT_READERS = new Set([
  'log', 'status', 'diff', 'show', 'blame', 'ls-files', 'rev-parse', 'shortlog', 'describe',
])
/** --output, --ext-diff, --textconv; git accepts abbreviated options. */
const GIT_FORBIDDEN = /^--(ou|ext|textc)/

/** Unquoted characters bash takes literally. No glob, expansion, escape, comment or control character. */
const PLAIN = /[\p{L}\p{N}_\-.,/:=@%+^~]/u
const SEPARATOR = /\|\||&&|[|;]/y
/** Redirections that write nothing. */
const HARMLESS_REDIRECT = /(2>&1|[12&]?>[ \t]*\/dev\/null)(?=[ \t|;]|&&|$)/y

const matchAt = (pattern: RegExp, text: string, index: number): number => {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0].length ?? 0
}

/** Splits a command line into the words bash would run, or undefined when it is not plain enough to tell. */
function parse(command: string): string[][] | undefined {
  const commands: string[][] = [[]]
  let word: string | undefined
  const endWord = () => {
    if (word !== undefined) commands[commands.length - 1]!.push(word)
    word = undefined
  }
  for (let i = 0; i < command.length; ) {
    const char = command[i]!
    const redirect = word === undefined ? matchAt(HARMLESS_REDIRECT, command, i) : 0
    const separator = matchAt(SEPARATOR, command, i)
    if (redirect > 0) i += redirect
    else if (separator > 0) {
      endWord()
      commands.push([])
      i += separator
    } else if (char === ' ' || char === '\t') {
      endWord()
      i += 1
    } else if (char === "'" || char === '"') {
      const end = command.indexOf(char, i + 1)
      const quoted = command.slice(i + 1, end)
      // Double quotes still expand these.
      if (end < 0 || /[\r\n]/.test(quoted) || (char === '"' && /[$\x60\\]/.test(quoted))) return undefined
      word = (word ?? '') + quoted
      i = end + 1
    } else if (PLAIN.test(char)) {
      word = (word ?? '') + char
      i += 1
    } else return undefined
  }
  endWord()
  return commands
}

function isRead([program = '', ...args]: string[]): boolean {
  if (program !== 'git') return READERS.has(program) && !args.some(arg => READERS.get(program)?.test(arg))
  const afterDir = args[0] === '-C' ? args.slice(2) : args
  const [subcommand = '', ...rest] = afterDir[0] === '--no-pager' ? afterDir.slice(1) : afterDir
  return GIT_READERS.has(subcommand) && !rest.some(arg => GIT_FORBIDDEN.test(arg))
}

/** Whether a Bash command may write or run something else. Fails closed: what is not clearly a read counts as one. */
export const isMutating = (command: string): boolean => !(parse(command)?.every(isRead) ?? false)

export async function rememberScout($: $, agentId: string): Promise<void> {
  await update($, scouts, list =>
    [...list.filter(id => id !== agentId), agentId].slice(-SCOUTS_LIMIT),
  )
}

export async function isScout($: $, agentId: string | undefined): Promise<boolean> {
  return agentId !== undefined && (await read($, scouts)).includes(agentId)
}

export const denyText = (command: string): string =>
  `eco-router: le scout travaille en lecture seule, commande refusée (${command.slice(0, 80)}). Utilise Read, Grep ou Glob, ou une commande simple (ls, cat, rg, find, git log/status/diff/show) sans \$, \\, redirection ni * hors guillemets. Sinon, rapporte plutôt ce qu'il faudrait faire.`
