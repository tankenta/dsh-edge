import { describe, expect, it, vi } from 'vitest'
import { EdgeConversations } from '../src/edge-conversation.ts'
import * as EdgeJobsPlugin from '../src/edge-jobs.ts'
import { MainSessionQueue } from '../src/main-session-queue.ts'
import { initializeSchedules } from '../src/schedule-store.ts'
import { agent, pluginHost } from './fixtures/plugin-host.ts'

function open(approvalTools: EdgeJobsPlugin.ApprovalTool[] = []) {
  const host = pluginHost()
  const queue = new MainSessionQueue(host.storage as never)
  initializeSchedules(host.storage as never)
  const conversations = new EdgeConversations(host.storage as never)
  const jobs = new EdgeJobsPlugin.EdgeJobs(host.storage as never, conversations)
  const started = vi.fn(async (spec: { childId?: string }) => ({ childId: spec.childId }))
  host.services.subagents.startActivation = started
  const wake = vi.fn()
  EdgeJobsPlugin.apply(host.ctx, { storage: host.storage as never, jobs, wake, approvalTools })
  const inputs = (session: string) => queue.pending(session).map(input => (input.message.content[0] as { text: string }).text)
  return { host, queue, conversations, jobs, started, inputs }
}

const end = (id: string, text: string) => ({ id, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })

describe('subagent jobs', () => {
  it('delivers a result to the session the conversation uses now when the parent is closed', () => {
    const { host, conversations, jobs, inputs } = open()
    host.services.agents.set('child', agent('child', 'a'))
    host.emit('subagent/start', { id: 'child' })
    expect(jobs.unfinished()).toMatchObject([{ child: 'child', conversation: 'a', state: 'running' }])
    conversations.advance('a', 'b', [0], 4)
    host.emit('subagent/end', end('child', 'the answer'))
    expect(inputs('b')).toEqual([expect.stringContaining('the answer')])
    expect(jobs.unfinished()).toEqual([])
  })

  it('leaves the notice to an open parent and counts it only once its turn has ended', () => {
    const { host, jobs, inputs } = open()
    for (const [id, parent] of [['a'], ['child', 'a']] as const) host.services.agents.set(id, agent(id, parent))
    host.emit('subagent/start', { id: 'child' })
    host.emit('subagent/end', end('child', 'the answer'))
    expect(inputs('a')).toEqual([])
    const settled = { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: 'child' } } }
    EdgeJobsPlugin.acknowledgeJobs(host.storage as never, 'a', [settled] as never)
    expect(jobs.unfinished()).toMatchObject([{ state: 'seen', result: 'the answer' }])
    EdgeJobsPlugin.acknowledgeJobs(host.storage as never, 'a', [{ type: 'turn/end' }] as never)
    expect(jobs.unfinished()).toEqual([])
  })

  it('lets the deployment refuse new background work, and nothing else', () => {
    const { host, jobs } = open()
    expect(host.guard({ name: 'subagent' })).toBeUndefined()
    const limit: { reason?: string } = {}
    EdgeJobsPlugin.apply(host.ctx, { storage: host.storage as never, jobs, wake: () => {}, refusal: () => limit.reason })
    expect(host.guard({ name: 'workflow' })).toBeUndefined()
    limit.reason = 'over the limit'
    expect(['subagent', 'subagent_analyze', 'workflow', 'ralph', 'web_search', 'send_message'].filter(name => host.guard({ name }) === limit.reason)).toEqual(['subagent', 'subagent_analyze', 'workflow', 'ralph'])
  })

  it('does not record a child whose caller waits for its result', async () => {
    const { host, jobs, started } = open()
    await (host.services.subagents.startActivation as (spec: object) => Promise<unknown>)({ delivery: 'caller' })
    const id = started.mock.calls[0]![0].childId!
    host.services.agents.set(id, agent(id, 'a'))
    host.emit('subagent/start', { id })
    host.emit('subagent/end', end(id, 'x'))
    expect(jobs.unfinished()).toEqual([])
  })
})

describe('the job list', () => {
  const aTime: unknown = expect.any(Number)
  const descriptor = { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'Compare washers' } }
  const run = (host: ReturnType<typeof open>['host'], parent = 'a') => {
    host.services.agents.set('child', agent('child', parent, [descriptor]))
    host.emit('subagent/start', { id: 'child' })
  }
  const call = (args: string) => ({ type: 'tool/call', data: { name: 'web_search', arguments: args } })

  it('names each running job with its latest tool call', () => {
    const { host, jobs } = open()
    run(host)
    expect(jobs.running()).toEqual([{ id: 'child', conversation: 'a', parent: 'a', title: 'Compare washers', startedAt: aTime }])
    host.emit('session/event', { id: 'child' }, call('{"query":"quiet washers"}'))
    host.emit('session/event', { id: 'a' }, call('{"query":"not a job"}'))
    expect(jobs.running()[0]!.activity).toEqual({ tool: 'web_search', detail: 'quiet washers', at: aTime })
    host.emit('session/event', { id: 'child' }, call('not JSON'))
    expect(jobs.running()[0]!.activity).toEqual({ tool: 'web_search', at: aTime })
    host.emit('subagent/end', end('child', 'x'))
    expect(jobs.running()).toEqual([])
  })

  it('keeps the start time of a job resumed after a restart', () => {
    const { host, jobs } = open()
    run(host)
    host.storage.sql.exec('UPDATE subagent_jobs SET started = 5')
    run(host)
    expect(jobs.running()).toMatchObject([{ startedAt: 5 }])
    host.emit('subagent/end', end('child', 'x'))
    run(host)
    expect(jobs.running()[0]!.startedAt).toBeGreaterThan(5)
  })

  it('adds the new columns to a table from an earlier release', () => {
    const { host, conversations } = open()
    host.storage.sql.exec('DROP TABLE subagent_jobs')
    host.storage.sql.exec(`CREATE TABLE subagent_jobs (child TEXT PRIMARY KEY, conversation TEXT NOT NULL, parent TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL)`)
    host.storage.sql.exec("INSERT INTO subagent_jobs(child, conversation, parent, state, updated) VALUES ('old', 'a', 'a', 'running', 1)")
    expect(new EdgeJobsPlugin.EdgeJobs(host.storage as never, conversations).running()).toEqual([{ id: 'old', conversation: 'a', parent: 'a', title: '', startedAt: 0 }])
  })

  it('interrupts a live job for the user and says so in its result', () => {
    const { host, jobs, inputs } = open()
    const interrupt = vi.fn()
    host.services.subagents.interrupt = interrupt
    run(host)
    expect(jobs.stop('child')).toBe(true)
    expect(interrupt).toHaveBeenCalledWith('child', { kind: 'user', parentSessionId: 'a' })
    // Until it ends, a restart must not resume it.
    expect(jobs.unfinished()).toMatchObject([{ state: 'running', attempts: EdgeJobsPlugin.JOB_MAX_ATTEMPTS }])
    host.emit('subagent/end', { ...end('child', 'half an answer'), stopReason: 'aborted' })
    expect(inputs('a')).toEqual([expect.stringMatching(/The user stopped it before it finished.*\nhalf an answer$/u)])
    expect(jobs.stop('child')).toBe(false)
  })

  it('ends a job that a restart has not resumed yet', () => {
    const { host, jobs, inputs } = open()
    run(host)
    host.services.agents.delete('child')
    expect(jobs.stop('child')).toBe(true)
    expect(inputs('a')).toEqual([expect.stringContaining('The user stopped it')])
    expect(jobs.unfinished()).toEqual([])
  })
})

describe('approval requests', () => {
  const publish = (perform: EdgeJobsPlugin.ApprovalTool['perform']) => open([{ name: 'publish', description: 'Publish a text.', parameters: { body: { type: 'string', required: true, description: 'Text.' } }, perform }])

  it('performs exactly the recorded call, once, after approval and for its own conversation only', async () => {
    const perform = vi.fn(async () => 'published')
    const { host, jobs, inputs } = publish(perform)
    await host.call('publish', { body: 'hello' }, agent('a'))
    expect(await host.call('run_approved', { id: 1 }, agent('a'))).toEqual({ text: 'Action #1 is waiting; nothing was done. ' })
    expect(jobs.decide(1, true)).toBe(true)
    expect(jobs.decide(1, false)).toBe(false)
    expect(inputs('a')).toEqual([expect.stringContaining('run_approved with id 1')])
    expect(await host.call('run_approved', { id: 1 }, agent('other'))).toMatchObject({ text: expect.stringContaining('has no action #1') as string })
    expect(await host.call('run_approved', { id: 1 }, agent('a'))).toEqual({ text: 'Action #1 done: published' })
    await host.call('run_approved', { id: 1 }, agent('a'))
    expect(perform.mock.calls).toEqual([[{ body: 'hello' }]])
  })

  it('never repeats an action whose outcome is unknown, nor performs a rejected one', async () => {
    const perform = vi.fn(async () => { throw new Error('connection lost') })
    const { host, jobs } = publish(perform)
    await host.call('publish', { body: 'one' }, agent('a'))
    await host.call('publish', { body: 'two' }, agent('a'))
    jobs.decide(1, true)
    jobs.decide(2, false)
    await expect(host.call('run_approved', { id: 1 }, agent('a'))).rejects.toThrow('connection lost')
    expect(await host.call('run_approved', { id: 1 }, agent('a'))).toMatchObject({ text: expect.stringContaining('unknown') as string })
    expect(await host.call('run_approved', { id: 2 }, agent('a'))).toMatchObject({ text: expect.stringContaining('rejected') as string })
    expect(perform).toHaveBeenCalledOnce()
  })

  it('refuses a proposal from a subagent and offers no approval tool when none is configured', async () => {
    await expect(publish(async () => '').host.call('publish', { body: 'x' }, agent('child', 'a'))).rejects.toThrow('belongs to the main agent')
    expect([...open().host.tools.keys()]).toEqual([])
  })
})
