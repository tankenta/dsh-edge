/**
 * Web Push for the owner's devices: the deployment's VAPID key pair, the browsers that subscribed, and sending.
 *
 * The message body uses WebKit's declarative form, which Safari shows without any page code; a service worker on
 * another browser can read the same JSON. The payload is encrypted to the browser (RFC 8291), so the push service sees
 * only which device it goes to. The key pair is made here on first use, so there is no secret to set up. Replacing it
 * would silently cut every subscription off, so nothing does.
 */
import { EdgeHttpError } from './http.ts'

export interface PushMessage {
  readonly title: string
  readonly body: string
  /** Absolute URL the notification opens. */
  readonly navigate: string
}

export interface PushSubscriptionKeys { readonly endpoint: string; readonly p256dh: string; readonly auth: string }
type SubscriptionRow = { endpoint: string; p256dh: string; auth: string; last_status: number | null; last_sent: number | null } & Record<string, SqlStorageValue>

/** The push services of the browsers; the Worker sends nowhere else, whatever a client registers. */
const PUSH_HOSTS = /^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/u
const MAX_SUBSCRIPTIONS = 16
const MAX_ENDPOINT_CHARS = 2_048
/** Push services accept 4 KB in total; this leaves room for the encryption overhead. */
const MAX_PAYLOAD_BYTES = 3_000
const RECORD_SIZE = 4_096
const MESSAGE_TTL_SECONDS = 24 * 60 * 60
const TOKEN_SECONDS = 12 * 60 * 60
const SEND_TIMEOUT_MS = 10_000
/** Recorded when the push service gave no HTTP answer. */
const STATUS_UNREACHABLE = 0

const encoder = new TextEncoder()
const bytes = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(encoder.encode(text))

export function base64url(data: ArrayBuffer | Uint8Array): string {
  const binary = Array.from(new Uint8Array(data), byte => String.fromCharCode(byte)).join('')
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

/** Empty for text that is not base64url. */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*={0,2}$/u.test(text)) return new Uint8Array()
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
}

export function initializePush(storage: DurableObjectStorage): void {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS push_identity (id INTEGER PRIMARY KEY CHECK (id = 1), public TEXT NOT NULL, private TEXT NOT NULL)')
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
    created INTEGER NOT NULL, last_status INTEGER, last_sent INTEGER)`)
}

/** Check a browser's `PushSubscription.toJSON()`. */
export function parsePushSubscription(value: unknown): PushSubscriptionKeys {
  const { endpoint, keys } = (value ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
  const url = typeof endpoint === 'string' && endpoint.length <= MAX_ENDPOINT_CHARS && URL.canParse(endpoint) ? new URL(endpoint) : undefined
  if (url?.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || !PUSH_HOSTS.test(url.hostname)) {
    throw new EdgeHttpError(400, 'The endpoint does not belong to a known push service.')
  }
  const { p256dh, auth } = keys ?? {}
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || fromBase64url(p256dh).length !== 65 || fromBase64url(auth).length !== 16) {
    throw new EdgeHttpError(400, 'The subscription keys are not valid.')
  }
  return { endpoint: url.href, p256dh, auth }
}

export class EdgePush {
  private identity: Promise<{ publicKey: string; signingKey: CryptoKey }> | undefined
  /** One token per push service: Apple asks not to renew one more than hourly. */
  private readonly tokens = new Map<string, { value: string; expires: number }>()

  constructor(private readonly storage: DurableObjectStorage, private readonly request: typeof fetch = (input, init) => fetch(input, init)) { initializePush(storage) }

  async publicKey(): Promise<string> { return (await this.keys()).publicKey }

  subscriptions(): { endpoint: string; lastStatus: number | null; lastSent: number | null }[] {
    return this.rows().map(row => ({ endpoint: row.endpoint, lastStatus: row.last_status, lastSent: row.last_sent }))
  }

  subscribe({ endpoint, p256dh, auth }: PushSubscriptionKeys): void {
    if (!this.rows().some(row => row.endpoint === endpoint) && this.rows().length >= MAX_SUBSCRIPTIONS) {
      throw new EdgeHttpError(409, `At most ${String(MAX_SUBSCRIPTIONS)} devices can receive notifications. Remove one first.`)
    }
    this.storage.sql.exec(`INSERT INTO push_subscriptions(endpoint, p256dh, auth, created) VALUES (?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`, endpoint, p256dh, auth, Date.now())
  }

  unsubscribe(endpoint: string): void { this.storage.sql.exec('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint) }

  /**
   * Send to every device, or to one. Resolves to each device's HTTP status and never throws for a device that fails.
   * @param origin - this deployment's origin; push services require a contact in the token, and no address is sent.
   */
  async send(message: PushMessage, origin: string, endpoint?: string): Promise<number[]> {
    const payload = bytes(JSON.stringify({ web_push: 8030, notification: message }))
    if (payload.length > MAX_PAYLOAD_BYTES) throw new EdgeHttpError(413, 'The notification is too long.')
    return await Promise.all(this.rows().filter(row => endpoint === undefined || row.endpoint === endpoint).map(async (row) => {
      const status = await this.post(row, payload, origin).catch(() => STATUS_UNREACHABLE)
      // 404 and 410 mean that the browser dropped the subscription.
      if (status === 404 || status === 410) this.unsubscribe(row.endpoint)
      else this.storage.sql.exec('UPDATE push_subscriptions SET last_status = ?, last_sent = ? WHERE endpoint = ?', status, Date.now(), row.endpoint)
      return status
    }))
  }

  private rows(): SubscriptionRow[] { return this.storage.sql.exec<SubscriptionRow>('SELECT * FROM push_subscriptions ORDER BY created').toArray() }

  private async post(row: SubscriptionRow, payload: Uint8Array<ArrayBuffer>, origin: string): Promise<number> {
    const { publicKey } = await this.keys()
    const token = await this.token(new URL(row.endpoint).origin, origin)
    const response = await this.request(row.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'authorization': `vapid t=${token}, k=${publicKey}`,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        'ttl': String(MESSAGE_TTL_SECONDS),
        'urgency': 'high',
      },
      body: await encryptPushPayload(payload, row),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    await response.body?.cancel()
    return response.status
  }

  private keys(): Promise<{ publicKey: string; signingKey: CryptoKey }> {
    // A failure must not stay cached.
    return this.identity ??= this.loadKeys().catch((error: unknown) => { this.identity = undefined; throw error })
  }

  private async loadKeys(): Promise<{ publicKey: string; signingKey: CryptoKey }> {
    const algorithm = { name: 'ECDSA', namedCurve: 'P-256' }
    const stored = () => this.storage.sql.exec<{ public: string; private: string }>('SELECT public, private FROM push_identity').toArray()[0]
    if (stored() === undefined) {
      const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair
      const publicKey = base64url(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer)
      const privateKey = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey))
      this.storage.sql.exec('INSERT OR IGNORE INTO push_identity(id, public, private) VALUES (1,?,?)', publicKey, privateKey)
    }
    const row = stored()!
    return { publicKey: row.public, signingKey: await crypto.subtle.importKey('jwk', JSON.parse(row.private) as JsonWebKey, algorithm, false, ['sign']) }
  }

  private async token(audience: string, origin: string): Promise<string> {
    const now = Math.floor(Date.now() / 1_000)
    const cached = this.tokens.get(audience)
    if (cached !== undefined && cached.expires > now + 60 * 60) return cached.value
    const { signingKey } = await this.keys()
    const expires = now + TOKEN_SECONDS
    const claims = { aud: audience, exp: expires, sub: `https://${new URL(origin).host}` }
    const unsigned = `${base64url(bytes(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))}.${base64url(bytes(JSON.stringify(claims)))}`
    const value = `${unsigned}.${base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, bytes(unsigned)))}`
    this.tokens.set(audience, { value, expires })
    return value
  }
}

/** One `aes128gcm` record for one browser (RFC 8291). The last parameter exists for the RFC's test vector. */
export async function encryptPushPayload(payload: Uint8Array<ArrayBuffer>, { p256dh, auth }: Pick<PushSubscriptionKeys, 'p256dh' | 'auth'>,
  fixed?: { salt: Uint8Array<ArrayBuffer>; pair: CryptoKeyPair }): Promise<Uint8Array<ArrayBuffer>> {
  const curve = { name: 'ECDH', namedCurve: 'P-256' }
  const browserKey = fromBase64url(p256dh)
  const pair = fixed?.pair ?? await crypto.subtle.generateKey(curve, true, ['deriveBits']) as CryptoKeyPair
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16))
  const ownKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer)
  // The Workers types call this field `$public`; the runtime reads the standard name.
  const exchange = { name: 'ECDH', public: await crypto.subtle.importKey('raw', browserKey, curve, false, []) } as unknown as SubtleCryptoDeriveKeyAlgorithm
  const shared = new Uint8Array(await crypto.subtle.deriveBits(exchange, pair.privateKey, 256))
  const input = await hkdf(shared, fromBase64url(auth), join(bytes('WebPush: info\0'), browserKey, ownKey), 32)
  const key = await crypto.subtle.importKey('raw', await hkdf(input, salt, bytes('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt'])
  const iv = await hkdf(input, salt, bytes('Content-Encoding: nonce\0'), 12)
  // The trailing 2 marks the last record.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, join(payload, new Uint8Array([2]))))
  const size = new Uint8Array(4)
  new DataView(size.buffer).setUint32(0, RECORD_SIZE)
  return join(salt, size, new Uint8Array([ownKey.length]), ownKey, sealed)
}

async function hkdf(secret: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8))
}

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}
