import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentSpec, CommandSpec, ModelUsage, On, PromptComposeInput } from 'claude-code'

const USAGE: ModelUsage = {
  input_tokens: 1000,
  output_tokens: 200,
  cache_read_input_tokens: 300,
  cache_creation_input_tokens: 0,
}

const PRESENTATION = { isFullscreen: false, columns: 80 } as const

const runEco = ($: Engine, args: string) =>
  $.command.run({ command: 'eco', args, origin: { kind: 'composer' }, presentation: PRESENTATION })

const composeInput = (tools: string[]): PromptComposeInput => ({
  model: 'claude-opus-5-5',
  promptModel: 'claude-opus-5-5',
  surfaces: ['terminal'],
  tools,
  outputStyle: null,
  traits: [],
})

type Registered = { agents: AgentSpec[]; tools: { name: string; isDeferred?: unknown }[]; commands: CommandSpec[] }

const setup = (on: On, store: Record<string, unknown> = {}) => {
  const registered: Registered = { agents: [], tools: [], commands: [] }
  const statuses: (string | undefined)[] = []
  mock.store(on, store)
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('agent.register', ($, e) => {
    registered.agents.push(e)
    return { value: { agent: `eco-router:${e.name}` } }
  })
  on('tool.register', ($, e) => {
    registered.tools.push({ name: e.name, isDeferred: e.isDeferred })
    return { value: { tool: `mcp__eco-router__${e.name}` } }
  })
  on('command.register', ($, e) => {
    registered.commands.push(e)
    return { value: { command: e.name } }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('agent.spawn', ($, e) => ({ model: e.model ?? 'claude-opus-5-5', agentId: 'agent-1' }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'intro', scope: 'shared' }] }))
  on('model.complete', ($, e) => ({
    value: { isAnswered: true, text: `ok:${e.model}`, usage: USAGE } as const,
  }))
  return { registered, statuses }
}

const START = { cwd: '.', surface: 'terminal', isInteractive: true } as const

describe('session start', () => {
  test('registers the two cheap agents, the quick tool and /eco', async ($, on) => {
    const { registered, statuses } = setup(on)
    await $.session.start(START)

    const byName = Object.fromEntries(registered.agents.map(a => [a.name, a]))
    expect(byName.scout?.model).toBe('haiku')
    expect(byName.scout?.tools).not.toContain('Edit')
    expect(byName.worker?.model).toBe('sonnet')
    expect(registered.tools).toEqual([{ name: 'quick', isDeferred: false }])
    expect(registered.commands.map(c => c.name)).toEqual(['eco'])
    expect(statuses.at(-1)).toBe('💸 éco: 0→haiku 0→sonnet')
  })

  test('restores the mode kept in the store', async ($, on) => {
    const { statuses } = setup(on, { settings: { mode: 'off', isLlmClassify: true } })
    await $.session.start(START)
    expect(statuses.at(-1)).toBe('💸 éco: off')
  })
})

describe('delegation policy', () => {
  test('is appended as a short session section when the Agent tool is offered', async ($, on) => {
    setup(on)
    const { sections } = await $.prompt.compose(composeInput(['Agent', 'Read']))
    const policy = sections.find(s => s.id === 'eco-router:policy')
    expect(policy?.scope).toBe('session')
    expect(policy?.text).toContain('eco-router:scout')
    expect((policy?.text.length ?? 0) < 1000).toBe(true)
  })

  test('is left out without the Agent tool, and in mode off', async ($, on) => {
    setup(on)
    const noAgent = await $.prompt.compose(composeInput(['Read']))
    expect(noAgent.sections.map(s => s.id)).toEqual(['intro'])
    await runEco($, 'off')
    const off = await $.prompt.compose(composeInput(['Agent']))
    expect(off.sections.map(s => s.id)).toEqual(['intro'])
  })
})

describe('quick tool', () => {
  test('answers with one haiku completion and its cost', async ($, on) => {
    setup(on)
    const out = await $.tool.call({ tool: 'mcp__eco-router__quick', task: 'résume', text: 'un long texte' })
    expect(String(out.result)).toContain('ok:haiku')
    expect(String(out.result)).toContain('1000 in / 200 out')
  })

  test('refuses an empty text without calling a model', async ($, on) => {
    setup(on)
    const out = await $.tool.call({ tool: 'mcp__eco-router__quick', task: 'résume', text: '  ' })
    expect(String(out.deny ?? out.text)).toContain('`text`')
  })
})

describe('scout guard', () => {
  test('a scout may read with Bash but not write; other agents are untouched', async ($, on) => {
    setup(on)
    const ran: string[] = []
    on('tool.call', { tool: 'Bash' }, ($, e) => {
      ran.push(e.command)
      return { result: { stdout: '', stderr: '', interrupted: false } } as never
    })
    await $.agent.spawn({
      tool_use_id: 'toolu_s',
      prompt: 'Lis le README',
      description: 'Lire le README',
      subagentType: 'eco-router:scout',
      provider: { plugin: 'eco-router', tier: 'user' },
      parentModel: 'claude-opus-5-5',
      background: false,
      fork: false,
    })

    // The engine stamps `agentId` (the loop the call runs in); a variable carries it past the typed literal.
    const bashIn = (command: string, agentId: string) => {
      const input = { tool: 'Bash', command, agentId } as const
      return $.tool.call(input)
    }
    const write = await bashIn('rm -rf build', 'agent-1')
    const readOk = await bashIn('git log -3', 'agent-1')
    const other = await bashIn('rm -rf build', 'agent-9')

    expect(String(write.deny ?? write.text)).toContain('lecture seule')
    expect(readOk.deny).toBe(undefined)
    expect(other.deny).toBe(undefined)
    expect(ran).toEqual(['git log -3', 'rm -rf build'])
  })
})

describe('stats', () => {
  test('a routed agent’s tokens are counted and /eco shows them', async ($, on) => {
    setup(on)
    await $.agent.spawn({
      tool_use_id: 'toolu_1',
      prompt: '',
      description: 'Find the config loader',
      subagentType: 'general-purpose',
      provider: { plugin: 'engine', tier: 'core' },
      parentModel: 'claude-opus-5-5',
      background: false,
      fork: false,
    })
    await $.turn.complete({
      answer: 'done',
      durationMs: 10,
      isAborted: false,
      turnId: 'turn-1',
      agentId: 'agent-1',
      usage: { ...USAGE, model: 'claude-haiku-5-5' },
      reason: 'answer',
    })
    const { text } = await runEco($, '')
    expect(text).toContain('Haiku  : 1 agent(s), 1.5k tokens')
    expect(text).toContain('Routage auto : 1')
  })

  test('reset clears the counts', async ($, on) => {
    const { statuses } = setup(on, {
      lifetime: { delegated: { haiku: 4, sonnet: 2 }, autoRouted: 3, tokens: { haiku: 9, sonnet: 9 }, quickCalls: 1, quickTokens: 5 },
    })
    await runEco($, 'reset')
    const { text } = await runEco($, '')
    expect(text).toContain('Depuis le début :\n  • Haiku  : 0 agent(s)')
    expect(statuses.at(-1)).toBe('💸 éco: 0→haiku 0→sonnet')
  })

  test('an unknown argument shows the usage', async ($, on) => {
    setup(on)
    const { text } = await runEco($, 'turbo')
    expect(text).toContain('Usage : /eco')
  })
})
