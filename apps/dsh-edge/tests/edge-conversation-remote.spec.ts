import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { ConversationRemote } from '../src/edge-conversation-remote.ts'
import { EdgeConversations } from '../src/edge-conversation.ts'
import { MainSessionQueue } from '../src/main-session-queue.ts'
import { initializeSchedules } from '../src/schedule-store.ts'
import { TestDurableObjectStorage } from './main-session-queue.spec.ts'

const event = (seq: number, type = 'user/message') => ({ seq, type, time: 0, data: {}, surfaceOp: 'append' }) as unknown as SessionEvent
const record = (seq: number, type?: string) => ({ type: 'event', event: event(seq, type) })

/** Session `b` continues `a`, which had 10 events, from its events 0 and 8; its first own event is 3, shown as 10. */
function open() {
  const storage = new TestDurableObjectStorage()
  new MainSessionQueue(storage as never)
  initializeSchedules(storage as never)
  const conversations = new EdgeConversations(storage as never)
  conversations.advance('a', 'b', [0, 8], 10)
  const page = vi.fn(async () => ({ events: [event(8), event(9)], hasMore: true }))
  const remote = new ConversationRemote(conversations, { page, parentSession: async child => (child === 'child' ? 'a' : undefined) as SessionId | undefined })
  const frames = async (endpoint: string, args: object, ...values: unknown[]) => {
    const source = async function* () { yield* values }
    const shown: unknown[] = []
    for await (const frame of remote.frames(endpoint, args as never, source())) shown.push(frame)
    return shown
  }
  return { conversations, page, remote, frames }
}
const address = (sessionId: string) => ({ request: { address: { kind: 'session', sessionId }, maxMessages: 50 } })

describe('a conversation over several sessions on the Remote protocol', () => {
  it('points requests at the session that holds what they name', async () => {
    const { remote } = open()
    expect(await remote.request('session/follow', address('a'))).toEqual(address('b'))
    expect(await remote.request('commands/execute', { agentId: 'a', line: '/compact' })).toEqual({ agentId: 'b', line: '/compact' })
    expect(await remote.request('toolResults/watch', { request: { sessionId: 'a', seq: 9 } })).toEqual({ request: { sessionId: 'a', seq: 9 } })
    expect(await remote.request('toolResults/watch', { request: { sessionId: 'a', seq: 11 } })).toEqual({ request: { sessionId: 'b', seq: 4 } })
    // A subagent started before the switch still belongs to the closed session.
    const child = { kind: 'subagent', parentSessionId: 'a', childSessionId: 'child', mode: 'unknown' }
    expect(await remote.request('session/follow', { request: { address: child } })).toEqual({ request: { address: child } })
    // Workspace lists store the conversation's own id.
    expect(await remote.request('workspace/archiveSession', { sessionId: 'a' })).toEqual({ sessionId: 'a' })
  })

  it('opens the history with the previous session and continues its numbering', async () => {
    const { frames, page } = open()
    const shown = await frames('session/follow', address('a'), {
      type: 'snapshot', header: { id: 'b' }, cursor: 4, hasMore: false, records: [0, 1, 2, 3, 4].map(seq => record(seq)),
      projections: { asOfSeq: 4, values: { title: 'x', turnOutline: [{ turn: 1, seq: 1 }, { turn: 2, seq: 3 }] } },
      assistantStream: { revision: 2, activeAttempt: { attemptId: 'x', startedAfterSeq: 4 } },
    }, record(5), { type: 'assistant-stream', frame: { type: 'end', outcome: { kind: 'settled', seq: 5 } } }) as Record<string, unknown>[]
    expect(page).toHaveBeenCalledWith('a', 10, 48)
    expect(shown[0]).toMatchObject({ header: { id: 'a' }, cursor: 11, hasMore: true,
      projections: { asOfSeq: 11, values: { title: 'x', turnOutline: [{ turn: 1, seq: 8 }, { turn: 2, seq: 10 }] } },
      assistantStream: { revision: 2, activeAttempt: { startedAfterSeq: 11 } } })
    expect((shown[0]!.records as { event: SessionEvent }[]).map(entry => entry.event.seq)).toEqual([8, 9, 10, 11])
    expect(shown.slice(1)).toMatchObject([{ event: { seq: 12 } }, { frame: { outcome: { seq: 12 } } }])
  })

  it('shows one session in the control and event streams', async () => {
    const { conversations, frames } = open()
    conversations.opening.add('c')
    const change = (sessionId: string, seq: number) => ({ type: 'projection', sessionId, seq, changes: [] })
    const block = { asOfSeq: 4, values: {} }
    expect(await frames('session/control', {}, { type: 'baseline', value: { projections: { a: block, b: block, c: block, other: block } } },
      change('a', 9), change('a', 10), change('b', 3), change('c', 1))).toEqual([
      { type: 'baseline', value: { projections: { a: { asOfSeq: 11, values: {} }, other: block } } },
      change('a', 9), change('a', 10),
    ])
    const emit = (name: string, ...args: unknown[]) => ({ type: 'emit', event: name, args })
    expect(await frames('$events', {}, emit('api-session/status', 'a', false), emit('api-session/status', 'b', true), emit('api-session/status', 'c', false),
      emit('api-session/added', { sessionId: 'a' }), emit('api-session/added', { sessionId: 'b' }), emit('api-session/added', { sessionId: 'c' }),
      { type: 'waterfall', event: 'user-questions/request', agentId: 'b' })).toEqual([
      emit('api-session/status', 'a', false), emit('api-session/status', 'a', true), emit('api-session/added', { sessionId: 'a' }),
      { type: 'waterfall', event: 'user-questions/request', agentId: 'a' },
    ])
  })

  it('leaves a conversation that never switched as it is', async () => {
    const { frames, page, remote } = open()
    const snapshot = { type: 'snapshot', cursor: 1, hasMore: true, records: [record(1)] }
    expect(await frames('session/follow', address('other'), snapshot)).toEqual([snapshot])
    expect(await remote.page(address('other'))).toBeUndefined()
    expect(page).not.toHaveBeenCalled()
  })
})
