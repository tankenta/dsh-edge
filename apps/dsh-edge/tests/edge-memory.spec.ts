import { describe, expect, it } from 'vitest'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import * as EdgeMemory from '../src/edge-memory.ts'
import { agent, pluginHost, userMessage } from './fixtures/plugin-host.ts'

function open() {
  const host = pluginHost()
  const roles = new SubagentRoles(host.storage as never)
  EdgeMemory.apply(host.ctx, { storage: host.storage as never, roles })
  return { host, roles }
}

describe('Edge memory', () => {
  const main = agent('main')
  const research = agent('research', 'main')
  const analysis = agent('analysis', 'main')

  it('finds cards and original messages, Japanese substrings and short words included', async () => {
    const { host } = open()
    await host.call('memory_save', { body: '毎週金曜日に燃えるごみを出す', aliases: 'trash' }, main)
    host.emit('session/event', main.session, userMessage('The dentist moved to Tuesday.', 4))
    for (const query of ['燃えるごみ', 'ごみ', 'trash']) expect(await host.call('memory_search', { query }, main)).toMatchObject({ hits: [expect.stringContaining('金曜日')] })
    expect(await host.call('memory_search', { query: 'dentist' }, main)).toEqual({ hits: ['[original main#4] (conversation main) The dentist moved to Tuesday.'] })
    expect(await host.call('conversation_read', { session: 'main', seq: 4 }, main)).toEqual({ records: ['#4 user: The dentist moved to Tuesday.'] })
  })

  it('puts only pinned, unexpired cards in the always-read summary', async () => {
    const { host } = open()
    await host.call('memory_save', { body: 'Prefers short answers.', pinned: true }, main)
    await host.call('memory_save', { body: 'Not pinned.' }, main)
    await host.call('memory_save', { body: 'Expired.', pinned: true, expiresInDays: -1 }, main)
    expect(host.contextText(main)).toBe('What you remember about the user:\n- Prefers short answers.\n')
  })

  it('hides memory from a research subagent and lets an analysis subagent read but not write', async () => {
    const { host, roles } = open()
    roles.addAnalysis('analysis')
    await host.call('memory_save', { body: 'Prefers short answers.', pinned: true }, main)
    expect(host.contextText(research)).toBe('')
    await expect(host.call('memory_search', { query: 'short' }, research)).rejects.toThrow('not available')
    await expect(host.call('conversation_read', { session: 'main', seq: 1 }, research)).rejects.toThrow('not available')
    expect(host.contextText(analysis)).toContain('Prefers short answers.')
    expect(await host.call('memory_search', { query: 'short' }, analysis)).toMatchObject({ hits: [expect.stringContaining('short')] })
    await expect(host.call('memory_save', { body: 'x' }, analysis)).rejects.toThrow('not available')
    // What a subagent reads on the web must not become the user's memory.
    host.emit('session/event', research.session, userMessage('from a page', 2))
    expect(await host.call('memory_search', { query: 'from a page' }, main)).toEqual({ hits: [] })
  })

  it('lists cards with the message they came from, and forgets a deleted card everywhere', async () => {
    const { host } = open()
    const storage = host.storage as never
    host.emit('session/event', main.session, userMessage('Remember that the dentist is on Tuesday.', 1))
    for (let index = 0; index < 51; index += 1) await host.call('memory_save', { body: `Fact ${String(index)}.`, pinned: index === 50 }, main)
    const first = EdgeMemory.listMemoryCards(storage)
    expect([first.cards.length, first.hasMore]).toEqual([50, true])
    expect(first.cards[0]).toMatchObject({ body: 'Fact 50.', pinned: true, expiresAt: null, source: { conversation: 'main', session: 'main', seq: 1, body: 'Remember that the dentist is on Tuesday.' } })
    const last = EdgeMemory.listMemoryCards(storage, first.cards.at(-1)!.id)
    expect([last.cards.map(card => card.body), last.hasMore]).toEqual([['Fact 0.'], false])
    expect([EdgeMemory.deleteMemoryCard(storage, first.cards[0]!.id), EdgeMemory.deleteMemoryCard(storage, first.cards[0]!.id)]).toEqual([true, false])
    expect(await host.call('memory_search', { query: 'Fact 50' }, main)).toEqual({ hits: [] })
    expect(host.contextText(main)).toBe('')
  })
})
