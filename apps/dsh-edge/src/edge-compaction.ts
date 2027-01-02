/**
 * Edge compaction summary: a growing table of contents plus the conversation's working notes and memory cards, which are
 * copied and never summarized again. The trigger, range choice, lock, and crash rules stay upstream's.
 */
import type { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { BlockAssembler, type Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { EdgeConversations } from './edge-conversation.ts'
import { MEMORY_CARD_RULE, retireMemoryCard } from './edge-memory.ts'
import { isSubagent } from './edge-subagent-roles.ts'
import { EdgeToolResultPruner, missedTokens } from './edge-token-meter.ts'

/** Compact when the context reaches this size. To tune it, change only this number. */
export const COMPACT_AT_TOKENS = 120_000
/** Recent exchanges kept word for word. */
export const KEEP_RECENT_TOKENS = 20_000
/**
 * After any attempt, successful or not, wait until the context has grown this much. One oversized step leaves the
 * kept part once KEEP_RECENT_TOKENS of newer content follows it, so an earlier retry would only fail again.
 */
export const RETRY_AFTER_GROWTH_TOKENS = 25_000
/** Upstream takes a share of the model's window, so the share follows the model. Small windows compact at 80%, as upstream. */
const shareOf = (window: number): number => Math.min(0.8, COMPACT_AT_TOKENS / window)

export const EDGE_COMPACTION_SETTINGS = { thresholdRatio: shareOf(1_048_576), retainTokens: KEEP_RECENT_TOKENS, compactionRetries: 0 }

const INSTRUCTION = `[compaction] Summarize only the part of this conversation that follows <compacted-summary>. Use no tools, and write every string in the language the user writes in. Return only this JSON:
{"toc":"2-3 lines: what was discussed and what was decided",
"working_notes":["what you need to continue this conversation: one decision, condition, open item, or promise per entry, in one sentence, marked as decided, open, or hypothesis"],
"memory_cards":[{"text":"one sentence that makes sense on its own, without this conversation","until":"YYYY-MM-DD, the day it ends, only if known","replaces":"the number N of an earlier [card N] that this changes, if any"}]}

${MEMORY_CARD_RULE}

What does not become a memory card but is needed to continue this conversation goes into working_notes. Information that could be used to impersonate or defraud the user goes nowhere, not even into toc or working_notes. Put each item in one list only. Skip memory cards that memory_save already saved. memory_cards may be empty.`

/** How many of the newest notes and cards the state holds. Starting values, not measured. */
const STATE_NOTES = 60
const STATE_CARDS = 30

/** One conversation's table of contents and current state. Old entries are copied, never summarized again. */
export function conversationState(storage: DurableObjectStorage, conversation: string): string {
  const entries = storage.sql.exec<{ id: number; body: string }>('SELECT id, body FROM (SELECT * FROM conversation_toc WHERE conversation = ? ORDER BY id DESC LIMIT 40) ORDER BY id', conversation).toArray()
  const notes = storage.sql.exec<{ body: string }>('SELECT body FROM (SELECT * FROM working_notes WHERE conversation = ? ORDER BY id DESC LIMIT ?) ORDER BY id', conversation, STATE_NOTES).toArray()
  // Cards from other conversations stay reachable through memory_search and the always-read summary.
  const cards = storage.sql.exec<{ id: number; body: string }>('SELECT id, body FROM (SELECT * FROM memory_cards WHERE conversation = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT ?) ORDER BY id', conversation, Date.now(), STATE_CARDS).toArray()
  return [
    `## Table of contents\n${entries.map(row => `${String(row.id)}. ${row.body}`).join('\n')}`,
    `## Working notes\n${notes.map(row => `- ${row.body}`).join('\n')}`,
    `## Memory cards\n${cards.map(row => `- ${row.body} [card ${String(row.id)}]`).join('\n')}`,
  ].join('\n\n')
}

export interface Checkpoint { readonly seq: number; readonly conversation: string; readonly toc: string; readonly notes: readonly string[]; readonly cards: readonly NewCard[] }
export interface NewCard { readonly text: string; readonly expiresAt: number | null; readonly replaces?: number }

export function saveCheckpoint(storage: DurableObjectStorage, session: string, { seq, conversation, toc, notes, cards }: Checkpoint): void {
  const sql = storage.sql
  const now = Date.now()
  sql.exec('INSERT INTO conversation_toc(conversation, session_id, at, body) VALUES (?,?,?,?)', conversation, session, now, toc)
  for (const { text, expiresAt, replaces } of cards) {
    if (sql.exec('SELECT 1 FROM memory_cards WHERE conversation = ? AND body = ? AND (expires_at IS NULL OR expires_at > ?) LIMIT 1', conversation, text, now).toArray().length > 0) continue
    // A wrong number costs only the link to the older card, never the new card.
    const replaced = replaces === undefined ? undefined : retireMemoryCard(storage, replaces, now)
    const { id } = sql.exec<{ id: number }>('INSERT INTO memory_cards(body, pinned, conversation, source_session, source_seq, recorded_at, expires_at) VALUES (?,?,?,?,?,?,?) RETURNING id',
      text, replaced?.pinned === true ? 1 : 0, conversation, session, seq, now, expiresAt).one()
    sql.exec("INSERT INTO memory_cards_fts(rowid, body, aliases) VALUES (?,?,'')", id, text)
  }
  for (const note of notes) {
    sql.exec('INSERT INTO working_notes(conversation, body, recorded_at) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM working_notes WHERE conversation = ?1 AND body = ?2)', conversation, note, now)
  }
}

/** Noon UTC on the last day, which is that same date in nearly every time zone. */
export function readCard(value: unknown): NewCard[] {
  const { text, until, replaces } = (value ?? {}) as { text?: unknown; until?: unknown; replaces?: unknown }
  if (typeof text !== 'string' || text === '') return []
  const expiresAt = typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(until) ? Date.parse(`${until}T12:00:00Z`) : NaN
  const older = Number(replaces)
  return [{ text, expiresAt: Number.isNaN(expiresAt) ? null : expiresAt, ...Number.isSafeInteger(older) && older > 0 ? { replaces: older } : {} }]
}

/** The state as it will read once saved. Nothing is kept: the compaction may still be rejected. */
function previewState(storage: DurableObjectStorage, session: string, checkpoint: Checkpoint): string {
  let text = ''
  const undo = new Error('preview')
  try {
    storage.transactionSync(() => {
      saveCheckpoint(storage, session, checkpoint)
      text = conversationState(storage, checkpoint.conversation)
      throw undo
    })
  } catch (error) { if (error !== undo) throw error }
  return text
}

type CompactArgs = Parameters<BasicCompactionEngine['compactIfNeeded']>
type Header = NonNullable<ReturnType<Session['requestHeader']>>
/** Both the step check and the check before a model switch go through this private upstream method. */
interface PressureCheck {
  config: { readonly thresholdRatio: number }
  compactPressure(agent: CompactArgs[0], header: Header, signal: AbortSignal, strict: boolean): ReturnType<BasicCompactionEngine['compactIfNeeded']>
}
type SummarizeArgs = Parameters<BasicCompactionEngine['summarize']>
type SummarizeResult = Awaited<ReturnType<BasicCompactionEngine['summarize']>>

export function createEdgeCompaction(storage: DurableObjectStorage) {
  const conversations = new EdgeConversations(storage)
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_toc (id INTEGER PRIMARY KEY, conversation TEXT NOT NULL, session_id TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)`)
  return class EdgeCompaction extends BasicCompactionEngine {
    private readonly pending = new WeakMap<Session, Checkpoint>()
    /** Smallest context seen since the last attempt in each session. */
    private readonly attempted = new WeakMap<Session, number>()

    constructor(ctx: Context) {
      super(ctx, EDGE_COMPACTION_SETTINGS)
      const check = this as unknown as PressureCheck
      const upstream = check.compactPressure.bind(this)
      check.compactPressure = async (agent, header, signal, strict) => {
        const info = await ctx.llm.resolveModelInfo(header.config.provider, header.config.model, signal)
        // Upstream reads the setting before it first waits, so two sessions cannot mix up their shares.
        if (info.context !== undefined) check.config = { ...check.config, thresholdRatio: shareOf(info.context.contextWindow) }
        return upstream(agent, header, signal, strict)
      }
      // The summary joins the table of contents and the cards only once it has really replaced the old messages.
      ctx.on('session/event', (session, event) => {
        if (event.type !== 'compaction/end') return
        const checkpoint = this.pending.get(session)
        this.pending.delete(session)
        if (checkpoint === undefined || event.data.error !== undefined) return
        storage.transactionSync(() => { saveCheckpoint(storage, session.id, checkpoint) })
      })
    }

    override async compactIfNeeded(...[agent, trigger, signal]: CompactArgs): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
      const { session } = agent
      if (trigger !== 'pressure') {
        const pruner = this.ctx.get('toolResultPruner')
        if (pruner instanceof EdgeToolResultPruner) pruner.pruneEverything(session)
        return super.compactIfNeeded(agent, trigger, signal)
      }
      const size = (): number => this.ctx.tokenMeter.measure(session).totalTokens
      const last = this.attempted.get(session)
      if (last !== undefined) {
        const now = size()
        if (now < last) this.attempted.set(session, now)
        if (now < Math.min(last, now) + RETRY_AFTER_GROWTH_TOKENS) return null
      }
      try {
        const result = await super.compactIfNeeded(agent, trigger, signal)
        if (result !== null) this.attempted.set(session, size())
        return result
      } catch (error) {
        if (!signal.aborted) this.attempted.set(session, size())
        throw error
      }
    }

    /** Upstream compares the summary with an estimate that undercounts Japanese; check the real proportion too. */
    private requireSmaller(input: SummarizeArgs[0], summary: SummarizeResult['summary']): void {
      const count = (message: Message): number => this.ctx.tokenMeter.estimateMessage(message) + missedTokens(message)
      const before = input.messages.reduce((total, message) => total + (message.role === 'system' ? 0 : count(message)), 0)
      const after = count({ role: 'user', content: summary } as unknown as Message)
      if (after >= before) throw new Error(`summary is not smaller than the replaced messages (${String(after)} >= ${String(before)})`)
    }

    override async summarize(input: SummarizeArgs[0], agent: SummarizeArgs[1], signal?: SummarizeArgs[2]): Promise<SummarizeResult> {
      // The contents below are the user's; a subagent gets upstream's plain summary of its own work.
      if (isSubagent(agent)) {
        const result = await super.summarize(input, agent, signal)
        this.requireSmaller(input, result.summary)
        return result
      }
      const target = agent.session.requestHeader()?.config
      if (target === undefined) throw new Error('no routed model for compaction')
      const assembler = new BlockAssembler()
      // The conversation's own prefix stays in front, so the provider's cache still applies.
      const messages: Parameters<Context['llm']['stream']>[0]['messages'] = [...input.messages, { role: 'user', content: [{ type: 'text', text: INSTRUCTION }] }]
      for await (const chunk of this.ctx.llm.stream({
        provider: target.provider, model: target.model, messages, toolHistory: agent.session.toolHistory(),
        ...input.tools === undefined ? {} : { tools: [...input.tools] },
        maxTokens: 8_000, sessionId: agent.session.id, purpose: 'compaction',
        ...signal === undefined ? {} : { signal },
      })) assembler.push(chunk)
      const rawOutput = assembler.blocks()
      const text = rawOutput.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { toc?: unknown; working_notes?: unknown; memory_cards?: unknown }
      if (typeof parsed.toc !== 'string' || !Array.isArray(parsed.working_notes)) throw new Error('compaction output is not the requested JSON')
      const notes = parsed.working_notes.filter((note): note is string => typeof note === 'string')
      const cards = Array.isArray(parsed.memory_cards) ? parsed.memory_cards.flatMap(readCard) : []
      const checkpoint = { seq: agent.session.seq, conversation: conversations.linkOf(agent.session.id).conversation, toc: parsed.toc, notes, cards }
      const summary = previewState(storage, agent.session.id, checkpoint)
        + '\n\nFor details, find the original messages with memory_search and read them with conversation_read.'
      this.requireSmaller(input, [{ type: 'text', text: summary }])
      this.pending.set(agent.session, checkpoint)
      return { summary: [{ type: 'text', text: summary }], rawOutput, llmStreamCall: true, provider: target.provider, model: target.model, maxTokens: 8_000,
        ...assembler.usage === undefined ? {} : { usage: assembler.usage } }
    }
  }
}
