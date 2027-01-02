import type { Context } from '@deepseek-ai/cordis'
import { TestDurableObjectStorage } from '../main-session-queue.spec.ts'

interface RegisteredTool { name: string; execute(args: never, exec: never): Promise<unknown> }
type Listener = (...args: never[]) => unknown

/** The parts of a Harness context a plugin's `apply` registers on, over SQLite storage. */
export function pluginHost() {
  const storage = Object.assign(new TestDurableObjectStorage(), { sync: async () => {} })
  const tools = new Map<string, RegisteredTool>()
  const guards: Listener[] = []
  const listeners = new Map<string, Listener[]>()
  const contexts: { text(input: unknown): string }[] = []
  const ctx = {
    on: (event: string, listener: Listener) => { listeners.set(event, [...listeners.get(event) ?? [], listener]) },
    tools: {
      register: (tool: RegisteredTool) => { tools.set(tool.name, tool) },
      guard: (guard: Listener) => { guards.push(guard) },
    },
    systemPrompt: { context: (section: { text(input: unknown): string }) => { contexts.push(section) } },
    agents: new Map<string, unknown>(),
    subagents: {} as Record<string, unknown>,
  }
  return {
    ctx: ctx as unknown as Context,
    services: ctx,
    storage,
    tools,
    contextText: (agent: unknown) => contexts.map(section => section.text({ agent })).join(''),
    emit: (event: string, ...args: unknown[]) => { for (const listener of listeners.get(event) ?? []) listener(...args as never[]) },
    call: (tool: string, args: object, agent: unknown) => tools.get(tool)!.execute(args as never, { agent, signal: new AbortController().signal } as never),
    guard: (exec: object) => guards.map(guard => guard(exec as never)).find(reason => reason !== undefined),
  }
}

/** An agent as the Edge plugins see one: its session's identity and lineage. */
export function agent(id: string, parent?: string, events: readonly object[] = []) {
  return { id, session: { id, seq: 1, header: parent === undefined ? {} : { origin: 'subagent', parentSession: parent }, snapshotEvents: () => events } }
}

export const userMessage = (text: string, seq: number, kind = 'user') => ({ type: 'user/message', seq, time: seq, data: { source: { kind }, content: [{ type: 'text', text }] } })
