/**
 * Real browser check that one conversation stays one in the Web client after a
 * compaction moves it to a new session: later replies appear live, after a
 * reload, and after a restart, for `/compact` and for the automatic one.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { unstable_dev } from 'wrangler'
import { workerArtifactPath, writePrebuiltModeWranglerConfig } from '../scripts/wrangler-config.mjs'
import { keepFailingBrowserState } from './fixtures/browser-failure.mjs'
import { startMockDeepSeek } from './fixtures/mock-deepseek.mjs'

it('keeps showing a conversation that continues in a new session after compaction', async () => {
  const state = mkdtempSync(join(tmpdir(), 'dsh-conversation-switch-'))
  const config = join(state, 'wrangler.json')
  const mode = process.env.DSH_EDGE_TEST_RUNTIME_MODE ?? 'direct'
  const ownerKey = 'conversation-switch-fixture-owner-key'
  const mock = await startMockDeepSeek(0, { estimateUsage: true })
  let worker, browser
  try {
    await writePrebuiltModeWranglerConfig(mode, config)
    const start = (port, vars = {}) => unstable_dev(workerArtifactPath(mode), {
      config, env: mode === 'direct' ? '' : 'isolated', persistTo: state,
      ...port === undefined ? {} : { port },
      vars: { DSH_EDGE_ACCESS_KEY: ownerKey, DEEPSEEK_API_KEY: 'local-fixture-only', DEEPSEEK_BASE_URL: mock.url, ...vars },
      logLevel: 'error',
      experimental: { disableExperimentalWarning: true, showInteractiveDevSession: false, watch: false },
    })
    worker = await start()
    const port = worker.port
    browser = await chromium.launch(process.env.DSH_EDGE_PLAYWRIGHT_CHANNEL ? { channel: process.env.DSH_EDGE_PLAYWRIGHT_CHANNEL } : {})
    const context = await browser.newContext({ locale: 'en-US' })
    const origin = `http://${worker.address}:${port}`
    expect((await context.request.post(`${origin}/api/auth/login`, { form: { accessKey: ownerKey } })).ok()).toBe(true)
    const page = await context.newPage()
    await page.goto(origin)
    const onboarding = page.getByRole('button', { name: 'Continue', exact: true })
    if (await onboarding.waitFor({ timeout: 5000 }).then(() => true, () => false)) await onboarding.click()
    const input = page.getByRole('textbox').last()
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    const submit = async text => {
      await expect.poll(async () => {
        await input.fill(text)
        return await send.isEnabled()
      }, { timeout: 60_000 }).toBe(true)
      await send.click()
    }
    const reply = word => page.getByText(word, { exact: true })
    const say = async (word, padding = '') => {
      await submit(`say ${word} ${padding}`)
      await reply(word).waitFor()
    }
    /** Each reply once and in order. */
    const shows = async words => {
      for (const word of words) await expect.poll(() => reply(word).count(), { message: word }).toBe(1)
      const text = await page.locator('body').innerText()
      const places = words.map(word => text.search(new RegExp(`^${word}$`, 'mu')))
      expect(places).toEqual(places.toSorted((left, right) => left - right))
    }
    const rpc = async (method, payload) => {
      const response = await context.request.post(`${origin}/api/${method}`, {
        headers: { origin }, data: { type: 'client-request', method, rpcId: crypto.randomUUID(), payload },
      })
      const body = await response.json()
      expect(body.result.ok, JSON.stringify(body)).toBe(true)
      return body.result.value
    }
    const sessions = async () => (await rpc('session.list', {})).items.filter(item => !item.blank)
    /** The model no longer sees the first turn once the conversation has switched. */
    const sentToModel = word => JSON.stringify(mock.requests.findLast(body => JSON.stringify(body.messages).includes(`say ${word}`)).messages)

    const padding = 'padding words '.repeat(300)
    await say('reply-one', padding)
    await say('reply-two', padding)
    await submit('/compact')
    await page.getByText(/Compacted [1-9]\d* history items/u).first().waitFor()
    await say('reply-three')
    await say('reply-four')
    await say('reply-five')
    expect(sentToModel('reply-five')).not.toContain('say reply-one')
    const spoken = ['reply-one', 'reply-two', 'reply-three', 'reply-four', 'reply-five']
    await shows(spoken)
    const [conversation, ...others] = await sessions()
    expect(others).toEqual([])
    await page.reload()
    await shows(spoken)

    // Stop reaches the live session, and its turn ends in the page.
    await submit('slow turn to stop')
    await expect.poll(() => mock.requests.some(body => JSON.stringify(body.messages).includes('slow turn to stop'))).toBe(true)
    await page.getByRole('button', { name: 'Stop', exact: false }).first().click()
    await expect.poll(async () => (await sessions())[0].running).toBe(false)
    mock.releaseSlowResponses()
    await say('reply-six')

    await worker.stop()
    const personality = 'Your name is Fixture.'
    worker = await start(port, { DSH_EDGE_PERSONALITY: personality })
    await page.reload()
    await shows([...spoken, 'reply-six'])
    await say('reply-seven')
    // A conversation from before the personality gets it with its next request.
    expect(sentToModel('reply-seven')).toContain(personality)

    // The automatic compaction switches too: fill the context past its threshold.
    for (let index = 0; index < 9; index++) {
      await rpc('session.prompt', { sessionId: conversation.sessionId, mode: 'queue', content: [{ type: 'text', text: `say filler-${index} ${'padding words '.repeat(4_200)}` }] })
    }
    await reply('filler-8').waitFor({ timeout: 90_000 })
    await say('reply-eight')
    await say('reply-nine')
    expect(sentToModel('reply-nine')).not.toContain('say filler-0')
    // The compaction kept the personality word for word, once, ahead of everything else.
    const { system = '', messages } = mock.requests.findLast(body => JSON.stringify(body.messages).includes('say reply-nine'))
    const sent = JSON.stringify([system, messages])
    expect(sent.split(personality)).toHaveLength(2)
    expect(sent.indexOf(personality)).toBeLessThan(sent.indexOf('You run on the dsh-edge software'))
    expect(sent).not.toContain('You are dsh-edge')
    await shows(['filler-8', 'reply-eight', 'reply-nine'])
    await page.reload()
    await shows(['reply-seven', 'filler-8', 'reply-eight', 'reply-nine'])
    expect((await sessions()).map(item => item.sessionId)).toEqual([conversation.sessionId])
  } catch (error) {
    await keepFailingBrowserState('conversation-switch', browser)
    throw error
  } finally {
    mock.releaseSlowResponses()
    await browser?.close()
    await worker?.stop()
    await mock.close()
    rmSync(state, { recursive: true, force: true })
  }
})
