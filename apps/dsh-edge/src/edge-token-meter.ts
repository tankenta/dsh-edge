/** Upstream prices every 4 characters as one token, which counts Japanese at about a third of its real size. */
import type { Message } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, Session, SessionSeq } from '@deepseek-ai/dsh-session'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'

const UPSTREAM_PER_CHARACTER = 0.25
/** Measured on Japanese prose with DeepSeek's tokenizer data: about 0.72. */
const WIDE_PER_CHARACTER = 0.72

/** Tokens that upstream's estimate misses in this message. */
export function missedTokens(message: Message | null): number {
  let wide = 0
  for (const block of message?.content ?? []) {
    const text = block.type === 'text' || block.type === 'reasoning' ? block.text : block.type === 'tool-call' ? block.arguments : ''
    for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) > 0x7f) wide += 1
  }
  return Math.ceil(wide * (WIDE_PER_CHARACTER - UPSTREAM_PER_CHARACTER))
}

type Anchors = WeakMap<Session, { anchorNodes: readonly { seq: SessionSeq }[] }>

export class EdgeTokenMeter extends TokenMeter {
  private readonly missed = new WeakMap<Session, Map<number, number>>()

  private missedAt(session: Session, seq: SessionSeq): number {
    let known = this.missed.get(session)
    if (known === undefined) this.missed.set(session, known = new Map<number, number>())
    let tokens = known.get(seq)
    if (tokens === undefined) known.set(seq, tokens = missedTokens(session.deriveEventMessage(session.eventAt(seq) as never)))
    return tokens
  }

  /**
   * `heuristicTokens` stays upstream's: its persisted projections subtract exactly that price. Only the price that
   * picks what to keep, and the total compared with the threshold, are corrected.
   */
  override measure(session: Session, requestHeader?: EpochHeader): ReturnType<TokenMeter['measure']> {
    const measured = super.measure(session, requestHeader)
    const nodes = measured.nodes.map(node => ({ ...node, tokens: node.tokens + this.missedAt(session, node.seq) }))
    let missing = nodes.reduce((total, node) => total + this.missedAt(session, node.seq), 0)
    if (measured.baseline.kind === 'usage') {
      // The provider already counted everything up to its last answer; correct only what changed since.
      const anchors = (this as unknown as { states: Anchors }).states.get(session)?.anchorNodes ?? []
      for (const node of anchors) missing -= this.missedAt(session, node.seq)
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        if (session.eventAt(seq as SessionSeq)?.type !== 'assistant/message') continue
        missing -= this.missedAt(session, seq as SessionSeq)
        break
      }
    }
    const totalTokens = Math.max(0, measured.totalTokens + missing)
    return { ...measured, nodes, totalTokens, surfaceDeltaTokens: totalTokens - measured.baseline.tokens, surfaceTokens: nodes.reduce((total, node) => total + node.tokens, 0) }
  }
}

/** Trims long tool results as upstream does, except those the model has not read yet. */
export class EdgeToolResultPruner extends ToolResultPruner {
  override pruneSession(session: Session): ReturnType<ToolResultPruner['pruneSession']> {
    const nodes = session.surface.nodes
    const answered = nodes.findLastIndex(seq => session.eventAt(seq)?.type === 'assistant/message')
    const read = {
      surface: { nodes: nodes.slice(0, answered + 1) },
      eventAt: session.eventAt.bind(session), deriveEventMessage: session.deriveEventMessage.bind(session), append: session.append.bind(session),
    }
    return super.pruneSession(read as unknown as Session)
  }

  /** For a request the provider refused as too long: unread results have to shrink too. */
  pruneEverything(session: Session): ReturnType<ToolResultPruner['pruneSession']> { return super.pruneSession(session) }
}
