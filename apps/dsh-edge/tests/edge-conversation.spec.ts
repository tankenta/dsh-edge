import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { addConversationColumn, buildHandoverSeed, EdgeConversations } from '../src/edge-conversation.ts'
import { MainSessionQueue } from '../src/main-session-queue.ts'
import { initializeSchedules } from '../src/schedule-store.ts'
import { TestDurableObjectStorage } from './main-session-queue.spec.ts'

function open() {
  const storage = new TestDurableObjectStorage()
  new MainSessionQueue(storage as never)
  initializeSchedules(storage as never)
  return { storage, conversations: new EdgeConversations(storage as never) }
}

const event = (seq: number, type: string, extra: object = {}) => ({ seq, type, time: 0, data: {}, ...extra }) as unknown as SessionEvent

describe('one conversation over several sessions', () => {
  it('keeps one id and one continuous numbering across switches', () => {
    const { storage, conversations } = open()
    // Session `b` starts from events 0, 7 and 8 of `a`, which had 10 events; `c` from 0 and 5 of `b`, which had 9.
    conversations.advance('a', 'b', [0, 7, 8], 10)
    conversations.advance('b', 'c', [0, 5], 9)
    expect(['a', 'b', 'c'].map(id => conversations.latest(id))).toEqual(['c', 'c', 'c'])
    const [, second, third] = conversations.chain('a')
    // Three inherited events and the seed marker are hidden; the first new event follows the old session's last.
    expect([0, 3, 4, 5].map(seq => conversations.visible(second!, event(seq, 'turn/start'))?.seq)).toEqual([undefined, undefined, 10, 11])
    expect(conversations.visible(third!, event(3, 'turn/start'))?.seq).toBe(15)
    // A reference to an inherited event names its first position.
    expect(conversations.visible(third!, event(4, 'request/header', { sourceEventSeqs: [1, 3] }))?.sourceEventSeqs).toEqual([11, 15])
    expect(conversations.linkOf('other')).toMatchObject({ conversation: 'other', n: 0 })
    storage.close()
  })

  it('hides what a closed session appends after the switch', () => {
    const { storage, conversations } = open()
    conversations.advance('a', 'b', [0, 7, 8], 10)
    conversations.advance('b', 'c', [0], 9)
    // Opening `a` or `b` again writes one event at the position its successor already uses.
    for (const [session, last] of [['a', 9], ['b', 8]] as const) {
      const link = conversations.linkOf(session)
      expect(conversations.visible(link, event(last, 'turn/end'))).toBeDefined()
      expect(conversations.visible(link, event(last + 1, 'session/end-seed'))).toBeUndefined()
    }
    expect([9, 10, 14, 15].map(seq => conversations.locate('a', seq)).map(({ link, seq }) => [link.session, seq]))
      .toEqual([['a', 9], ['b', 4], ['b', 8], ['c', 2]])
    storage.close()
  })

  it('moves queued inputs and reminders with the conversation', () => {
    const { storage, conversations } = open()
    storage.sql.exec("INSERT INTO dsh_schedule_tasks (id,session_id,conversation,record,active,due,created) VALUES ('t','a','a','{}',1,5,1)")
    conversations.advance('a', 'b', [0], 4)
    expect(storage.sql.exec('SELECT session_id, conversation FROM dsh_schedule_tasks').toArray()).toEqual([{ session_id: 'b', conversation: 'a' }])
    storage.close()
  })

  it('fills the conversation of rows stored before the column existed', () => {
    const { storage, conversations } = open()
    conversations.advance('a', 'b', [0], 4)
    storage.sql.exec('CREATE TABLE notes (session_id TEXT NOT NULL)')
    for (const id of ['a', 'b', 'x']) storage.sql.exec('INSERT INTO notes VALUES (?)', id)
    for (let run = 0; run < 2; run++) addConversationColumn(storage as never, 'notes', 'session_id')
    expect(storage.sql.exec('SELECT conversation FROM notes ORDER BY session_id').toArray()).toEqual([{ conversation: 'a' }, { conversation: 'a' }, { conversation: 'x' }])
    storage.close()
  })

  it('seeds a new session with the system prompt, summary, and recent turn only', () => {
    const append = { surfaceOp: 'append' }
    const log = [
      event(0, 'system/message', append),
      event(1, 'turn/start'),
      event(2, 'user/message', { ...append, data: { source: { kind: 'user' } } }),
      event(3, 'session/title', { data: { title: 'old' } }),
      event(4, 'session/title', { data: { title: 'new' } }),
      event(5, 'turn/start'),
      event(6, 'user/message', { ...append, data: { source: { kind: 'user' } } }),
      event(7, 'assistant/message', { ...append, sourceEventSeqs: [6] }),
      event(8, 'compaction/start'),
      event(9, 'user/message', { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, data: { source: { kind: 'compact-checkpoint' } } }),
    ]
    const built = buildHandoverSeed(log, [0, 9, 6, 7])!
    expect(built.map).toEqual([0, 9, 4, 5, 6, 7])
    expect(built.seed.map(entry => entry.seq)).toEqual([0, 1, 2, 3, 4, 5])
    expect(built.seed[5]).toMatchObject({ type: 'assistant/message', sourceEventSeqs: [4] })
    expect(buildHandoverSeed(log, [0, 2, 6, 7])).toBeUndefined()
  })
})
