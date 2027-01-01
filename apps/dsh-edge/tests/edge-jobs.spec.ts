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
