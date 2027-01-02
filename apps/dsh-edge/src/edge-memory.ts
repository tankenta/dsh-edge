/** Three-layer memory (original messages, cards, always-read summary) as an ordinary DSH plugin over Durable Object SQLite. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { addConversationColumn, EdgeConversations, type SessionLink } from './edge-conversation.ts'
import { isSubagent, type SubagentRoles } from './edge-subagent-roles.ts'

export const name = 'edge-memory'
export const inject = ['systemPrompt', 'tools', 'agents']
export interface EdgeMemoryConfig { storage: DurableObjectStorage; roles: SubagentRoles }

const SUMMARY_MAX_CHARS = 1_500
const CARD_PAGE_SIZE = 50
const CARD_SOURCE_MAX_CHARS = 300
const SEARCH_PAGE_SIZE = 20
const SEARCH_MAX_ROWS = 3_000
const SEARCH_MAX_CHARS = 4_000_000
const HIT_EXCERPT_CHARS = 160
const HIT_LEAD_CHARS = 40
const HIT_MESSAGES_AFTER = 15

export interface MemoryCard {
  id: number
  body: string
  aliases: string
  pinned: boolean
  recordedAt: number
  expiresAt: number | null
  /** The user's message the card was saved after, shortened. Absent when the log does not have it. */
  source?: { conversation: string; session: string; seq: number; body: string; at: number }
}

/** Memory cards for the owner, newest first, expired ones included. */
export function listMemoryCards({ sql }: DurableObjectStorage, before = Number.MAX_SAFE_INTEGER): { cards: MemoryCard[]; hasMore: boolean } {
  const rows = sql.exec<CardRow>('SELECT * FROM memory_cards WHERE id < ? ORDER BY id DESC LIMIT ?', before, CARD_PAGE_SIZE + 1).toArray()
  const cards = rows.slice(0, CARD_PAGE_SIZE).map((row): MemoryCard => {
    const source = sql.exec<{ conversation: string; seq: number; body: string; at: number }>(
      "SELECT conversation, seq, body, at FROM memory_log WHERE session_id = ? AND seq <= ? AND role = 'user' ORDER BY seq DESC LIMIT 1", row.source_session, row.source_seq).toArray()[0]
    return {
      id: row.id, body: row.body, aliases: row.aliases, pinned: row.pinned === 1, recordedAt: row.recorded_at, expiresAt: row.expires_at,
      ...source === undefined ? {} : { source: { ...source, session: row.source_session, body: Array.from(source.body).slice(0, CARD_SOURCE_MAX_CHARS).join('') } },
    }
  })
  return { cards, hasMore: rows.length > CARD_PAGE_SIZE }
}

export interface MessageHit {
  /** Position in the visible conversation. */
  seq: number
  role: 'user' | 'assistant'
  at: number
  /** The message around the first match. */
  excerpt: string
  /** A history page that ends before this position shows the message with what was said after it. */
  until: number
}
export interface MessageQuery {
  conversation: string
  /** Every word must appear. Letter case and character width do not matter. */
  words: string
  from: number | undefined
  to: number | undefined
  /** Where the page before this one stopped. */
  cursor?: string
}

const folded = (text: string): string => text.normalize('NFKC').toLowerCase()

function excerptOf(body: string, word: string | undefined): string {
  // Folding can change lengths, so look in the original first and use the folded place only as an estimate.
  const exact = word === undefined ? 0 : body.toLowerCase().indexOf(word)
  const found = exact >= 0 ? exact : folded(body).indexOf(word!)
  const start = Math.max(0, found - HIT_LEAD_CHARS)
  const text = body.slice(start, start + HIT_EXCERPT_CHARS).toWellFormed()
  return `${start > 0 ? '…' : ''}${text}${start + HIT_EXCERPT_CHARS < body.length ? '…' : ''}`
}

/**
 * Messages of one conversation, newest first, across every session it has had. One call reads a bounded number of
 * messages, so a page can be short, or empty, while `cursor` still points at older ones.
 */
export function searchMessages({ sql }: DurableObjectStorage, conversations: EdgeConversations, query: MessageQuery): { hits: MessageHit[]; cursor?: string } {
  const words = folded(query.words).split(/\s+/u).filter(word => word !== '')
  const [at = Number.MAX_SAFE_INTEGER, seq = Number.MAX_SAFE_INTEGER] = query.cursor?.split('.').map(Number) ?? []
  const links = new Map<string, SessionLink>()
  const visibleSeq = (session: string, local: number): number => {
    const link = links.get(session) ?? conversations.linkOf(session)
    links.set(session, link)
    return conversations.toLogical(link, local)
  }
  const hits: MessageHit[] = []
  let read = 0
  let chars = 0
  for (const row of sql.exec<LogRow>(`SELECT session_id, seq, role, body, at FROM memory_log
    WHERE conversation = ? AND (at, seq) < (?, ?) AND at >= ? AND at < ? ORDER BY at DESC, seq DESC LIMIT ?`,
  query.conversation, at, seq, query.from ?? 0, query.to ?? Number.MAX_SAFE_INTEGER, SEARCH_MAX_ROWS + 1)) {
    const text = folded(row.body)
    read += 1
    chars += text.length
    if (words.every(word => text.includes(word))) {
      const later = sql.exec<{ session_id: string; seq: number }>('SELECT session_id, seq FROM memory_log WHERE conversation = ? AND (at, seq) > (?, ?) ORDER BY at, seq LIMIT ?',
        query.conversation, row.at, row.seq, HIT_MESSAGES_AFTER).toArray().at(-1) ?? row
      hits.push({ seq: visibleSeq(row.session_id, row.seq), role: row.role, at: row.at, excerpt: excerptOf(row.body, words[0]), until: visibleSeq(later.session_id, later.seq) + 1 })
    }
    if (hits.length === SEARCH_PAGE_SIZE || read === SEARCH_MAX_ROWS || chars >= SEARCH_MAX_CHARS) return { hits, cursor: `${String(row.at)}.${String(row.seq)}` }
  }
  return { hits }
}

/** Delete one card. The conversation it came from stays in the log. */
export function deleteMemoryCard(storage: DurableObjectStorage, id: number): boolean {
  return storage.transactionSync(() => {
    storage.sql.exec('DELETE FROM memory_cards_fts WHERE rowid = ?', id)
    return storage.sql.exec('DELETE FROM memory_cards WHERE id = ? RETURNING id', id).toArray().length > 0
  })
}

/** No subagent writes to memory; only an analysis subagent reads it. */
function requireOwner(agent: Agent | undefined): Agent {
  if (agent === undefined || isSubagent(agent)) throw new Error('Memory is not available to a subagent.')
  return agent
}

type LogRow = { session_id: string; seq: number; role: 'user' | 'assistant'; body: string; at: number } & Record<string, SqlStorageValue>
type CardRow = { id: number; body: string; aliases: string; pinned: number; expires_at: number | null; source_session: string; conversation: string; source_seq: number; recorded_at: number } & Record<string, SqlStorageValue>

export function apply(ctx: Context, { storage, roles }: EdgeMemoryConfig): void {
  const requireReader = (agent: Agent | undefined): void => {
    if (agent === undefined || roles.isResearch(agent)) throw new Error('Memory is not available to this subagent.')
  }
  const sql = storage.sql
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_log (session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
    body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(session_id, seq)) WITHOUT ROWID`)
  sql.exec(`CREATE TABLE IF NOT EXISTS memory_cards (id INTEGER PRIMARY KEY, body TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0, source_session TEXT NOT NULL, source_seq INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL, expires_at INTEGER)`)
  // Memory is shared by every conversation; the column only records where a row came from.
  addConversationColumn(storage, 'memory_log', 'session_id')
  addConversationColumn(storage, 'memory_cards', 'source_session')
  sql.exec('CREATE INDEX IF NOT EXISTS memory_log_recent ON memory_log(conversation, at, seq)')
  const conversations = new EdgeConversations(storage)
  // unicode61 cannot match Japanese substrings; trigram can from three characters up.
  sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memory_cards_fts USING fts5(body, aliases, tokenize='trigram')")

  // Layer 1: the untouched originals.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') return
    // A subagent's words come from pages and from the main agent, not from the user; its own log keeps them.
    if (session.header.origin === 'subagent') return
    const message = event.type === 'user/message' ? event.data : event.data.message
    if (event.type === 'user/message' && event.data.source.kind !== 'user') return
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    if (text === '') return
    sql.exec('INSERT OR IGNORE INTO memory_log(conversation, session_id, seq, role, body, at) VALUES (?,?,?,?,?,?)', conversations.linkOf(session.id).conversation, session.id, event.seq, event.type === 'user/message' ? 'user' : 'assistant', text, event.time)
  })

  // Layer 3: a snapshot is appended to a session only when this text changes.
  ctx.systemPrompt.context({
    name: 'memory:summary',
    order: 90,
    interpolate: false,
    text: ({ agent }) => agent === undefined || roles.isResearch(agent) ? '' : summary(),
  })
  const summary = (): string => {
    let text = ''
    for (const row of sql.exec<{ body: string }>('SELECT body FROM memory_cards WHERE pinned = 1 AND (expires_at IS NULL OR expires_at > ?) ORDER BY id', Date.now())) {
      if (text.length + row.body.length > SUMMARY_MAX_CHARS) break
      text += `- ${row.body}\n`
    }
    return text === '' ? '' : `What you remember about the user:\n${text}`
  }

  // Layer 2: cards.
  ctx.tools.register(defineTool({
    name: 'memory_save',
    description: 'Save one lasting fact about the user or their projects as a memory card.',
    parameters: {
      body: { type: 'string', required: true, description: 'The fact, in one sentence.' },
      aliases: { type: 'string', description: 'Other names for the things mentioned, space separated.' },
      pinned: { type: 'boolean', description: 'Always show this card at the start of a conversation.' },
      expiresInDays: { type: 'number', description: 'Days until the fact stops being valid.' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: { id: { type: 'number', required: true } } },
      render: (_args, value) => [{ type: 'text', text: `saved card ${String(value.id)}` }] },
    async execute(args, exec) {
      const { session } = requireOwner(exec.agent)
      const now = Date.now()
      return storage.transactionSync(() => {
        const { id } = sql.exec<{ id: number }>(`INSERT INTO memory_cards(body, aliases, pinned, conversation, source_session, source_seq, recorded_at, expires_at)
          VALUES (?,?,?,?,?,?,?,?) RETURNING id`, args.body, args.aliases ?? '', args.pinned === true ? 1 : 0, conversations.linkOf(session.id).conversation, session.id, session.seq, now,
          args.expiresInDays === undefined ? null : now + args.expiresInDays * 86_400_000).one()
        sql.exec('INSERT INTO memory_cards_fts(rowid, body, aliases) VALUES (?,?,?)', id, args.body, args.aliases ?? '')
        return { id }
      })
    },
  }))
  ctx.tools.register(defineTool({
    name: 'memory_search',
    description: 'Search memory cards and past conversations.',
    parameters: { query: { type: 'string', required: true, description: 'Words to look for.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { hits: { type: 'array', required: true, items: { type: 'string' } } } },
      render: (_args, value) => [{ type: 'text', text: value.hits.length === 0 ? 'no memory found' : value.hits.join('\n') }] },
    async execute(args, exec) {
      requireReader(exec.agent)
      const query = args.query.trim()
      if (query === '') return { hits: [] }
      const live = '(c.expires_at IS NULL OR c.expires_at > ?)'
      // Trigram needs three characters; LIKE is capped at 50 bytes in DO, so shorter words use instr.
      const cards = Array.from(query).length >= 3
        ? sql.exec<CardRow>(`SELECT c.* FROM memory_cards_fts f JOIN memory_cards c ON c.id = f.rowid WHERE memory_cards_fts MATCH ? AND ${live} ORDER BY f.rank LIMIT 10`,
          `"${query.replaceAll('"', '""')}"`, Date.now()).toArray()
        : sql.exec<CardRow>(`SELECT c.* FROM memory_cards c WHERE instr(c.body || ' ' || c.aliases, ?) > 0 AND ${live} LIMIT 10`, query, Date.now()).toArray()
      const raw = sql.exec<{ conversation: string; session_id: string; seq: number; body: string }>('SELECT conversation, session_id, seq, body FROM memory_log WHERE instr(body, ?) > 0 ORDER BY at DESC LIMIT 5', query).toArray()
      return { hits: [
        ...cards.map(card => `[card ${String(card.id)}] ${card.body} (source: ${card.source_session}#${String(card.source_seq)}, conversation ${card.conversation})`),
        ...raw.map(row => `[original ${row.session_id}#${String(row.seq)}] (conversation ${row.conversation}) ${row.body.slice(0, 300)}`),
      ] }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'conversation_read',
    description: 'Read original conversation records around a place that memory_search returned, such as [original <session>#<seq>].',
    parameters: { session: { type: 'string', required: true, description: 'Session id.' }, seq: { type: 'number', required: true, description: 'Record number.' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: { records: { type: 'array', required: true, items: { type: 'string' } } } },
      render: (_args, value) => [{ type: 'text', text: value.records.length === 0 ? 'no such record' : value.records.join('\n') }] },
    async execute(args, exec) {
      requireReader(exec.agent)
      return { records: sql.exec<{ seq: number; role: string; body: string }>(
        'SELECT seq, role, body FROM memory_log WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq LIMIT 20', args.session, args.seq - 20, args.seq + 20,
      ).toArray().map(row => `#${String(row.seq)} ${row.role}: ${row.body.slice(0, 2_000)}`) }
    },
  }))
}
