/**
 * One visible conversation over a chain of short sessions. After a compaction the conversation continues in a new
 * session, so the long log leaves memory while its id, history, and event numbering stay the same outside.
 */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/**
 * One session of a conversation: its place in the chain, where its inherited events came from, and its first own
 * position. `end` is where the next session took over; the live session has none.
 */
export interface SessionLink { conversation: string; n: number; session: string; map: number[]; base: number; end?: number }
type LinkRow = { conversation: string; n: number; session_id: string; seed_map: string; base: number } & Record<string, SqlStorageValue>
type Loose = { type: string; seq: number; data: Record<string, unknown>; surfaceOp?: unknown; sourceEventSeqs?: number[] }

/** Log-only events that describe finished work; every other type keeps its latest state. */
const TRANSIENT = new Set(['agent/inbox/spliced', 'turn/start', 'turn/end', 'step/start', 'step/end', 'tool/call', 'session/end-seed',
  'session/title-llm-request', 'web/deepseek-search-llm-request', 'assistant/chunk', 'assistant/attempt'])

const linkOfRow = (row: LinkRow): SessionLink => ({ conversation: row.conversation, n: row.n, session: row.session_id, map: JSON.parse(row.seed_map) as number[], base: row.base })

/** Messages a history page counts toward its budget, as upstream's pagination does. */
export function countMessages(events: readonly SessionEvent[]): number {
  return events.filter(event => (event.type === 'user/message' || event.type === 'assistant/message') && event.surfaceOp === 'append').length
}

export class EdgeConversations {
  /** Sessions created for a switch that is not committed yet; nothing outside may see them. */
  readonly opening = new Set<string>()

  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_sessions (conversation TEXT NOT NULL, n INTEGER NOT NULL, session_id TEXT NOT NULL UNIQUE,
      seed_map TEXT NOT NULL, base INTEGER NOT NULL, PRIMARY KEY(conversation, n))`)
  }

  private rows(where: string, value: string): SessionLink[] {
    return this.storage.sql.exec<LinkRow>(`SELECT * FROM conversation_sessions WHERE ${where} = ? ORDER BY n`, value).toArray().map(linkOfRow)
  }

  /** Every session of a conversation, oldest first. */
  chain(conversation: string): SessionLink[] {
    const links: SessionLink[] = [{ conversation, n: 0, session: conversation, map: [], base: 0 }, ...this.rows('conversation', conversation)]
    return links.map((link, index) => index + 1 < links.length ? { ...link, end: links[index + 1]!.base } : link)
  }

  current(conversation: string): SessionId { return this.chain(conversation).at(-1)!.session as SessionId }
  /** The live session of the conversation that the given session belongs to. */
  latest(session: string): SessionId { return this.current(this.linkOf(session).conversation) }
  linkOf(session: string): SessionLink {
    const found = this.rows('session_id', session)[0]
    return this.chain(found?.conversation ?? session)[found?.n ?? 0]!
  }
  /** The session that holds a position of the visible conversation, and the event's position there. */
  locate(conversation: string, seq: number): { link: SessionLink; seq: number } {
    const link = this.chain(conversation).findLast(entry => entry.n === 0 || seq >= entry.base)!
    return { link, seq: toLocal(link, seq) }
  }
  /** Every session after a conversation's first, in order, so the last one seen for a conversation is its live one. */
  later(): SessionLink[] {
    return this.storage.sql.exec<LinkRow>('SELECT * FROM conversation_sessions ORDER BY conversation, n').toArray().map(linkOfRow)
  }

  /** Position in the visible conversation; an inherited event keeps its first position. */
  toLogical(link: SessionLink, seq: number): number {
    // The marker after the inherited events is never shown; the first new event takes `base`.
    return link.n === 0 ? seq : seq < link.map.length ? link.map[seq]! : link.base + seq - firstOwn(link)
  }

  /**
   * The event as the visible conversation shows it, or undefined for an inherited copy. Opening a closed session
   * can append to its log (`session/end-seed`); the next session owns those positions, so they stay hidden too.
   */
  visible(link: SessionLink, event: SessionEvent): SessionEvent | undefined {
    if (link.end !== undefined && this.toLogical(link, event.seq) >= link.end) return undefined
    if (link.n === 0) return event
    if (event.seq < firstOwn(link)) return undefined
    return rewrite(event as unknown as Loose, seq => this.toLogical(link, seq)) as unknown as SessionEvent
  }

  /** Commit point: queued inputs and reminders move with the conversation in one transaction. */
  advance(from: string, to: string, map: readonly number[], length: number): void {
    const old = this.linkOf(from)
    this.storage.transactionSync(() => {
      this.storage.sql.exec('INSERT INTO conversation_sessions VALUES (?,?,?,?,?)', old.conversation, old.n + 1, to,
        JSON.stringify(map.map(seq => this.toLogical(old, seq))), this.toLogical(old, length))
      for (const table of ['dsh_runtime_inputs', 'dsh_runtime_ready', 'dsh_schedule_tasks', 'dsh_schedule_deliveries', 'dsh_schedule_retry']) {
        this.storage.sql.exec(`UPDATE ${table} SET session_id = ? WHERE session_id = ?`, to, from)
      }
    })
  }
}

/** Record which conversation each row came from; rows from before the column take it from their session. */
export function addConversationColumn(storage: DurableObjectStorage, table: string, sessionColumn: string): void {
  if (storage.sql.exec(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'conversation'`).toArray().length > 0) return
  new EdgeConversations(storage)
  storage.transactionSync(() => {
    storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN conversation TEXT NOT NULL DEFAULT ''`)
    storage.sql.exec(`UPDATE ${table} SET conversation = coalesce((SELECT e.conversation FROM conversation_sessions e WHERE e.session_id = ${table}.${sessionColumn}), ${sessionColumn})`)
  })
}

export function firstOwn(link: { n: number; map: readonly number[] }): number { return link.n === 0 ? 0 : link.map.length + 1 }

export function toLocal(link: SessionLink, seq: number): number { return link.n === 0 ? seq : seq - link.base + firstOwn(link) }

/** Renumber an event and every sequence number it refers to. */
function rewrite(event: Loose, at: (seq: number) => number): Loose {
  const data = { ...event.data }
  for (const key of ['messageSeqs', 'shadowedSeqs']) if (Array.isArray(data[key])) data[key] = (data[key] as number[]).map(at)
  if (typeof data.headerSeq === 'number') data.headerSeq = at(data.headerSeq)
  const range = data.shadowedRange as { start: number; end: number } | undefined
  if (range !== undefined) data.shadowedRange = { start: at(range.start), end: at(range.end) }
  const op = event.surfaceOp as { op: string; startSeq: number; endSeq: number } | 'append' | undefined
  return { ...event, seq: at(event.seq), data,
    ...typeof op === 'object' ? { surfaceOp: { ...op, startSeq: at(op.startSeq), endSeq: at(op.endSeq) } } : {},
    ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs.map(at) } }
}

/**
 * The short log a new session starts from: exactly what the model
 * still sees (system prompt, summary, recent exchanges) plus the latest state
 * records. Undefined unless a compaction summary leads the surface.
 */
export function buildHandoverSeed(source: readonly SessionEvent[], nodes: readonly number[]): { seed: SessionEvent[]; map: number[] } | undefined {
  const events = source as unknown as readonly Loose[]
  const head = nodes.findIndex(seq => (events[seq]!.data.source as { kind?: string } | undefined)?.kind === 'compact-checkpoint')
  if (head < 0 || head + 1 >= nodes.length) return undefined
  // A pruned tool result sits late in the log but stands where the original did.
  const place = (seq: number): number => {
    const op = events[seq]!.surfaceOp
    return typeof op === 'object' && op !== null ? place((op as { startSeq: number }).startSeq) : seq
  }
  const tail = new Map(nodes.slice(head + 1).map(seq => [place(seq), seq]))
  const first = Math.min(...tail.keys())
  const start = events.findLastIndex((event, seq) => seq <= first && event.type === 'turn/start')
  const cut = start < 0 ? first : start
  const picked = nodes.slice(0, head + 1).map(seq => events[seq]!)
  const latest = new Map<string, Loose>()
  for (const event of events.slice(0, cut)) {
    if (event.surfaceOp === undefined && !TRANSIENT.has(event.type) && !event.type.startsWith('compaction/')) latest.set(event.type, event)
  }
  picked.push(...[...latest.values()].sort((a, b) => a.seq - b.seq))
  for (const event of events.slice(cut)) {
    if (event.type.startsWith('compaction/') || event.type === 'agent/inbox/spliced' || event.type === 'session/end-seed') continue
    if (event.surfaceOp === undefined) picked.push(event)
    else if (tail.has(event.seq) && event.surfaceOp === 'append') picked.push(events[tail.get(event.seq)!]!)
  }
  const map = picked.map(event => event.seq)
  const at = new Map(map.map((seq, index) => [seq, index]))
  const seed = picked.map((event, index) => {
    const { sourceEventSeqs, ...rest } = event
    const sources = sourceEventSeqs?.flatMap(seq => at.get(seq) ?? []).filter(seq => seq < index) ?? []
    const data = { ...event.data }
    if (Array.isArray(data.messageSeqs)) data.messageSeqs = (data.messageSeqs as number[]).flatMap(seq => at.get(seq) ?? [])
    if (typeof data.headerSeq === 'number') data.headerSeq = at.get(data.headerSeq) ?? 0
    return { ...rest, seq: index, data, ...event.surfaceOp === undefined ? {} : { surfaceOp: 'append' },
      ...sources.length === 0 || (event.data.source as { kind?: string } | undefined)?.kind === 'compact-checkpoint' ? {} : { sourceEventSeqs: sources } }
  })
  return { seed: seed as unknown as SessionEvent[], map }
}
