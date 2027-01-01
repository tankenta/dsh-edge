/**
 * Presents a conversation that spans several sessions to the Web client as the one session it opened. The client
 * speaks upstream's Remote protocol, whose Host answers for single sessions: requests are pointed at the session
 * that is live now, and everything that comes back carries the conversation's id and event numbering.
 *
 * A conversation that never switched passes through unchanged.
 */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { countMessages, type EdgeConversations, type SessionLink } from './edge-conversation.ts'

type Row = Record<string, unknown>
type Baseline = { asOfSeq: number; values: Row }
type EventRecord = { type: 'event'; event: SessionEvent }
type Window = { beforeSeq?: number; throughSeq?: number; maxMessages?: number; turnWindow?: { minMessages: number } }

/** What the translation reads from the session store. */
export interface ConversationSource {
  page(conversation: SessionId, beforeSeq: number | undefined, maxMessages: number): Promise<{ events: SessionEvent[]; hasMore: boolean }>
  parentSession(child: SessionId): Promise<SessionId | undefined>
}

const ID_KEYS = ['sessionId', 'agentId', 'parentSessionId']
const DEFAULT_MAX_MESSAGES = 50
/**
 * Endpoints that take the conversation's own id: the workspace lists and session creation store it, reminders
 * resolve it themselves, and message ratings are stored under it.
 */
const KEEPS_ID = /^(?:workspace|schedule|messageFeedback)\/|^session\/(?:list|create)$/u

const row = (value: unknown): Row | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : undefined

export class ConversationRemote {
  constructor(private readonly conversations: EdgeConversations, private readonly source: ConversationSource) {}

  /** Point a request at the session that holds what it names. */
  async request(endpoint: string, args: Row): Promise<Row> {
    if (KEEPS_ID.test(endpoint)) return args
    const nested = row(args.request)
    const target = await this.target(endpoint, nested ?? args)
    return nested === undefined ? target : { ...this.live(args), request: target }
  }

  private async target(endpoint: string, request: Row): Promise<Row> {
    // A subagent answers only to the session that started it, which a switch may have closed since.
    if (typeof request.parentSessionId === 'string' && typeof request.childSessionId === 'string') {
      const parent = await this.source.parentSession(request.childSessionId as SessionId)
      const same = parent !== undefined && this.conversations.linkOf(parent).conversation === this.conversations.linkOf(request.parentSessionId).conversation
      return same ? { ...request, parentSessionId: parent } : request
    }
    if (endpoint === 'toolResults/watch' && typeof request.sessionId === 'string' && typeof request.seq === 'number') {
      const found = this.conversations.locate(request.sessionId, request.seq)
      return { ...request, sessionId: found.link.session, seq: found.seq }
    }
    const address = row(request.address)
    return { ...this.live(request), ...address === undefined ? {} : { address: await this.target(endpoint, address) } }
  }

  private live(value: Row): Row {
    return this.mapIds(value, id => this.conversations.latest(id))
  }

  private mapIds(value: Row, map: (id: string) => string): Row {
    const ids = ID_KEYS.flatMap(key => typeof value[key] === 'string' ? [[key, map(value[key])]] : [])
    return ids.length === 0 ? value : { ...value, ...Object.fromEntries(ids) as Row }
  }

  /** The id the client knows; undefined for a session it must not see yet. */
  private shown(session: string): string | undefined {
    return this.conversations.opening.has(session) ? undefined : this.conversations.linkOf(session).conversation
  }

  /**
   * The conversation that a session address names, when it has switched at least once.
   * @param args - the client's arguments, before {@link request}.
   */
  private switched(args: Row): SessionLink | undefined {
    const address = row((row(args.request) ?? args).address)
    if (address?.kind !== 'session' || typeof address.sessionId !== 'string') return undefined
    const link = this.conversations.linkOf(this.conversations.latest(address.sessionId))
    return link.n === 0 ? undefined : link
  }

  /** Answer `session/page` for a switched conversation; undefined leaves the request to upstream. */
  async page(args: Row): Promise<Row | undefined> {
    const link = this.switched(args)
    if (link === undefined) return undefined
    const window = (row(args.request) ?? args) as Window
    const end = Math.min(window.beforeSeq ?? Infinity, window.throughSeq === undefined ? Infinity : window.throughSeq + 1)
    const page = await this.source.page(link.conversation as SessionId, end === Infinity ? undefined : end, budget(window))
    return { records: page.events.map(event => ({ type: 'event', event })), hasMore: page.hasMore }
  }

  /** Translate one unary result. */
  result(endpoint: string, args: Row, value: unknown): unknown {
    const result = row(value)
    if (result === undefined) return value
    if (endpoint === 'session/projections' && result.kind === 'sequenced') {
      const id = (row(args.request) ?? args).sessionId
      return typeof id === 'string' ? { ...result, ...this.baseline(this.conversations.linkOf(this.conversations.latest(id)), result as unknown as Baseline) } : value
    }
    if (endpoint === 'session/search' && Array.isArray(result.items)) {
      // Several sessions of one conversation may match; the first is the best hit.
      const items = new Map<string, Row>()
      for (const item of result.items as (Row & { sessionId: string })[]) {
        const id = this.shown(item.sessionId)
        if (id !== undefined && !items.has(id)) items.set(id, { ...item, sessionId: id })
      }
      return { ...result, items: [...items.values()] }
    }
    return value
  }

  /** Translate the frames of one stream opened with the client's arguments. */
  async *frames(endpoint: string, args: Row, source: AsyncIterable<unknown>): AsyncIterable<unknown> {
    const address = endpoint === 'session/follow' ? row((row(args.request) ?? args).address) : undefined
    // Bound to the session it follows now: after a switch the client opens the stream again.
    const followed = address?.kind === 'session' && typeof address.sessionId === 'string' ? this.conversations.latest(address.sessionId) : undefined
    for await (const value of source) {
      const frame = row(value)
      let shown: unknown = value
      if (frame !== undefined && followed !== undefined) shown = await this.followFrame(followed, frame, budget((row(args.request) ?? args) as Window))
      else if (frame !== undefined && endpoint === 'session/control') shown = this.controlFrame(frame)
      else if (frame !== undefined && endpoint === '$events') shown = this.eventFrame(frame)
      if (shown !== undefined) yield shown
    }
  }

  private async followFrame(session: string, frame: Row, wanted: number): Promise<unknown> {
    // Read per frame: a switch gives the session an end while its last frames are still on their way.
    const link = this.conversations.linkOf(session)
    const at = (seq: unknown): number => this.conversations.toLogical(link, seq as number)
    if (frame.type === 'event') {
      const event = this.conversations.visible(link, frame.event as SessionEvent)
      return event === undefined ? undefined : { ...frame, event }
    }
    if (link.n === 0) return frame
    if (frame.type === 'assistant-stream') {
      const inner = frame.frame as Row
      const outcome = row(inner.outcome)
      return { ...frame, frame: {
        ...inner,
        ...inner.startedAfterSeq === undefined ? {} : { startedAfterSeq: at(inner.startedAfterSeq) },
        ...typeof outcome?.seq === 'number' ? { outcome: { ...outcome, seq: at(outcome.seq) } } : {},
      } }
    }
    if (frame.type !== 'snapshot') return frame
    const records = frame.records as EventRecord[]
    let events = records.flatMap(record => this.conversations.visible(link, record.event) ?? [])
    let hasMore = true
    const missing = wanted - countMessages(events)
    // The session starts here: continue with the end of the one before it.
    if ((frame.hasMore !== true || events.length < records.length) && missing > 0) {
      const older = await this.source.page(link.conversation as SessionId, link.base, missing)
      events = [...older.events, ...events]
      hasMore = older.hasMore
    }
    const stream = row(frame.assistantStream)
    const attempt = row(stream?.activeAttempt)
    return {
      ...frame,
      header: { ...frame.header as Row, id: link.conversation },
      cursor: at(frame.cursor),
      records: events.map(event => ({ type: 'event', event })),
      hasMore,
      projections: this.baseline(link, frame.projections as Baseline),
      ...attempt === undefined ? {} : { assistantStream: { ...stream, activeAttempt: { ...attempt, startedAfterSeq: at(attempt.startedAfterSeq) } } },
    }
  }

  private baseline<T extends Baseline>(link: SessionLink, block: T): T {
    return { ...block, asOfSeq: this.conversations.toLogical(link, block.asOfSeq),
      values: Object.fromEntries(Object.entries(block.values).map(([key, value]) => [key, this.projection(link, key, value)])) }
  }

  /** The turn outline is the only projection the client reads event positions from. */
  private projection(link: SessionLink, key: string, value: unknown): unknown {
    return key === 'turnOutline' && Array.isArray(value)
      ? value.map((turn: Row) => ({ ...turn, seq: this.conversations.toLogical(link, turn.seq as number) })) : value
  }

  private controlFrame(frame: Row): Row | undefined {
    if (frame.type === 'baseline') {
      const blocks = (frame.value as { projections: Record<string, Baseline> }).projections
      const projections = Object.entries(blocks).flatMap(([id, block]) => {
        const link = this.conversations.linkOf(id)
        return link.end !== undefined || this.conversations.opening.has(id) ? [] : [[link.conversation, this.baseline(link, block)]]
      })
      return { ...frame, value: { ...frame.value as Row, projections: Object.fromEntries(projections) as Row } }
    }
    if (frame.type !== 'projection') return frame
    const id = frame.sessionId as string
    if (this.conversations.opening.has(id)) return undefined
    const link = this.conversations.linkOf(id)
    const seq = this.conversations.toLogical(link, frame.seq as number)
    if (link.end !== undefined && seq >= link.end) return undefined
    return { ...frame, sessionId: link.conversation, seq,
      changes: (frame.changes as { key: string; val: unknown }[]).map(change => ({ ...change, val: this.projection(link, change.key, change.val) })) }
  }

  private eventFrame(frame: Row): Row | undefined {
    if (typeof frame.agentId === 'string') return { ...frame, agentId: this.shown(frame.agentId) ?? frame.agentId }
    if (frame.type !== 'emit' || !Array.isArray(frame.args)) return frame
    const [first, ...rest] = frame.args as unknown[]
    if (typeof first === 'string' && String(frame.event).startsWith('api-session/')) {
      const id = this.shown(first)
      return id === undefined ? undefined : { ...frame, args: [id, ...rest] }
    }
    const payload = row(first)
    if (typeof payload?.sessionId !== 'string') return frame
    const id = this.shown(payload.sessionId)
    if (id === undefined) return undefined
    const link = this.conversations.linkOf(payload.sessionId)
    if (frame.event === 'api-session/added') {
      // A closed session no longer describes the conversation.
      if (link.end !== undefined) return undefined
      const block = row(payload.projections) as (Row & Baseline) | undefined
      return { ...frame, args: [{ ...payload, sessionId: id, ...block?.kind === 'sequenced' ? { projections: this.baseline(link, block) } : {} }, ...rest] }
    }
    return { ...frame, args: [{ ...payload, sessionId: id }, ...rest] }
  }
}

/** Messages a window asks for: the client accepts a page once it holds `minMessages` of them. */
function budget(window: Window): number {
  return window.turnWindow?.minMessages ?? window.maxMessages ?? DEFAULT_MAX_MESSAGES
}
