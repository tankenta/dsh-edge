/** The analysis subagent, which knows the user's situation, and the page limit for every agent that does. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { conversationState } from './edge-compaction.ts'
import { EdgeConversations } from './edge-conversation.ts'
import { isSubagent, type SubagentRoles } from './edge-subagent-roles.ts'

const RECENT_MAX_CHARS = 20_000
const MESSAGE_MAX_CHARS = 4_000

/** What the conversation knows: its summary once one exists, and the latest exchanges word for word. */
function handover(storage: DurableObjectStorage, conversation: string): string {
  const recent: string[] = []
  let length = 0
  for (const row of storage.sql.exec<{ role: string; body: string }>('SELECT role, body FROM memory_log WHERE conversation = ? ORDER BY at DESC, seq DESC LIMIT 200', conversation)) {
    const line = `${row.role}: ${row.body.length > MESSAGE_MAX_CHARS ? `${row.body.slice(0, MESSAGE_MAX_CHARS)} […]` : row.body}`
    if (length + line.length > RECENT_MAX_CHARS) break
    length += line.length
    recent.unshift(line)
  }
  const compacted = storage.sql.exec('SELECT 1 FROM conversation_toc WHERE conversation = ? LIMIT 1', conversation).toArray().length > 0
  return `${compacted ? `<conversation-summary>\n${conversationState(storage, conversation)}\n</conversation-summary>\n\n` : ''}`
    + `<recent-exchanges>\n${recent.join('\n\n')}\n</recent-exchanges>`
}

const RULES = 'You think a task through for the main agent, with the background below. Older details are in memory_search and conversation_read. '
  + 'You can read every file under /workspace, but write only in your own folder, which is your working directory. '
  + 'You can open only pages whose URL the user wrote or a web search returned. You cannot send, buy, publish, or save to memory: '
  + 'put a draft of any such action in your result, and the main agent asks the user. End with your conclusion, its reasons, and what stays uncertain.'

/** The same page whatever its scheme, `www.` or fragment; none of these can carry data out. */
function pageKey(raw: string): string | undefined {
  if (!URL.canParse(raw)) return undefined
  const url = new URL(raw)
  if (url.username !== '' || url.password !== '') return undefined
  return `${url.host.replace(/^www\./u, '')}${url.pathname}${url.search}`
}

export const name = 'edge-analysis-subagent'
export const inject = ['tools', 'agents', 'subagents']

export function apply(ctx: Context, { storage, roles }: { storage: DurableObjectStorage; roles: SubagentRoles }): void {
  const sql = storage.sql
  const conversations = new EdgeConversations(storage)
  sql.exec('CREATE TABLE IF NOT EXISTS web_known_pages (owner TEXT NOT NULL, page TEXT NOT NULL, PRIMARY KEY(owner, page)) WITHOUT ROWID')
  const remember = (owner: string, url: string): void => {
    const page = pageKey(url)
    if (page !== undefined) sql.exec('INSERT OR IGNORE INTO web_known_pages VALUES (?,?)', owner, page)
  }
  const conversationOf = (session: string): string => conversations.linkOf(session).conversation

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user' || session.header.origin === 'subagent') return
    for (const block of event.data.content) {
      if (block.type !== 'text') continue
      for (const [url] of block.text.matchAll(/https?:\/\/[^\s<>"'`「」『』（）、。]+/gu)) {
        remember(conversationOf(session.id), url)
        remember(conversationOf(session.id), url.replace(/[).,;:!?\]}]+$/u, ''))
      }
    }
  })
  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== 'web_search' || exec.agent === undefined || result.isError === true) return
    const { sources } = (result as { value?: { sources?: { url: string }[] } }).value ?? {}
    for (const source of sources ?? []) remember(conversationOf(exec.agent.session.id), source.url)
  })
  // An address can carry private words out, so an agent that knows them opens only addresses it did not compose.
  ctx.tools.guard((exec) => {
    if (exec.name !== 'web_fetch' || (exec.agent !== undefined && roles.isResearch(exec.agent))) return undefined
    const page = pageKey((exec.arguments as { url?: string }).url ?? '')
    const session = exec.agent?.session
    if (page !== undefined && session !== undefined) {
      const owners = [session.id, ...session.header.parentSession === undefined ? [] : [session.header.parentSession]].map(conversationOf)
      if (owners.some(owner => sql.exec('SELECT 1 FROM web_known_pages WHERE owner = ? AND page = ?', owner, page).toArray().length > 0)) return undefined
    }
    return 'Only pages whose URL the user wrote or a web search returned can be opened here. Search for the page, or ask the user for its URL.'
  })

  ctx.tools.register(defineTool({
    name: 'subagent_analyze',
    description: 'Hand a hard question to a subagent that thinks it through with your background: it receives this conversation\'s summary and latest exchanges and can search memory and read the files in /workspace. '
      + 'Use it for long deliberation that depends on the user\'s situation, so you stay free to answer. For reading web pages in bulk use `subagent`, which knows nothing private. '
      + 'Returns at once; you are told the result when it finishes. It cannot send, buy, or publish: it returns a draft and you ask the user.',
    parameters: {
      description: { type: 'string', required: true, description: 'A short (3-5 word) description of the task, for display.' },
      prompt: { type: 'string', required: true, description: 'What to think through, and the form of answer you need.' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: { subagentId: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }] },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined || isSubagent(parent)) throw new Error('Only the main agent can start an analysis subagent.')
      const childId = SessionId(crypto.randomUUID())
      // Recorded before the child exists, so a restart finds it in the same role.
      roles.addAnalysis(childId)
      const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
      await ctx.subagents.startActivation({
        provider: 'spawn', childId, label: args.description, signal: exec.signal, delivery: 'parent',
        request: {
          parent, ...maxDepth === undefined ? {} : { maxDepth },
          prompt: [{ type: 'text', text: `${RULES}\n\n${handover(storage, conversationOf(parent.session.id))}\n\n<task>\n${args.prompt}\n</task>` }],
        },
      })
      return { subagentId: childId }
    },
  }))
}
