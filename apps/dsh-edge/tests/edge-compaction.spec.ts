import { describe, expect, it } from 'vitest'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import { conversationState, createEdgeCompaction, readMemory, saveCheckpoint } from '../src/edge-compaction.ts'
import * as EdgeMemory from '../src/edge-memory.ts'
import { EdgeToolResultPruner, missedTokens } from '../src/edge-token-meter.ts'
import { pluginHost } from './fixtures/plugin-host.ts'

describe('Edge compaction', () => {
  it('builds a conversation\'s state from its own contents and its unexpired cards', () => {
    const { ctx, storage } = pluginHost()
    EdgeMemory.apply(ctx, { storage: storage as never, roles: new SubagentRoles(storage as never) })
    createEdgeCompaction(storage as never)
    for (const [conversation, body] of [['a', 'first'], ['b', 'other'], ['a', 'second']]) {
      storage.sql.exec("INSERT INTO conversation_toc(conversation, session_id, at, body) VALUES (?, 's', 1, ?)", conversation!, body!)
    }
    for (const [conversation, body, expires] of [['a', 'kept', null], ['a', 'expired', 1], ['b', 'elsewhere', null]] as const) {
      storage.sql.exec("INSERT INTO memory_cards(body, conversation, source_session, source_seq, recorded_at, expires_at) VALUES (?, ?, 's', 1, 1, ?)", body, conversation, expires)
    }
    expect(conversationState(storage as never, 'a')).toBe('## Table of contents\n1. first\n3. second\n\n## Current facts\n- kept [card 1]')
  })

  it('saves notes and memories apart, and replaces only current memory cards', () => {
    const { ctx, storage } = pluginHost()
    EdgeMemory.apply(ctx, { storage: storage as never, roles: new SubagentRoles(storage as never) })
    createEdgeCompaction(storage as never)
    const save = (notes: string[], ...memories: object[]): void => saveCheckpoint(storage as never, 's', { seq: 1, conversation: 'a', toc: 'x', notes, memories: memories.flatMap(readMemory) })
    const live = (): string[] => conversationState(storage as never, 'a').split('## Current facts\n')[1]!.split('\n')
    const shown = () => EdgeMemory.listMemoryCards(storage as never).cards.filter(card => card.expiresAt === null || card.expiresAt > Date.now()).map(card => card.body)
    save(['Ten rows.'], { fact: 'Visit on Saturday.', until: '2999-01-02' }, { fact: 7 })
    expect(live()).toEqual(['- Visit on Saturday. [card 1]', '- Ten rows. [card 2]'])
    expect(EdgeMemory.listMemoryCards(storage as never).cards).toMatchObject([{ body: 'Visit on Saturday.', expiresAt: Date.parse('2999-01-02T12:00:00Z') }])
    save([], { fact: 'Visit on Sunday.', until: 'soon', replaces: '1' })
    expect(shown()).toEqual(['Visit on Sunday.'])
    // Back to the first wording: the expired card does not block it. A note, an unknown number, and an expired card stay as they are.
    save([], { fact: 'Visit on Saturday.', replaces: 3 }, { fact: 'Likes peaches.', replaces: 2 }, { fact: 'Has a Mac.', replaces: 99 }, { fact: 'Works nights.', replaces: 1 })
    expect(shown()).toEqual(['Works nights.', 'Has a Mac.', 'Likes peaches.', 'Visit on Saturday.'])
    expect(live()).toContain('- Ten rows. [card 2]')
  })

  it('corrects the token estimate for Japanese and leaves ASCII alone', () => {
    const message = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] }) as never
    expect(missedTokens(message('plain text'))).toBe(0)
    // 0.72 tokens per character, of which upstream's estimate already counts 0.25.
    expect(missedTokens(message('あ'.repeat(100)))).toBe(47)
  })

  it('offers the pruner only the results the model has already answered', () => {
    const log = ['user/message', 'tool/result', 'assistant/message', 'tool/result']
    let offered: readonly number[] = []
    const upstream = Object.getPrototypeOf(EdgeToolResultPruner.prototype) as { pruneSession: unknown }
    const original = upstream.pruneSession
    upstream.pruneSession = (session: { surface: { nodes: readonly number[] } }) => { offered = session.surface.nodes }
    try {
      const noop = () => undefined
      const session = { surface: { nodes: [0, 1, 2, 3] }, eventAt: (seq: number) => ({ type: log[seq] }), deriveEventMessage: noop, append: noop }
      const pruner = Object.create(EdgeToolResultPruner.prototype) as EdgeToolResultPruner
      pruner.pruneSession(session as never)
      expect(offered).toEqual([0, 1, 2])
      pruner.pruneEverything(session as never)
      expect(offered).toEqual([0, 1, 2, 3])
    } finally { upstream.pruneSession = original }
  })
})
