/**
 * Job tables: one row per background subagent and one per action awaiting the user's approval. They keep a result or a
 * decision deliverable when the conversation switches sessions or the host restarts.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MessageId, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentActivation, SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { EdgeConversations } from './edge-conversation.ts'
import { isSubagent } from './edge-subagent-roles.ts'
import { insertMainInput } from './main-session-queue.ts'

/** Restarts after which an unfinished subagent is given up and reported. */
export const JOB_MAX_ATTEMPTS = 3
const RESULT_MAX_CHARS = 20_000

type JobRow = { child: string; conversation: string; parent: string; state: string; attempts: number; run: number; result: string } & Record<string, SqlStorageValue>
type ApprovalRow = { id: number; conversation: string; tool: string; args: string; state: string; result: string } & Record<string, SqlStorageValue>

export function initializeJobs(storage: DurableObjectStorage): void {
  // running -> done -> (seen ->) delivered; "seen" is a notice DSH delivered itself but whose turn has not ended.
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS subagent_jobs (child TEXT PRIMARY KEY, conversation TEXT NOT NULL, parent TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL)`)
  storage.sql.exec('CREATE INDEX IF NOT EXISTS subagent_jobs_state ON subagent_jobs(state)')
  // waiting -> approved -> executing -> done; or waiting -> rejected.
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS approval_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL,
    tool TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL)`)
}

/** Called inside canonical append's transaction, so a notice counts only once it is stored. */
export function acknowledgeJobs(storage: DurableObjectStorage, sessionId: string, events: readonly SessionEvent[]): void {
  for (const event of events) {
    if (event.type === 'user/message' && event.data.source.kind === 'subagent-settled') {
      const { senderSessionId } = event.data.source as unknown as { senderSessionId: string }
      storage.sql.exec("UPDATE subagent_jobs SET state = 'seen' WHERE child = ? AND parent = ? AND state IN ('running', 'done')", senderSessionId, sessionId)
    } else if (event.type === 'turn/end') {
      storage.sql.exec("UPDATE subagent_jobs SET state = 'delivered', result = '' WHERE parent = ? AND state = 'seen'", sessionId)
    }
  }
}

export class EdgeJobs {
  constructor(private readonly storage: DurableObjectStorage, private readonly conversations: EdgeConversations) { initializeJobs(storage) }

  private rows(where: string, ...values: SqlStorageValue[]): JobRow[] {
    return this.storage.sql.exec<JobRow>(`SELECT * FROM subagent_jobs WHERE ${where}`, ...values).toArray()
  }

  started(child: string, parent: string): void {
    this.storage.sql.exec(`INSERT INTO subagent_jobs(child, conversation, parent, state, updated) VALUES (?,?,?,'running',?)
      ON CONFLICT(child) DO UPDATE SET attempts = CASE WHEN state = 'running' THEN attempts ELSE 0 END, state = 'running', run = run + 1, result = '', updated = excluded.updated`,
    child, this.conversations.linkOf(parent).conversation, parent, Date.now())
  }

  /** `parentLive`: DSH already handed the notice to the open parent; the table only watches that it lands. */
  finished(child: string, result: string, parentLive: boolean): void {
    this.storage.sql.exec("UPDATE subagent_jobs SET state = CASE WHEN state = 'seen' THEN 'seen' ELSE 'done' END, result = ?, updated = ? WHERE child = ? AND state IN ('running', 'seen')",
      result.slice(0, RESULT_MAX_CHARS), Date.now(), child)
    if (!parentLive) this.deliver(child)
  }

  /** Hand a result to whichever session the conversation uses now. */
  deliver(child: string): void {
    this.storage.transactionSync(() => {
      const row = this.rows("child = ? AND state IN ('done', 'seen')", child)[0]
      if (row === undefined) return
      const id = `job:${child}:${String(row.run)}`
      insertMainInput(this.storage, this.conversations.current(row.conversation), id, id, notice(id, `The background subagent ${child} finished. Its result:\n${row.result}`))
      this.storage.sql.exec("UPDATE subagent_jobs SET state = 'delivered', result = '' WHERE child = ?", child)
    })
  }

  unfinished(): JobRow[] { return this.rows("state IN ('running', 'done', 'seen')") }
  attempt(child: string): void { this.storage.sql.exec('UPDATE subagent_jobs SET attempts = attempts + 1, updated = ? WHERE child = ?', Date.now(), child) }

  approval(id: number): ApprovalRow | undefined { return this.storage.sql.exec<ApprovalRow>('SELECT * FROM approval_requests WHERE id = ?', id).toArray()[0] }
  approvals(): ApprovalRow[] { return this.storage.sql.exec<ApprovalRow>("SELECT * FROM approval_requests WHERE state <> 'done' ORDER BY id").toArray() }
  belongsTo(conversation: string, session: string): boolean { return this.conversations.linkOf(session).conversation === conversation }
  propose(session: string, tool: string, args: string): number {
    return this.storage.sql.exec<{ id: number }>("INSERT INTO approval_requests(conversation, tool, args, state, updated) VALUES (?,?,?,'waiting',?) RETURNING id",
      this.conversations.linkOf(session).conversation, tool, args, Date.now()).one().id
  }
  decide(id: number, approved: boolean): boolean {
    return this.storage.transactionSync(() => {
      const row = this.approval(id)
      if (row?.state !== 'waiting') return false
      this.storage.sql.exec('UPDATE approval_requests SET state = ?, updated = ? WHERE id = ?', approved ? 'approved' : 'rejected', Date.now(), id)
      const key = `approval:${String(id)}`
      insertMainInput(this.storage, this.conversations.current(row.conversation), key, key, notice(key, approved
        ? `The user approved action #${String(id)} (${row.tool} ${row.args}). Call run_approved with id ${String(id)} now.`
        : `The user rejected action #${String(id)}. Do not perform it.`))
      return true
    })
  }
  setApproval(id: number, from: string, to: string, result = ''): boolean {
    return this.storage.sql.exec('UPDATE approval_requests SET state = ?, result = ?, updated = ? WHERE id = ? AND state = ? RETURNING id', to, result, Date.now(), id, from).toArray().length > 0
  }
}

function notice(id: string, text: string) {
  return freezeMessage({ ...createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'background-job' } }), id: MessageId(id) })
}

export const name = 'edge-jobs'
export const inject = ['tools', 'agents', 'subagents']

/** A tool with an outside effect. The model only proposes a call; `perform` runs after the user approves it. */
export interface ApprovalTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, { readonly type: 'string'; readonly required?: true; readonly description: string }>
  /** Perform the recorded call and describe the outcome. A throw leaves the outcome unknown, so it is never retried. */
  perform(args: Record<string, unknown>): Promise<string>
}

export interface EdgeJobsConfig {
  storage: DurableObjectStorage
  jobs: EdgeJobs
  wake: () => void
  approvalTools?: readonly ApprovalTool[]
}

export function apply(ctx: Context, { storage, jobs, wake, approvalTools = [] }: EdgeJobsConfig): void {
  // A workflow or Ralph child returns its result to the call that waits for it, so it is not a job; no lifecycle event
  // tells the two kinds apart, and only the request does.
  const awaited = new Set<string>()
  const { subagents } = ctx
  const start = subagents.startActivation.bind(subagents) as (spec: SubagentActivationSpec) => Promise<SubagentActivation>
  const noteAwaited = (spec: SubagentActivationSpec): Promise<SubagentActivation> => {
    if (spec.delivery !== 'caller') return start(spec)
    const childId = spec.childId ?? SessionId(crypto.randomUUID())
    awaited.add(childId)
    return start({ ...spec, childId }).catch((error: unknown) => { awaited.delete(childId); throw error })
  }
  subagents.startActivation = noteAwaited as typeof subagents.startActivation

  const parentOf = new Map<SessionId, string>()
  ctx.on('subagent/start', (info) => {
    if (awaited.has(info.id)) return
    const parent = ctx.agents.get(info.id)?.session.header.parentSession
    if (parent === undefined) return
    parentOf.set(info.id, parent)
    jobs.started(info.id, parent)
    wake()
  })
  ctx.on('subagent/end', (info) => {
    if (awaited.delete(info.id)) return
    const parent = parentOf.get(info.id)
    if (parent === undefined) return
    parentOf.delete(info.id)
    const text = (info.lastAssistantMessage ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    jobs.finished(info.id, text === '' ? `(no closing message; stop reason: ${info.stopReason})` : text, ctx.agents.get(parent as SessionId) !== undefined)
    wake()
  })
  if (approvalTools.length > 0) registerApprovalTools(ctx, storage, jobs, approvalTools)
}

/** Proposing returns at once, so nothing waits for the user inside a turn. */
function registerApprovalTools(ctx: Context, storage: DurableObjectStorage, jobs: EdgeJobs, approvalTools: readonly ApprovalTool[]): void {
  const text = { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
    render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }] } as const
  for (const tool of approvalTools) {
    ctx.tools.register(defineTool({
      name: tool.name,
      description: `${tool.description} The user must approve it first; this call only records the request.`,
      parameters: tool.parameters,
      output: text,
      async execute(args, exec) {
        // The decision returns to the proposing conversation, and a subagent has none.
        if (exec.agent === undefined || isSubagent(exec.agent)) throw new Error(`${tool.name} belongs to the main agent; return a draft to it.`)
        const id = jobs.propose(exec.agent.session.id, tool.name, JSON.stringify(args))
        return { text: `Not done yet. Recorded as action #${String(id)}, waiting for the user's approval. Carry on; you will be told the decision.` }
      },
    }))
  }
  ctx.tools.register(defineTool({
    name: 'run_approved',
    description: 'Perform an action the user approved, exactly as it was recorded.',
    parameters: { id: { type: 'number', required: true, description: 'Action number.' } },
    output: text,
    async execute({ id }, exec) {
      const row = jobs.approval(id)
      if (exec.agent === undefined || row === undefined || !jobs.belongsTo(row.conversation, exec.agent.session.id)) {
        return { text: `This conversation has no action #${String(id)}; nothing was done.` }
      }
      const tool = approvalTools.find(candidate => candidate.name === row.tool)
      if (tool === undefined) return { text: `Action #${String(id)} needs ${row.tool}, which is no longer available; nothing was done.` }
      if (!jobs.setApproval(id, 'approved', 'executing')) {
        return { text: row.state === 'executing' ? `The outcome of action #${String(id)} is unknown because it was cut off. Do not repeat it; ask the user.`
          : `Action #${String(id)} is ${row.state}; nothing was done. ${row.result}` }
      }
      // Persist the intent before the outside effect.
      await storage.sync()
      const result = await tool.perform(JSON.parse(row.args) as Record<string, unknown>)
      jobs.setApproval(id, 'executing', 'done', result)
      return { text: `Action #${String(id)} done: ${result}` }
    },
  }))
}
