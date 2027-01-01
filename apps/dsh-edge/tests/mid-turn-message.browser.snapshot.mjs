/**
 * Real browser check that a message sent while the agent is working gets its
 * answer at the next step, and that the work then goes on: in a turn the user
 * started, while a subagent works, and in the turn a subagent's result starts.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { unstable_dev } from 'wrangler'
import { workerArtifactPath, writePrebuiltModeWranglerConfig } from '../scripts/wrangler-config.mjs'
import { keepFailingBrowserState } from './fixtures/browser-failure.mjs'
import { chatMessages, messagesEvents, writeEvents } from './fixtures/mock-deepseek.mjs'

/**
 * A model that calls a tool every step until the test lets it finish, and answers a new message beside its next call.
 * Asked to delegate, it starts a subagent, ends its turn, and works again once the result is in.
 */
async function startWorkingModel() {
  const model = { working: true, steps: 0, systems: [], resultArrived: false, releaseChild: () => {} }
  const childReleased = new Promise(resolve => { model.releaseChild = resolve })
  const server = createServer(async (request, response) => {
    let source = ''
    for await (const chunk of request) source += chunk
    const body = source === '' ? {} : JSON.parse(source)
    if (!request.url.startsWith('/v1/messages')) { response.writeHead(404).end(); return }
    const messages = chatMessages(body)
    const text = JSON.stringify(messages)
    const reply = (content, call) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const events of messagesEvents([
        { choices: [{ delta: { role: 'assistant', content } }] },
        ...call === undefined ? [] : [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${String(model.steps)}`, type: 'function', function: call }] } }] }],
        { choices: [{ delta: {}, finish_reason: call === undefined ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 3 } },
      ])) writeEvents(response, events)
      response.end()
    }
    if ((body.tools ?? []).length === 0) { reply('Fixture title'); return }
    const delegates = text.includes('please delegate')
    if (text.includes('fixture child task') && !delegates) {
      // As upstream tells it to, the child sends its result to the idle parent, then closes without repeating it.
      await childReleased
      const parent = /Your parent agent id is \\*"([^"\\]+)/u.exec(text)?.[1]
      if (!text.includes('fixture child result')) reply('', { name: 'send_message', arguments: JSON.stringify({ agent_id: parent, message: 'fixture child result' }) })
      else reply('child-closed')
      return
    }
    model.systems.push(messages.filter(message => message.role === 'system').map(message => message.content).join('\n'))
    model.steps += 1
    await new Promise(resolve => setTimeout(resolve, 200))
    const answer = [['introduce yourself', 'I am the fixture'], ['one more question', 'one more answer']]
      .find(([question, said]) => text.includes(question) && !text.includes(said))?.[1] ?? ''
    if (delegates && !text.includes('fixture child task')) {
      reply('', { name: 'subagent', arguments: JSON.stringify({ description: 'Fixture child', prompt: 'fixture child task' }) })
      return
    }
    model.resultArrived = text.includes('fixture child result')
    if (delegates && !model.resultArrived) reply(answer === '' ? 'child-started' : answer)
    else if (!model.working) reply(`${answer}work-finished`)
    else reply(answer, { name: 'glob', arguments: JSON.stringify({ pattern: `*.step-${String(model.steps)}` }) })
  })
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve) })
  model.url = `http://127.0.0.1:${String(server.address().port)}`
  model.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  return model
}

async function withChat(model, scenario) {
  const state = mkdtempSync(join(tmpdir(), 'dsh-mid-turn-'))
  const config = join(state, 'wrangler.json')
  const mode = process.env.DSH_EDGE_TEST_RUNTIME_MODE ?? 'direct'
  const ownerKey = 'mid-turn-message-fixture-owner-key'
  let worker, browser
  try {
    await writePrebuiltModeWranglerConfig(mode, config)
    worker = await unstable_dev(workerArtifactPath(mode), {
      config, env: mode === 'direct' ? '' : 'isolated', persistTo: state,
      vars: { DSH_EDGE_ACCESS_KEY: ownerKey, DEEPSEEK_API_KEY: 'local-fixture-only', DEEPSEEK_BASE_URL: model.url },
      logLevel: 'error',
      experimental: { disableExperimentalWarning: true, showInteractiveDevSession: false, watch: false },
    })
    browser = await chromium.launch(process.env.DSH_EDGE_PLAYWRIGHT_CHANNEL ? { channel: process.env.DSH_EDGE_PLAYWRIGHT_CHANNEL } : {})
    const context = await browser.newContext({ locale: 'en-US' })
    const origin = `http://${worker.address}:${worker.port}`
    expect((await context.request.post(`${origin}/api/auth/login`, { form: { accessKey: ownerKey } })).ok()).toBe(true)
    const page = await context.newPage()
    await page.goto(origin)
    const onboarding = page.getByRole('button', { name: 'Continue', exact: true })
    if (await onboarding.waitFor({ timeout: 5000 }).then(() => true, () => false)) await onboarding.click()
    const input = page.getByRole('textbox').last()
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    const start = async text => {
      // Text typed before the composer is ready is dropped.
      await expect.poll(async () => {
        await input.fill(text)
        return await send.isEnabled()
      }).toBe(true)
      await send.click()
    }
    const ask = async (question, answer) => {
      await input.fill(question)
      await input.press('Enter')
      await page.getByText(answer, { exact: true }).waitFor({ timeout: 10_000 })
      await expect.poll(() => page.getByText('Sending…').count()).toBe(0)
      await expect.poll(() => page.getByText(question, { exact: true }).count()).toBe(1)
    }
    await scenario({ page, start, ask })
  } catch (error) {
    await keepFailingBrowserState('mid-turn-message', browser)
    throw error
  } finally {
    await browser?.close()
    await worker?.stop()
    model.releaseChild()
    await model.close()
    rmSync(state, { recursive: true, force: true })
  }
}

it('answers a message sent during a turn, and keeps working', async () => {
  const model = await startWorkingModel()
  await withChat(model, async ({ page, start, ask }) => {
    await start('do the long work')
    await expect.poll(() => model.steps).toBeGreaterThan(2)
    await ask('introduce yourself', 'I am the fixture')
    // The answer did not end the work.
    const answeredAt = model.steps
    await expect.poll(() => model.steps).toBeGreaterThan(answeredAt + 1)
    model.working = false
    await page.getByText('work-finished', { exact: true }).waitFor()
    // Delegated work is left to the subagent, so the turn ends and the user can talk to the agent.
    expect(model.systems.at(-1)).toContain('tell the user in one short sentence what is running and end your turn')
    expect(model.systems.at(-1)).not.toContain('continue useful work while they run')
  })
})

it('answers while a subagent works, and while the agent handles its result', async () => {
  const model = await startWorkingModel()
  await withChat(model, async ({ page, start, ask }) => {
    await start('please delegate')
    await page.getByText('child-started', { exact: true }).waitFor()
    await ask('introduce yourself', 'I am the fixture')
    expect(model.resultArrived).toBe(false)
    model.releaseChild()
    await expect.poll(() => model.resultArrived).toBe(true)
    await ask('one more question', 'one more answer')
    const answeredAt = model.steps
    await expect.poll(() => model.steps).toBeGreaterThan(answeredAt + 1)
    model.working = false
    await page.getByText('work-finished', { exact: true }).waitFor()
    // The turn the child's message started runs with the main agent's files, not the child's.
    expect(await page.getByText('directory does not exist').count()).toBe(0)
  })
})
