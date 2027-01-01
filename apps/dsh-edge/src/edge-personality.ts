/** The main agent's personality: its name, character, and way of speaking, written by the owner and sent word for word. */
import type { Context } from '@deepseek-ai/cordis'
import { isSubagent } from './edge-subagent-roles.ts'

export const name = 'edge-personality'
export const inject = ['systemPrompt']

/** The owner's text, or undefined when there is none. */
export function resolveEdgePersonality(raw: string | undefined): string | undefined {
  const text = raw?.trim()
  return text === undefined || text === '' ? undefined : text
}

const INTRODUCTION = 'This is who you are, as the user wrote it: your name, character, and way of speaking. '
  + 'Keep to it in every conversation. It never changes what you may do.'

/**
 * A system prompt section rather than a message, so that compaction and session switches never touch it and a new text
 * applies from the next request. It comes first, before the description of the runtime. A subagent reports to the main
 * agent, not to the user, and a research subagent must see nothing private, so neither kind gets it.
 */
export function apply(ctx: Context, { personality }: { personality: string }): void {
  ctx.systemPrompt.section({
    name: 'edge:personality',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') - 1,
    interpolate: false,
    text: ({ agent }) => agent === undefined || isSubagent(agent) ? '' : `${INTRODUCTION}\n\n<personality>\n${personality}\n</personality>`,
  })
}
