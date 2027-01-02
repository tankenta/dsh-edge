import { describe, expect, it } from 'vitest'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import { conversationState, createEdgeCompaction, readCard, saveCheckpoint } from '../src/edge-compaction.ts'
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
    storage.sql.exec("INSERT INTO working_notes(conversation, body, recorded_at) VALUES ('a', 'to do', 1), ('b', 'not here', 1)")
    expect(conversationState(storage as never, 'a')).toBe('## Table of contents\n1. first\n3. second\n\n## Working notes\n- to do\n\n## Memory cards\n- kept [card 1]')
  })

  it('saves notes and cards apart, and replaces only current memory cards', () => {
    const { ctx, storage } = pluginHost()
    EdgeMemory.apply(ctx, { storage: storage as never, roles: new SubagentRoles(storage as never) })
    createEdgeCompaction(storage as never)
    const save = (notes: string[], ...cards: object[]): void => saveCheckpoint(storage as never, 's', { seq: 1, conversation: 'a', toc: 'x', notes, cards: cards.flatMap(readCard) })
    const notes = (): string => conversationState(storage as never, 'a').split('## Working notes\n')[1]!.split('\n\n## Memory cards')[0]!
    const shown = () => EdgeMemory.listMemoryCards(storage as never).cards.filter(card => card.expiresAt === null || card.expiresAt > Date.now()).map(card => card.body)
    save(['Ten rows.'], { text: 'Visit on Saturday.', until: '2999-01-02' }, { text: 7 })
    expect(notes()).toBe('- Ten rows.')
    expect(EdgeMemory.listMemoryCards(storage as never).cards).toMatchObject([{ body: 'Visit on Saturday.', expiresAt: Date.parse('2999-01-02T12:00:00Z') }])
    save([], { text: 'Visit on Sunday.', until: 'soon', replaces: '1' })
    expect(shown()).toEqual(['Visit on Sunday.'])
    // Back to the first wording: the expired card does not block it. An unknown number and an expired card stay as they are.
    save([], { text: 'Visit on Saturday.', replaces: 2 }, { text: 'Has a Mac.', replaces: 99 }, { text: 'Works nights.', replaces: 1 })
    expect(shown()).toEqual(['Works nights.', 'Has a Mac.', 'Visit on Saturday.'])
    // The same words as a note do not keep a card from being saved, and notes are not repeated.
    save(['Ten rows.', 'Likes peaches.'])
    save([], { text: 'Likes peaches.' })
    expect(shown()[0]).toBe('Likes peaches.')
    expect(notes()).toBe('- Ten rows.\n- Likes peaches.')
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
