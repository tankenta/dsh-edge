import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { expect, it } from 'vitest'
import { edgeSystemPrompt } from '../src/agent.ts'
import * as EdgePersonality from '../src/edge-personality.ts'
import { agent } from './fixtures/plugin-host.ts'

it('puts the personality first for the main agent only, and leaves its text as written', async () => {
  const personality = 'Your name is Fixture. Say {{hello}}.'
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, personaPrefix: edgeSystemPrompt('just-bash-direct', true) }).await()
  ctx.systemPrompt.variable('model', () => 'fixture-model')
  await ctx.plugin(EdgePersonality, { personality }).await()
  const promptFor = async (subject: unknown) => renderPrompt(await ctx.systemPrompt.assemble({ agent: subject } as never))
  const main = await promptFor(agent('main'))
  expect(main).toMatch(/^This is who you are/u)
  expect(main).toContain(`<personality>\n${personality}\n</personality>\n\nYou run on the dsh-edge software`)
  expect(main).not.toContain('You are dsh-edge')
  expect(await promptFor(agent('child', 'main'))).toMatch(/^You run on the dsh-edge software/u)
})

it('reads a blank variable as no personality', () => {
  expect(EdgePersonality.resolveEdgePersonality(undefined)).toBeUndefined()
  expect(EdgePersonality.resolveEdgePersonality(' \n')).toBeUndefined()
  expect(EdgePersonality.resolveEdgePersonality(' Kind.\n')).toBe('Kind.')
})
