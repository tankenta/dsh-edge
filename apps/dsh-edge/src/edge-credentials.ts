/** Upstream credential provider over Cloudflare Worker secrets and Durable Object storage. */

import type { Context } from '@deepseek-ai/cordis'
import CredentialProvider, {
  credentialRef,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'

export const EDGE_DEEPSEEK_API_KEY_REF = credentialRef('DEEPSEEK_API_KEY')

export const EDGE_DEEPINFRA_API_KEY_REF = credentialRef('DEEPINFRA_API_KEY')

/** The only origin DeepInfra's key may be sent to. */
const DEEPINFRA_ORIGIN = 'https://api.deepinfra.com'

/**
 * Refuse a settings section that would send the DeepInfra key anywhere but to
 * DeepInfra. That key may be a Worker secret, and the credential seam hands a
 * value to whichever section names it, so every section that pairs a key name
 * with an endpoint must pass this check before it is used.
 * @param name - the key name the section uses; any other name passes.
 * @param baseURL - the endpoint that would receive the key; an absent one is refused.
 */
export function requireDeepInfraEndpoint(name: unknown, baseURL: unknown): void {
  if (name !== EDGE_DEEPINFRA_API_KEY_REF) return
  if (typeof baseURL === 'string' && URL.canParse(baseURL) && new URL(baseURL).origin === DEEPINFRA_ORIGIN) return
  throw new Error(`The credential "${EDGE_DEEPINFRA_API_KEY_REF}" may only be sent to ${DEEPINFRA_ORIGIN}; use that Base URL or another key name.`)
}

const CREDENTIAL_STORAGE_KEY_PREFIX = 'dsh-edge:credential:'

export interface EdgeCredentialProviderConfig {
  /** Durable Object storage for runtime-writable credentials. */
  storage: DurableObjectStorage
  /** Read the current deployment secret as an immutable fallback. */
  readDeepSeekApiKey(): string | undefined
  /** Read the current DeepInfra deployment secret, which wins over a stored key. */
  readDeepInfraApiKey?(): string | undefined
}

/**
 * Resolve credentials from Durable Object storage and two Worker secrets.
 * DeepSeek's secret is a fallback below the stored key. DeepInfra's wins over
 * it, so setting the secret retires a key entered earlier on the Models page.
 */
export class EdgeCredentialProvider extends CredentialProvider {
  private readonly storage: DurableObjectStorage

  constructor(
    ctx: Context,
    private readonly config: EdgeCredentialProviderConfig,
  ) {
    super(ctx)
    this.storage = config.storage
  }

  /** Resolve one credential: the DeepInfra secret, then DO storage, then the DeepSeek secret. */
  override async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const secret = this.deepInfraSecret(ref)
    if (secret !== undefined) return { value: secret, source: 'worker-secret' }
    const stored = await this.storage.get<string>(storageKey(ref))
    if (typeof stored === 'string' && stored.trim().length > 0) {
      return { value: stored.trim(), source: 'do-storage' }
    }
    if (ref === EDGE_DEEPSEEK_API_KEY_REF) {
      const value = this.config.readDeepSeekApiKey()?.trim()
      if (value !== undefined && value.length > 0) {
        return { value, source: 'worker-secret' }
      }
    }
    return undefined
  }

  /** Describe a credential without exposing its value. */
  override async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const resolved = await this.resolve(ref)
    return {
      configured: resolved !== undefined,
      ...resolved === undefined ? {} : { source: resolved.source },
      writable: this.deepInfraSecret(ref) === undefined,
    }
  }

  /**
   * Store a credential in Durable Object storage, then announce it as
   * upstream's providers do, so open Web pages refresh what depends on it.
   */
  override async set(ref: CredentialRef, value: string): Promise<void> {
    if (value.trim().length === 0) {
      throw new Error('Credential value must not be empty.')
    }
    if (this.deepInfraSecret(ref) !== undefined) {
      throw new Error(`${ref} is set as a Worker secret, which is used instead of a key entered here; change the secret.`)
    }
    await this.storage.put(storageKey(ref), value)
    this.notifyUpdated(ref)
  }

  /** Remove a stored credential; only a removal that changed storage is announced. */
  override async unset(ref: CredentialRef): Promise<void> {
    if (await this.storage.delete(storageKey(ref))) this.notifyUpdated(ref)
  }

  /** The non-blank DeepInfra Worker secret, when `ref` names it. */
  private deepInfraSecret(ref: CredentialRef): string | undefined {
    if (ref !== EDGE_DEEPINFRA_API_KEY_REF) return undefined
    const value = this.config.readDeepInfraApiKey?.()?.trim()
    return value === undefined || value.length === 0 ? undefined : value
  }

  /** Edge currently exposes deployment-secret references, not provider-owned authorization records. */
  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return Promise.resolve(undefined)
  }

  /** Report the unsupported record space without exposing or inventing storage. */
  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return Promise.resolve({ configured: false, writable: false })
  }

  /** No provider-owned authorization records exist in this deployment. */
  override listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return Promise.resolve([])
  }

  /** Record creation and token refresh require a dedicated Edge record store. */
  override modifyRecord(
    _key: CredentialKey,
    _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return Promise.reject(new Error(
      'dsh-edge credential records are unavailable; this deployment supports Worker-secret references only.',
    ))
  }

  /** Deleting an absent record is the required no-op. */
  override deleteRecord(_key: CredentialKey): Promise<void> {
    return Promise.resolve()
  }
}

function storageKey(ref: CredentialRef): string {
  return CREDENTIAL_STORAGE_KEY_PREFIX + ref
}

export default EdgeCredentialProvider
