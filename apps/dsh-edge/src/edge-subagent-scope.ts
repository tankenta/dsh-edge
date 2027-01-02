/** What a subagent may use. Tools are an allowlist. It writes only in its own folder; an analysis subagent also reads the main agent's files. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isSubagent, type SubagentRoles } from './edge-subagent-roles.ts'
import type { EdgeFileSystem, EdgeVfs } from './edge-filesystem.ts'

export const MAIN_FILES = '/workspace'
export const SUBAGENT_FILES = `${MAIN_FILES}/subagents`
export const subagentFolder = (id: string): string => `${SUBAGENT_FILES}/${id.replace(/[^A-Za-z0-9_-]/gu, '_')}`

/**
 * New tools, connectors included, stay unavailable until listed. `bash` is
 * absent because the lightweight shell always mounts the whole workspace.
 */
const RESEARCH_TOOLS = ['web_search', 'web_fetch', 'read', 'write', 'edit', 'glob', 'grep', 'todo_write', 'send_message']
/** An analysis subagent may also read the user's memory and files. Outside effects stay with the main agent, which asks the user. */
const ANALYSIS_TOOLS = [...RESEARCH_TOOLS, 'memory_search', 'conversation_read']

function outside(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path} is not in this subagent's folder`), { code: 'ENOENT' })
}

/** The same files, limited to one folder. Everything else looks absent, or read-only under `readable`. */
export function confineVfs(vfs: EdgeVfs, folder: string, readable = folder): EdgeVfs {
  const allow = async (path: string, root: string): Promise<string> => {
    const parts: string[] = []
    for (const part of path.split('/')) {
      if (part === '..') parts.pop()
      else if (part !== '' && part !== '.') parts.push(part)
    }
    const target = `/${parts.join('/')}`
    if (target !== root && !target.startsWith(`${root}/`)) {
      if (root === readable || (target !== readable && !target.startsWith(`${readable}/`))) throw outside(path)
      throw Object.assign(new Error(`EACCES: ${path} is read-only for this subagent; write in ${root} instead`), { code: 'EACCES' })
    }
    // A link placed inside the folder must not lead out of it.
    for (let at = target; at.length >= root.length; at = at.slice(0, at.lastIndexOf('/'))) {
      const info = await vfs.lstat(at).catch(() => undefined)
      if (info?.isSymbolicLink === true) throw outside(path)
    }
    return target
  }
  const reading = (path: string): Promise<string> => allow(path, readable)
  const writing = (path: string): Promise<string> => allow(path, folder)
  return {
    readFile: (async (path: string, encoding?: 'utf8') => {
      const target = await reading(path)
      return encoding === undefined ? vfs.readFile(target) : vfs.readFile(target, encoding)
    }) as EdgeVfs['readFile'],
    writeFile: async (path, content) => vfs.writeFile(await writing(path), content),
    stat: async path => vfs.stat(await reading(path)),
    lstat: async path => vfs.lstat(await reading(path)),
    readdir: async (path, options) => vfs.readdir(await reading(path), options),
    mkdir: async (path, options) => vfs.mkdir(await writing(path), options),
    chmod: async (path, mode) => vfs.chmod(await writing(path), mode),
    rm: async (path, options) => vfs.rm(await writing(path), options),
  }
}

export const name = 'edge-subagent-scope'
export const inject = ['tools', 'agents', 'fs', 'workingDirectory', 'subagents', 'systemPrompt']

/** Only a research subagent may open any URL, so only it can reach a page through such a service. */
const RELAY_GUIDANCE = 'Open a page at its own URL first. Only if that fails or the text is unreadable, you may read it through a service that '
  + 'fetches pages for others, such as r.jina.ai or api.allorigins.win. Never give such a service a link that works only for those who have it, '
  + 'such as a share link or a booking or order page.'

export function apply(ctx: Context, { roles }: { roles: SubagentRoles }): void {
  const files = ctx.fs as EdgeFileSystem
  const confined = <T>(agent: Agent | undefined, run: () => Promise<T>): Promise<T> =>
    agent === undefined || !isSubagent(agent) ? run() : files.runConfined(subagentFolder(agent.id), (vfs, folder) => confineVfs(vfs, folder, roles.isAnalysis(agent) ? MAIN_FILES : folder), run)

  ctx.systemPrompt.section({
    name: 'edge:research-relays',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_FETCH') + 2,
    interpolate: false,
    text: ({ agent }) => agent !== undefined && roles.isResearch(agent) ? RELAY_GUIDANCE : '',
  })

  // A message to an idle main agent starts its turn in the sender's async context. Confined to the subagent's folder, that
  // turn would fail before its first step and lose the message, which is usually the subagent's result.
  const { subagents } = ctx
  const send = subagents.sendMessage.bind(subagents)
  subagents.sendMessage = (...args) => files.runUnconfined(() => send(...args))

  ctx.on('agent/created', async ({ agent }) => {
    if (!isSubagent(agent)) return
    agent.ctx.tools.restrict({ allow: (roles.isAnalysis(agent) ? ANALYSIS_TOOLS : RESEARCH_TOOLS).filter(tool => ctx.tools.get(tool, agent) !== undefined) })
    const folder = subagentFolder(agent.id)
    await files.searchScope().vfs.mkdir(folder, { recursive: true })
    await ctx.workingDirectory.set(agent, folder, AbortSignal.timeout(10_000))
  })
  // Prompt assembly reads files too (AGENTS.md), so a step is confined as well as its tools.
  ctx.on('agent/pre-step', ({ agent }, next) => confined(agent, next), { prepend: true })
  ctx.on('agent/request', ({ agent }, next) => confined(agent, next), { prepend: true })
  ctx.on('tools/pre-execute', (exec, next) => confined(exec.agent, next), { prepend: true })
  ctx.on('tools/execute', (exec, next) => confined(exec.agent, next), { prepend: true })
  ctx.on('tools/post-execute', (exec, _result, next) => confined(exec.agent, next), { prepend: true })
}
