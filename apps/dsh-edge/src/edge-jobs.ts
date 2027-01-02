/**
 * Job tables: one row per background subagent and one per action awaiting the user's approval. They keep a result or a
 * decision deliverable when the conversation switches sessions or the host restarts.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MessageId, createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { foldSubagentDescriptor, type SubagentActivation, type SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { EdgeConversations } from './edge-conversation.ts'
import { isSubagent } from './edge-subagent-roles.ts'
import { insertMainInput } from './main-session-queue.ts'

/** Restarts after which an unfinished subagent is given up and reported. */
export const JOB_MAX_ATTEMPTS = 3
const RESULT_MAX_CHARS = 20_000
const DETAIL_MAX_CHARS = 200
const STOPPED_BY_USER = '(The user stopped it before it finished.)'

type JobRow = { child: string; conversation: string; parent: string; state: string; attempts: number; run: number; result: string; title: string; started: number } & Record<string, SqlStorageValue>
/** What a running job is doing: its latest tool call, and the query, page, or file that call names. */
export interface JobActivity { readonly tool: string; readonly detail?: string; readonly at: number }
/** A running job as the owner's client lists it. */
/** `parent` is the Session that started the job; with `id` it addresses the job's own history. */
export interface JobSummary { readonly id: string; readonly conversation: string; readonly parent: string; readonly title: string; readonly startedAt: number; readonly activity?: JobActivity }
type ApprovalRow = { id: number; conversation: string; tool: string; args: string; state: string; result: string } & Record<string, SqlStorageValue>

export function initializeJobs(storage: DurableObjectStorage): void {
  // running -> done -> (seen ->) delivered; "seen" is a notice DSH delivered itself but whose turn has not ended.
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS subagent_jobs (child TEXT PRIMARY KEY, conversation TEXT NOT NULL, parent TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL)`)
  const columns = new Set(storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('subagent_jobs')").toArray().map(row => row.name))
  if (!columns.has('title')) storage.sql.exec("ALTER TABLE subagent_jobs ADD COLUMN title TEXT NOT NULL DEFAULT ''")
  if (!columns.has('started')) storage.sql.exec('ALTER TABLE subagent_jobs ADD COLUMN started INTEGER NOT NULL DEFAULT 0')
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
  /** The latest tool call of each running job. Kept in memory only: it is for display, and a resumed job soon makes another. */
  private readonly activities = new Map<string, JobActivity>()
  /** Stops a job this process runs; false when it does not run it. The plugin sets it. */
  interrupt: (child: string, parent: string) => boolean = () => false

  constructor(private readonly storage: DurableObjectStorage, private readonly conversations: EdgeConversations) { initializeJobs(storage) }

  private rows(where: string, ...values: SqlStorageValue[]): JobRow[] {
    return this.storage.sql.exec<JobRow>(`SELECT * FROM subagent_jobs WHERE ${where}`, ...values).toArray()
  }

  /** A job resumed after a restart keeps its start time; one given new work starts again. */
  started(child: string, parent: string, title = ''): void {
    const now = Date.now()
    this.storage.sql.exec(`INSERT INTO subagent_jobs(child, conversation, parent, state, updated, title, started) VALUES (?,?,?,'running',?,?,?)
      ON CONFLICT(child) DO UPDATE SET started = CASE WHEN state = 'running' THEN started ELSE excluded.started END, title = excluded.title, attempts = CASE WHEN state = 'running' THEN attempts ELSE 0 END, state = 'running', run = run + 1, result = '', updated = excluded.updated`,
    child, this.conversations.linkOf(parent).conversation, parent, now, title, now)
  }

  /** Note a tool call; `args` is the call's JSON as the model wrote it. */
  called(child: string, tool: string, args: string): void {
    const detail = callDetail(args)
    this.activities.set(child, { tool, at: Date.now(), ...detail === undefined ? {} : { detail } })
  }

  /** Every running job, oldest first. */
  running(): JobSummary[] {
    return this.rows("state = 'running' ORDER BY started, child").map(({ child, conversation, parent, title, started }) => {
      const activity = this.activities.get(child)
      return { id: child, conversation, parent, title, startedAt: started, ...activity === undefined ? {} : { activity } }
    })
  }

  /**
   * Stop a job for the user. Its conversation is told through the usual result, so the agent does not wait for it.
   * @returns false when no such job is running.
   */
  stop(child: string): boolean {
    const row = this.rows("child = ? AND state = 'running'", child)[0]
    if (row === undefined) return false
    // If the host stops before the job has ended, recovery reports it instead of resuming it.
    this.storage.sql.exec('UPDATE subagent_jobs SET attempts = ? WHERE child = ?', JOB_MAX_ATTEMPTS, child)
    if (!this.interrupt(child, row.parent)) this.finished(child, STOPPED_BY_USER, false)
    return true
  }

  /** `parentLive`: DSH already handed the notice to the open parent; the table only watches that it lands. */
  finished(child: string, result: string, parentLive: boolean): void {
    this.activities.delete(child)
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

/** The argument that tells a person what a call is about. */
function callDetail(args: string): string | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(args) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const values = parsed as Record<string, unknown>
  const value = ['query', 'url', 'path', 'file_path', 'pattern'].map(key => values[key]).find(entry => typeof entry === 'string' && entry !== '') as string | undefined
  return value?.slice(0, DETAIL_MAX_CHARS)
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
  /** Why no new background work may start now, as the model should read it; undefined when it may. */
  refusal?: () => string | undefined
}

/** Tools that start background work. Work already started, and its recovery after a restart, goes on. */
const STARTING_TOOLS = new Set(['subagent', 'subagent_analyze', 'workflow', 'ralph'])

export function apply(ctx: Context, { storage, jobs, wake, approvalTools = [], refusal }: EdgeJobsConfig): void {
  if (refusal !== undefined) ctx.tools.guard(exec => STARTING_TOOLS.has(exec.name) ? refusal() : undefined)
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
  const stopping = new Set<string>()
  jobs.interrupt = (child, parent) => {
    if (ctx.agents.get(child as SessionId) === undefined) return false
    stopping.add(child)
    subagents.interrupt(SessionId(child), { kind: 'user', parentSessionId: SessionId(parent) })
    return true
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call' && parentOf.has(session.id)) jobs.called(session.id, event.data.name, event.data.arguments)
  })
  ctx.on('subagent/start', (info) => {
    if (awaited.has(info.id)) return
    const session = ctx.agents.get(info.id)?.session
    const parent = session?.header.parentSession
    if (session === undefined || parent === undefined) return
    parentOf.set(info.id, parent)
    jobs.started(info.id, parent, foldSubagentDescriptor(session.snapshotEvents())?.label)
    wake()
  })
  ctx.on('subagent/end', (info) => {
    if (awaited.delete(info.id)) return
    const parent = parentOf.get(info.id)
    if (parent === undefined) return
    parentOf.delete(info.id)
    const text = (info.lastAssistantMessage ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
    const stopped = stopping.delete(info.id)
    jobs.finished(info.id, stopped ? `${STOPPED_BY_USER}\n${text}`.trimEnd() : text === '' ? `(no closing message; stop reason: ${info.stopReason})` : text, ctx.agents.get(parent as SessionId) !== undefined)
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
