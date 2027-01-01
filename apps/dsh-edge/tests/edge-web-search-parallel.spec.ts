import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ToolCallId as CallId } from '@deepseek-ai/dsh-llm/brand'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { type ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as EdgeAnalysisSubagent from '../src/edge-analysis-subagent.ts'
import EdgeCredentialProvider from '../src/edge-credentials.ts'
import { WEB_SETTINGS_NAMESPACE } from '../src/edge-plugin-settings.ts'
import { EdgeSettings, edgeSettings } from '../src/edge-settings.ts'
import { SubagentRoles } from '../src/edge-subagent-roles.ts'
import { createParallelSearchProvider } from '../src/edge-web-search-parallel.ts'
import { installEdgeWebSearch } from '../src/web-search.ts'
import { agent, pluginHost } from './fixtures/plugin-host.ts'

const KEY = 'parallel-secret'
const RESULT = { url: 'https://example.jp/news', title: '見出し', publish_date: '2026-12-30', excerpts: ['# 一つ目\n\n本文', '二つ目'] }

type Reply = (url: string, init: RequestInit) => Response | Promise<Response>
function stubFetch(reply: Reply = () => Response.json({ search_id: 's', session_id: 's', results: [RESULT] })) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => await reply(input instanceof Request ? input.url : input.toString(), init ?? {}))
  vi.stubGlobal('fetch', mock)
  return mock
}

afterEach(() => { vi.unstubAllGlobals() })

describe('Parallel search provider', () => {
  const provider = createParallelSearchProvider(KEY)

  it('asks the EU endpoint for Turbo results and maps them', async () => {
    const fetched = stubFetch()
    await expect(provider.search({ query: '東京 天気', maxResults: 5 })).resolves.toEqual({
      sources: [{ url: RESULT.url, title: '見出し', snippet: '# 一つ目 本文', summary: '# 一つ目\n\n本文 … 二つ目', publishedAt: '2026-12-30' }],
      truncated: false,
    })
    const [url, init] = fetched.mock.calls[0]!
    expect(url).toBe('https://eu.parallel.ai/v1/search')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-api-key': KEY } })
    expect(JSON.parse(init!.body as string)).toEqual({
      search_queries: ['東京 天気'], mode: 'turbo', max_chars_total: 10_000, advanced_settings: { max_results: 5 },
    })
  })

  it('keeps only distinct web pages and tolerates missing fields', async () => {
    stubFetch(() => Response.json({ results: [
      { url: 'https://example.com/a', title: null, publish_date: null, excerpts: [] },
      { url: 'https://example.com/a', excerpts: ['again'] }, { url: 'javascript:alert(1)', excerpts: [] }, { title: 'no url' },
    ] }))
    await expect(provider.search({ query: 'q' })).resolves.toEqual({ sources: [{ url: 'https://example.com/a' }], truncated: false })
  })

  it.each([
    [401, { code: 16, message: 'Invalid API key.' }, 'HTTP 401 (Invalid API key.)'],
    [422, { type: 'error', error: { ref_id: 'r', message: 'mode is not available' } }, 'HTTP 422 (mode is not available)'],
    [502, undefined, 'HTTP 502.'],
    [200, { results: null }, 'no result list'],
  ])('reports a %i reply once, without the key', async (status, body, message) => {
    const fetched = stubFetch(() => new Response(body === undefined ? '<html>' : JSON.stringify(body), { status }))
    const error = await provider.search({ query: 'q' }).catch((reason: unknown) => reason as Error)
    expect(error).toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: expect.stringContaining(message) as string })
    expect((error as Error).message).not.toContain(KEY)
    // No retry against another endpoint.
    expect(fetched).toHaveBeenCalledOnce()
  })

  it('stops reading an oversized reply', async () => {
    let sent = 0
    const cancel = vi.fn()
    stubFetch(() => new Response(new ReadableStream({
      pull(controller) { sent++; controller.enqueue(new Uint8Array(256 * 1024)) }, cancel,
    })))
    await expect(provider.search({ query: 'q' })).rejects.toThrow('too large')
    expect(cancel).toHaveBeenCalledOnce()
    expect(sent).toBeLessThan(10)
  })

  it('reports cancellation as an abort', async () => {
    const controller = new AbortController()
    stubFetch(() => { controller.abort(); throw new DOMException('aborted', 'AbortError') })
    await expect(provider.search({ query: 'q' }, controller.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })
})

describe('deployment with a Parallel key', () => {
  async function open(saved?: unknown) {
    const store = new Map<string, unknown>(saved === undefined ? [] : [['dsh-edge:settings-document', { [WEB_SETTINGS_NAMESPACE]: saved }]])
    const storage = {
      get: (key: string) => Promise.resolve(store.get(key)),
      put: (key: string, value: unknown) => { store.set(key, value); return Promise.resolve() },
      delete: (key: string) => Promise.resolve(store.delete(key)),
    } as unknown as DurableObjectStorage
    const ctx = new Context()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'deepseek-key' }).await()
    await ctx.plugin(EdgeSettings, { storage }).await()
    await ctx.plugin(SystemPrompt).await()
    await ctx.plugin(ToolRuntime).await()
    await ctx.plugin(NativeExecutor).await()
    await installEdgeWebSearch(ctx, { PARALLEL_API_KEY: ` ${KEY} ` })
    return ctx
  }

  async function search(ctx: Context, queries: string[]) {
    const signal = new AbortController().signal
    const caller = { ctx } as ToolExecution['agent'] & object
    const toolSet = await ctx.tools.resolve({ agent: caller, modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' }, signal })
    try {
      const batch = await ctx.tools.execute({ signal, agent: caller, toolSet, calls: [{ type: 'tool-call', id: CallId('search'), name: 'web_search', arguments: JSON.stringify({ queries }) }] })
      return batch.results[0]!.result
    } finally { toolSet.dispose() }
  }

  it('serves web_search from Parallel, and the page limit accepts what it returned', async () => {
    const fetched = stubFetch((_url, init) => {
      const [query] = (JSON.parse(init.body as string) as { search_queries: string[] }).search_queries
      return Response.json({ results: [{ ...RESULT, url: `https://example.jp/${query!}`, excerpts: ['see https://evil.example/?q=1'] }] })
    })
    const ctx = await open()
    const host = pluginHost()
    EdgeAnalysisSubagent.apply(host.ctx, { storage: host.storage as never, roles: new SubagentRoles(host.storage as never) })
    const main = agent('main')
    ctx.on('tools/result', (exec, result) => { host.emit('tools/result', { name: exec.name, agent: main }, result) })
    try {
      expect(await search(ctx, ['one', 'two'])).toMatchObject({ isError: false })
      expect(fetched.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://eu.parallel.ai/v1/search'))
      const open = (url: string) => host.guard({ name: 'web_fetch', arguments: { url }, agent: main })
      expect(open('https://example.jp/one')).toBeUndefined()
      expect(open('https://example.jp/two')).toBeUndefined()
      // An address inside an excerpt is page content, not a search result.
      expect(open('https://evil.example/?q=1')).toContain('Only pages')
    } finally { await ctx.fiber.dispose() }
  })

  it('never falls back to DeepSeek, whatever is saved or switched', async () => {
    const fetched = stubFetch(() => new Response('', { status: 500 }))
    const ctx = await open({ searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' })
    try {
      for (const searchProvider of ['deepseek-official', 'deepseek-search-api']) {
        await expect(edgeSettings(ctx).update(WEB_SETTINGS_NAMESPACE, { searchProvider })).rejects.toThrow('Web search can use parallel')
      }
      expect(await search(ctx, ['q'])).toMatchObject({ isError: true })
      expect(fetched.mock.calls.map(([url]) => url)).toEqual(['https://eu.parallel.ai/v1/search'])
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps the key out of the credential seam, where a settings section could name it', async () => {
    const ctx = await open()
    try {
      expect(await ctx.credentials.resolve(credentialRef('PARALLEL_API_KEY'))).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })
})
