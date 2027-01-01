import { describe, expect, it, vi } from 'vitest'
import { base64url, EdgePush, encryptPushPayload, fromBase64url as decode, parsePushSubscription } from '../src/edge-push.ts'
import { pluginHost } from './fixtures/plugin-host.ts'

const text = (value: string) => new Uint8Array(new TextEncoder().encode(value))
// RFC 8291, appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  senderPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  message: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}
const APPLE = 'https://web.push.apple.com/device-1'
const subscription = (endpoint = APPLE) => ({ endpoint, keys: { p256dh: RFC.p256dh, auth: RFC.auth } })
const message = { title: 'Done', body: 'The answer is ready', navigate: 'https://agent.example/app/' }

function open(status = 201) {
  const { storage } = pluginHost()
  const request = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }))
  const create = () => new EdgePush(storage as never, request as never)
  return { create, push: create(), request }
}

it('encrypts as RFC 8291 specifies', async () => {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const point = decode(RFC.senderPublic)
  const jwk = { kty: 'EC', crv: 'P-256', x: base64url(point.slice(1, 33)), y: base64url(point.slice(33)) }
  const pair = {
    publicKey: await crypto.subtle.importKey('raw', point, curve, true, []),
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: RFC.senderPrivate }, curve, false, ['deriveBits']),
  }
  const sealed = await encryptPushPayload(text(RFC.plaintext), RFC, { salt: decode(RFC.salt), pair })
  expect(base64url(sealed)).toBe(RFC.message)
})

describe('sending', () => {
  it('signs for the push service with a key that survives a restart', async () => {
    const { create, push, request } = open()
    push.subscribe(parsePushSubscription(subscription()))
    expect(await push.send(message, 'https://agent.example')).toEqual([201])
    const publicKey = await create().publicKey()
    const [url, init] = request.mock.calls[0]!
    const headers = new Headers(init.headers)
    expect(url).toBe(APPLE)
    expect(headers.get('content-encoding')).toBe('aes128gcm')
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/u.exec(headers.get('authorization')!)!
    expect(key).toBe(publicKey)
    const [header, claims, signature] = token!.split('.')
    const verifyKey = await crypto.subtle.importKey('raw', decode(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, decode(signature!), text(`${header!}.${claims!}`))).toBe(true)
    const { aud, sub, exp } = JSON.parse(new TextDecoder().decode(decode(claims!))) as { aud: string; sub: string; exp: number }
    expect({ aud, sub }).toEqual({ aud: 'https://web.push.apple.com', sub: 'https://agent.example' })
    expect(exp * 1_000 - Date.now()).toBeLessThan(24 * 60 * 60 * 1_000)
    expect(push.subscriptions()).toMatchObject([{ endpoint: APPLE, lastStatus: 201 }])
  })

  it('sends to one device when asked, and drops a device the browser unsubscribed', async () => {
    const { push, request } = open(410)
    push.subscribe(parsePushSubscription(subscription()))
    push.subscribe(parsePushSubscription(subscription('https://fcm.googleapis.com/fcm/send/b')))
    expect(await push.send(message, 'https://agent.example', APPLE)).toEqual([410])
    expect(request).toHaveBeenCalledTimes(1)
    expect(push.subscriptions().map(item => item.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/b'])
  })

  it('reports a device it could not reach without failing the others', async () => {
    const { push, request } = open()
    request.mockRejectedValueOnce(new Error('offline'))
    push.subscribe(parsePushSubscription(subscription()))
    push.subscribe(parsePushSubscription(subscription('https://fcm.googleapis.com/fcm/send/b')))
    expect(await push.send(message, 'https://agent.example')).toContain(201)
  })
})

it.each([
  ['http://web.push.apple.com/a'], ['https://web.push.apple.com.evil.example/a'], ['https://evilpush.apple.com.example/'],
  ['https://127.0.0.1/a'], ['https://user@web.push.apple.com/a'], ['https://web.push.apple.com:8443/a'], ['nonsense'],
])('refuses an endpoint outside the push services: %s', (endpoint) => {
  expect(() => parsePushSubscription(subscription(endpoint))).toThrow('known push service')
})

it('refuses keys of the wrong size', () => {
  expect(() => parsePushSubscription({ endpoint: APPLE, keys: { p256dh: 'AAAA', auth: RFC.auth } })).toThrow('keys are not valid')
})
