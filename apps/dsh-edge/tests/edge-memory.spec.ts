import { describe, expect, it } from 'vitest'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import * as EdgeMemory from '../src/edge-memory.ts'
import { EdgeConversations } from '../src/edge-conversation.ts'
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

  it('searches the messages of a conversation across its sessions, whatever their case and width', () => {
    const { host } = open()
    const storage = host.storage as never
    const conversations = new EdgeConversations(storage)
    const say = (session: string, text: string, seq: number, time: number): void => { host.emit('session/event', agent(session).session, { ...userMessage(text, seq), time }) }
    say('main', `${'あ'.repeat(200)}ＡＢＣ歯医者の予約${'い'.repeat(200)}`, 4, 1_000)
    host.storage.sql.exec("INSERT INTO conversation_sessions VALUES ('main', 1, 'main-2', '[]', 10)")
    say('main-2', '歯医者は火曜日', 3, 2_000)
    say('other', '歯医者', 1, 3_000)
    const search = (words: string, more = {}) => EdgeMemory.searchMessages(storage, conversations, { conversation: 'main', words, from: undefined, to: undefined, ...more })
    const all = search('歯医者').hits
    expect(all.map(hit => [hit.at, hit.role])).toEqual([[2_000, 'user'], [1_000, 'user']])
    // The second session's own numbering continues after the first session's ten events.
    expect(all[0]!.seq).toBeGreaterThanOrEqual(10)
    expect([all[1]!.seq, all[1]!.until]).toEqual([4, all[0]!.seq + 1])
    expect(search('abc 予約').hits.map(hit => hit.excerpt)).toEqual([expect.stringMatching(/^…あ+ＡＢＣ歯医者の予約い+…$/u)])
    expect(search('火曜日 予約')).toEqual({ hits: [] })
    expect(search('', { from: 1_500, to: 2_500 }).hits.map(hit => hit.at)).toEqual([2_000])
  })

  it('pages through search results', () => {
    const { host } = open()
    const storage = host.storage as never
    for (let seq = 1; seq <= 25; seq += 1) host.emit('session/event', main.session, { ...userMessage(`note ${String(seq)}`, seq), time: 1_000 + Math.floor(seq / 2) })
    const query = { conversation: 'main', words: 'note', from: undefined, to: undefined }
    const first = EdgeMemory.searchMessages(storage, new EdgeConversations(storage), query)
    const second = EdgeMemory.searchMessages(storage, new EdgeConversations(storage), { ...query, cursor: first.cursor! })
    expect([...first.hits, ...second.hits].map(hit => hit.seq)).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index))
    expect(second.cursor).toBeUndefined()
  })

  it('deletes the cards compaction stored before working notes had their own table, once', async () => {
    const host = pluginHost()
    const { sql } = host.storage
    sql.exec('CREATE TABLE conversation_toc (id INTEGER PRIMARY KEY, conversation TEXT NOT NULL, session_id TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)')
    sql.exec("INSERT INTO conversation_toc(conversation, session_id, at, body) VALUES ('main', 'main', 10, 'contents')")
    sql.exec(`CREATE TABLE memory_cards (id INTEGER PRIMARY KEY, body TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,
      source_session TEXT NOT NULL, source_seq INTEGER NOT NULL, recorded_at INTEGER NOT NULL, expires_at INTEGER, conversation TEXT NOT NULL DEFAULT '')`)
    sql.exec("INSERT INTO memory_cards(body, source_session, source_seq, recorded_at, conversation) VALUES ('Table of ten rows', 'main', 1, 10, 'main'), ('Likes ten-pin bowling', 'main', 1, 11, 'main'), ('Ten pens', 'other', 1, 10, 'other')")
    const start = (): void => { EdgeMemory.apply(host.ctx, { storage: host.storage as never, roles: new SubagentRoles(host.storage as never) }) }
    start()
    const shown = () => EdgeMemory.listMemoryCards(host.storage as never).cards.map(card => card.body)
    expect(shown()).toEqual(['Ten pens', 'Likes ten-pin bowling'])
    expect(await host.call('memory_search', { query: 'en' }, main)).toMatchObject({ hits: [expect.stringContaining('bowling'), expect.stringContaining('pens')] })
    // A card that compaction writes from now on also carries the time of its contents entry, and must survive a restart.
    sql.exec("INSERT INTO memory_cards(body, source_session, source_seq, recorded_at, conversation) VALUES ('Works nights', 'main', 2, 10, 'main')")
    start()
    expect(shown()).toHaveLength(3)
  })

  it('replaces a current card, keeps the old one expired, and saves nothing for a wrong number', async () => {
    const { host } = open()
    const saved = (body: string, more = {}) => host.call('memory_save', { body, ...more }, main)
    await saved('The visit is on Saturday.', { pinned: true })
    await saved('The visit is on Sunday; it used to be Saturday.', { replaces: 1 })
    expect(await host.call('memory_search', { query: 'The visit' }, main)).toMatchObject({ hits: [expect.stringContaining('[card 2]')] })
    expect(host.contextText(main)).toBe('What you remember about the user:\n- The visit is on Sunday; it used to be Saturday.\n')
    await saved('Over.', { expiresInDays: -1 })
    for (const replaces of [1, 3, 99]) await expect(saved('Lost?', { replaces })).rejects.toThrow('Nothing was saved')
    const { cards } = EdgeMemory.listMemoryCards(host.storage as never)
    expect(cards.map(card => [card.id, card.expiresAt !== null && card.expiresAt <= Date.now()])).toEqual([[3, true], [2, false], [1, true]])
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
