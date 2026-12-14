import { describe, expect, mock, test } from 'claude-code/testing'
import type { AgentSpawnInput, ModelUsage, On } from 'claude-code'

const ZERO: ModelUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

const spawnInput = (over: Partial<AgentSpawnInput>): AgentSpawnInput => ({
  tool_use_id: 'toolu_1',
  prompt: '',
  description: '',
  subagentType: 'general-purpose',
  provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-opus-5-5',
  background: false,
  fork: false,
  ...over,
})

type World = { models: (string | undefined)[]; toasts: string[]; llmCalls: string[] }

/** The world beneath the plugin: a store, the ui lines, a spawn bottom that records the model. */
const setup = (on: On, llmAnswer?: string): World => {
  const world: World = { models: [], toasts: [], llmCalls: [] }
  mock.store(on)
  on('ui.toast', ($, e) => {
    world.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('agent.spawn', ($, e) => {
    world.models.push(e.model)
    return { model: e.model ?? e.parentModel, agentId: `agent-${world.models.length}` }
  })
  on('model.complete', ($, e) => {
    world.llmCalls.push(e.model)
    return {
      value:
        llmAnswer === undefined
          ? ({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: ZERO } as const)
          : ({ isAnswered: true, text: llmAnswer, usage: ZERO } as const),
    }
  })
  return world
}

describe('agent.spawn routing', () => {
  test('a search task on general-purpose goes to haiku, with a toast', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Find the config loader' }))
    expect(world.models).toEqual(['haiku'])
    expect(world.toasts[0]).toContain('→ haiku')
  })

  test('an implementation task goes to sonnet', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Implement the login form' }))
    expect(world.models).toEqual(['sonnet'])
  })

  test('heavy reasoning stays on the parent', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Plan the architecture of the save system' }))
    expect(world.models).toEqual([undefined])
    expect(world.toasts).toEqual([])
  })

  test('an explicit model is never overridden', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Find usages', model: 'opus' }))
    expect(world.models).toEqual(['opus'])
  })

  test('forks, resumes and teammates are left alone', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Find usages', fork: true }))
    await $.agent.spawn(spawnInput({ description: 'Find usages', resume: { agentId: 'old' } }))
    await $.agent.spawn(spawnInput({ description: 'Find usages', isTeammate: true }))
    expect(world.models).toEqual([undefined, undefined, undefined])
  })

  test('another plugin’s namespaced agent keeps its own model', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Find usages', subagentType: 'ecc:planner' }))
    expect(world.models).toEqual([undefined])
  })

  test('never routes up from a cheaper parent', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(
      spawnInput({ description: 'Implement the parser', parentModel: 'claude-haiku-5-5' }),
    )
    expect(world.models).toEqual([undefined])
  })

  test('Explore is only ever routed to haiku', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Write a summary of tests', subagentType: 'Explore' }))
    expect(world.models).toEqual(['haiku'])
  })

  test('an ambiguous task asks haiku once and follows its answer', async ($, on) => {
    const world = setup(on, 'sonnet')
    await $.agent.spawn(spawnInput({ description: 'Handle the thing', prompt: 'Do what is needed' }))
    expect(world.llmCalls).toEqual(['haiku'])
    expect(world.models).toEqual(['sonnet'])
  })

  test('a failed LLM pass leaves the spawn on the parent', async ($, on) => {
    const world = setup(on)
    await $.agent.spawn(spawnInput({ description: 'Handle the thing', prompt: 'Do what is needed' }))
    expect(world.llmCalls).toEqual(['haiku'])
    expect(world.models).toEqual([undefined])
  })

  test('mode off routes nothing', async ($, on) => {
    const world = setup(on)
    await $.command.run({
      command: 'eco',
      args: 'off',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    await $.agent.spawn(spawnInput({ description: 'Find the config loader' }))
    expect(world.models).toEqual([undefined])
  })

  test('llm off leaves ambiguous tasks on the parent without a call', async ($, on) => {
    const world = setup(on, 'haiku')
    await $.command.run({
      command: 'eco',
      args: 'llm off',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    await $.agent.spawn(spawnInput({ description: 'Handle the thing', prompt: 'Do what is needed' }))
    expect(world.llmCalls).toEqual([])
    expect(world.models).toEqual([undefined])
  })
})
