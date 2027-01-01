/** Web search and fetch composition for the Cloudflare runtime: upstream's DeepSeek providers, or Parallel for search. */

import type { Context } from '@deepseek-ai/cordis'
import * as TimeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import * as ToolWeb from '@deepseek-ai/dsh-tool-web'
import * as DeepSeekWebApi from '@deepseek-ai/dsh-web-deepseek-api'
import * as HttpWebFetch from '@deepseek-ai/dsh-web-fetch-http'
import * as DeepSeekWebSearch from '@deepseek-ai/dsh-web-search-deepseek'
import { mountDeepSeekWebApi, mountDeepSeekWebSearch, mountWebSelection, type WebProviderIds } from './edge-plugin-settings.ts'
import { createParallelSearchProvider, PARALLEL_BASE_URL, PARALLEL_SEARCH_PROVIDER_ID } from './edge-web-search-parallel.ts'

/** The providers the Edge mounts, by the ids the `web` selection takes. */
const WEB_PROVIDERS: WebProviderIds = {
  search: [DeepSeekWebSearch.DEEPSEEK_PROVIDER_ID, DeepSeekWebApi.DEEPSEEK_SEARCH_API_PROVIDER_ID],
  fetch: [HttpWebFetch.LOCAL_FETCH_PROVIDER_ID, DeepSeekWebApi.DEEPSEEK_FETCH_API_PROVIDER_ID],
}

/** Validate the credential-bearing Anthropic-compatible search endpoint. */
export function resolveEdgeSearchBaseURL(raw?: string): string {
  const value = raw ?? DeepSeekWebSearch.DEEPSEEK_DEFAULT_BASE_URL
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('DEEPSEEK_SEARCH_BASE_URL must be a valid HTTP(S) URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('DEEPSEEK_SEARCH_BASE_URL must be a valid HTTP(S) URL.')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('DEEPSEEK_SEARCH_BASE_URL must be an HTTP(S) URL without credentials.')
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error('DEEPSEEK_SEARCH_BASE_URL must not contain a query or fragment.')
  }
  return parsed.href.replace(/\/+$/u, '')
}

/** Worker variables that decide which provider serves search. */
export interface EdgeSearchSource {
  DEEPSEEK_SEARCH_BASE_URL?: string
  PARALLEL_API_KEY?: string
}

/** The search provider a deployment uses, without its key. */
export interface EdgeSearchDeployment {
  provider: string
  baseURL: string
  credentialRef: string
}

/** The non-blank Parallel key, whose presence selects Parallel. */
function parallelApiKey(source: EdgeSearchSource): string | undefined {
  const value = source.PARALLEL_API_KEY?.trim()
  return value === undefined || value.length === 0 ? undefined : value
}

/** Resolve which provider serves search; to add one, choose it here and register it in {@link installEdgeWebSearch}. */
export function resolveEdgeSearchDeployment(source: EdgeSearchSource): EdgeSearchDeployment {
  const deepSeekBaseURL = resolveEdgeSearchBaseURL(source.DEEPSEEK_SEARCH_BASE_URL)
  return parallelApiKey(source) === undefined
    ? { provider: DeepSeekWebSearch.DEEPSEEK_PROVIDER_ID, baseURL: deepSeekBaseURL, credentialRef: 'DEEPSEEK_API_KEY' }
    : { provider: PARALLEL_SEARCH_PROVIDER_ID, baseURL: PARALLEL_BASE_URL, credentialRef: 'PARALLEL_API_KEY' }
}

/** Mount the shipped upstream web seam, search/fetch providers, and model tools. */
export async function installEdgeWebSearch(ctx: Context, source: EdgeSearchSource = {}): Promise<void> {
  const parallelKey = parallelApiKey(source)
  const searchProvider = resolveEdgeSearchDeployment(source).provider
  // The shipped selection is Messages search with fetch from the Worker. The web search
  // card's switch moves the selection to the Search and Fetch APIs, where DeepSeek fetches
  // the page and the Worker does not.
  await mountWebSelection(ctx, {
    searchProvider,
    fetchProvider: HttpWebFetch.LOCAL_FETCH_PROVIDER_ID,
    // With Parallel it is the only choice: the card's switch knows only DeepSeek's providers,
    // so turning it on and off again would leave searches going to DeepSeek.
  }, parallelKey === undefined ? WEB_PROVIDERS : { ...WEB_PROVIDERS, search: [searchProvider] })
  if (parallelKey !== undefined) ctx.web.registerSearchProvider(createParallelSearchProvider(parallelKey))
  // Max searches, endpoint, and key are editable on the web search settings card.
  await mountDeepSeekWebSearch(ctx, resolveEdgeSearchBaseURL(source.DEEPSEEK_SEARCH_BASE_URL), resolveEdgeSearchBaseURL)
  await ctx.plugin(HttpWebFetch).await()
  await mountDeepSeekWebApi(ctx)
  await ctx.plugin(TimeoutPolicy).await()
  await ctx.plugin(ToolWeb, { search: true, fetch: true }).await()
}
