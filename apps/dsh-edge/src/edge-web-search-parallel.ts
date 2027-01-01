/**
 * Web search through Parallel's Search API, on its EU endpoint only. Parallel
 * keeps no request content there and does not train on it; its default
 * endpoint promises neither, so the endpoint is fixed here instead of being a
 * setting, and no failure falls back to another one.
 *
 * The key is a Worker secret this module alone receives. It is not a
 * credential of the credential seam, so no settings section can name it and
 * have it sent elsewhere.
 */
import { truncateWithoutSplittingSurrogatePair } from '@deepseek-ai/dsh-output-retention'
import { WebError, type WebSearchProvider, type WebSearchResult, type WebSearchSource } from '@deepseek-ai/dsh-web'

/** Stable id this provider registers under. */
export const PARALLEL_SEARCH_PROVIDER_ID = 'parallel'
export const PARALLEL_BASE_URL = 'https://eu.parallel.ai'
const ENDPOINT = `${PARALLEL_BASE_URL}/v1/search`

/** `mode` must be sent: the API defaults to `advanced`, which the EU endpoint refuses. */
const MODE = 'turbo'
const DEFAULT_MAX_RESULTS = 8
/** Above the web_search tool's 800-character cap per source, as Parallel spreads the total unevenly. */
const EXCERPT_CHARS_PER_RESULT = 2_000
const SNIPPET_MAX_CHARS = 300
const ERROR_DETAIL_MAX_CHARS = 300
/** The request asks for about 16,000 characters; a body far beyond that is not a search result. */
const RESPONSE_MAX_BYTES = 1024 * 1024

interface ParallelResult { url?: unknown, title?: unknown, publish_date?: unknown, excerpts?: unknown }

/** Create the provider for one key. */
export function createParallelSearchProvider(apiKey: string): WebSearchProvider {
  return {
    id: PARALLEL_SEARCH_PROVIDER_ID,
    available: () => true,
    async search({ query, maxResults = DEFAULT_MAX_RESULTS }, signal) {
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          redirect: 'error',
          headers: { 'x-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            search_queries: [query],
            mode: MODE,
            max_chars_total: maxResults * EXCERPT_CHARS_PER_RESULT,
            advanced_settings: { max_results: maxResults },
          }),
          ...signal === undefined ? {} : { signal },
        })
        const text = await readBounded(response)
        if (!response.ok) throw failure(`HTTP ${String(response.status)}${errorDetail(text)}`)
        return mapResponse(parseJson(text))
      } catch (error) {
        if (signal?.aborted === true) throw new WebError('Parallel search aborted', 'WEB_ABORTED', { cause: signal.reason })
        if (error instanceof WebError) throw error
        throw failure(String(error), error)
      }
    },
  }
}

function failure(reason: string, cause?: unknown): WebError {
  return new WebError(
    `Parallel search failed: ${reason}. If this is about the key, billing, or a limit, only the user can fix it, in their Parallel account or the PARALLEL_API_KEY Worker secret.`,
    'WEB_PROVIDER_ERROR',
    cause === undefined ? undefined : { cause },
  )
}

async function readBounded(response: Response): Promise<string> {
  if (response.body === null) return ''
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  // Leaving the loop by throwing cancels the body.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength
    if (bytes > RESPONSE_MAX_BYTES) throw failure('the response is too large')
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The API's own message: `{ message }` for a refused key, `{ error: { message } }` for a refused request. */
function errorDetail(text: string): string {
  const body = parseJson(text) as { message?: unknown, error?: { message?: unknown } | null } | null | undefined
  const message = body?.error?.message ?? body?.message
  return typeof message === 'string' && message.length > 0 ? ` (${message.slice(0, ERROR_DETAIL_MAX_CHARS)})` : ''
}

function mapResponse(body: unknown): WebSearchResult {
  const results = (body as { results?: unknown } | null | undefined)?.results
  if (!Array.isArray(results)) throw failure('the response has no result list')
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const { url, title, publish_date: date, excerpts } of results as ParallelResult[]) {
    if (typeof url !== 'string' || !/^https?:\/\//iu.test(url) || !URL.canParse(url) || seen.has(url)) continue
    seen.add(url)
    const passages = Array.isArray(excerpts) ? excerpts.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
    const snippet = truncateWithoutSplittingSurrogatePair((passages[0] ?? '').replace(/\s+/gu, ' ').trim(), SNIPPET_MAX_CHARS)
    sources.push({
      url,
      ...typeof title === 'string' && title.length > 0 ? { title } : {},
      ...passages.length === 0 ? {} : { snippet, summary: passages.join(' … ') },
      ...typeof date === 'string' && date.length > 0 ? { publishedAt: date } : {},
    })
  }
  return { sources, truncated: false }
}
