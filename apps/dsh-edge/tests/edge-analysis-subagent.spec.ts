import { describe, expect, it, vi } from 'vitest'
import * as EdgeAnalysisSubagent from '../src/edge-analysis-subagent.ts'
import { createEdgeCompaction } from '../src/edge-compaction.ts'
import * as EdgeMemory from '../src/edge-memory.ts'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import { agent, pluginHost, userMessage } from './fixtures/plugin-host.ts'

function open() {
  const host = pluginHost()
  const roles = new SubagentRoles(host.storage as never)
  EdgeMemory.apply(host.ctx, { storage: host.storage as never, roles })
  createEdgeCompaction(host.storage as never)
  EdgeAnalysisSubagent.apply(host.ctx, { storage: host.storage as never, roles })
  const fetchAs = (url: string, caller: unknown) => host.guard({ name: 'web_fetch', arguments: { url }, agent: caller })
  return { host, roles, fetchAs }
}

describe('analysis subagent', () => {
  const main = agent('main')

  it('starts with its conversation\'s latest exchanges, recorded in its role before it exists', async () => {
    const { host, roles } = open()
    host.emit('session/event', main.session, userMessage('We move in April.', 1))
    host.emit('session/event', agent('elsewhere').session, userMessage('Another conversation.', 1))
    const start = vi.fn(async (spec: { childId: string; request: { prompt: { text: string }[] } }) => {
      expect(roles.isAnalysis(agent(spec.childId, 'main') as never)).toBe(true)
      return {}
    })
    Object.assign(host.services.subagents, { startActivation: start, resolveMaxDepth: () => 1 })
    await host.call('subagent_analyze', { description: 'Plan move', prompt: 'Which week?' }, main)
    const { text } = start.mock.calls[0]![0].request.prompt[0]!
    expect(text).toContain('user: We move in April.')
    expect(text).toContain('<task>\nWhich week?\n</task>')
    expect(text).not.toContain('Another conversation.')
    await expect(host.call('subagent_analyze', { description: 'x', prompt: 'x' }, agent('child', 'main'))).rejects.toThrow('Only the main agent')
  })

  it('limits pages to URLs the user wrote or a search returned, except for a research subagent', () => {
    const { host, roles, fetchAs } = open()
    roles.addAnalysis('analysis')
    const analysis = agent('analysis', 'main')
    host.emit('session/event', main.session, userMessage('見て https://www.example.com/a?b=1。', 1))
    host.emit('tools/result', { name: 'web_search', agent: main }, { value: { sources: [{ url: 'https://example.org/found' }] } })
    for (const url of ['http://example.com/a?b=1#part', 'https://example.org/found']) {
      expect(fetchAs(url, main)).toBeUndefined()
      expect(fetchAs(url, analysis)).toBeUndefined()
      expect(fetchAs(url, agent('elsewhere'))).toContain('Only pages')
    }
    for (const url of ['https://example.com/a?b=2', 'https://example.com/secret', 'https://user:secret@example.org/found', 'not a url']) {
      expect(fetchAs(url, main)).toContain('Only pages')
      expect(fetchAs(url, analysis)).toContain('Only pages')
    }
    expect(fetchAs('https://example.com/anything', agent('research', 'main'))).toBeUndefined()
  })

  it('does not accept a URL from a message the user did not write', () => {
    const { host, fetchAs } = open()
    host.emit('session/event', main.session, userMessage('https://example.net/x', 1, 'background-job'))
    expect(fetchAs('https://example.net/x', main)).toContain('Only pages')
  })
})
