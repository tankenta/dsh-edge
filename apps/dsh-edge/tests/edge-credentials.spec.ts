import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it } from 'vitest'
import EdgeCredentialProvider, {
  EDGE_DEEPINFRA_API_KEY_REF,
  EDGE_DEEPSEEK_API_KEY_REF,
  requireDeepInfraEndpoint,
} from '../src/edge-credentials.ts'

function createMockStorage(): DurableObjectStorage {
  const store = new Map<string, unknown>()
  return {
    get: (key: string) => Promise.resolve(store.get(key)),
    put: (key: string, value: unknown) => { store.set(key, value); return Promise.resolve() },
    delete: (key: string) => Promise.resolve(store.delete(key)),
  } as unknown as DurableObjectStorage
}

describe('dsh-edge credential provider', () => {
  it('resolves from worker env when DO storage is empty', async () => {
    const ctx = new Context()
    let apiKey: string | undefined = 'first-key'
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => apiKey }).await()
    try {
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'first-key',
        source: 'worker-secret',
      })
      expect(await ctx.credentials.describe(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        configured: true,
        source: 'worker-secret',
        writable: true,
      })

      apiKey = 'rotated-key'
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'rotated-key',
        source: 'worker-secret',
      })

      apiKey = '  padded-key  '
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'padded-key',
        source: 'worker-secret',
      })

      apiKey = '   '
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toBeUndefined()
      expect(await ctx.credentials.describe(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        configured: false,
        writable: true,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolves unknown refs from DO storage only', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'env-key' }).await()
    try {
      const otherRef = credentialRef('OTHER_KEY')
      expect(await ctx.credentials.resolve(otherRef)).toBeUndefined()

      await ctx.credentials.set(otherRef, 'stored-other')
      expect(await ctx.credentials.resolve(otherRef)).toEqual({
        value: 'stored-other',
        source: 'do-storage',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('prefers DO storage over worker env when both exist', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'env-key' }).await()
    try {
      await ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, 'do-key')
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'do-key',
        source: 'do-storage',
      })
      expect(await ctx.credentials.describe(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        configured: true,
        source: 'do-storage',
        writable: true,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('falls back to worker env after DO storage value is unset', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'env-key' }).await()
    try {
      await ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, 'do-key')
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'do-key',
        source: 'do-storage',
      })

      await ctx.credentials.unset(EDGE_DEEPSEEK_API_KEY_REF)
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'env-key',
        source: 'worker-secret',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('announces each committed write as credentials/reference-updated', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    const updated: string[] = []
    ctx.on('credentials/reference-updated', ref => { updated.push(ref) })
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'env-key' }).await()
    try {
      await ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, 'do-key')
      await ctx.credentials.unset(EDGE_DEEPSEEK_API_KEY_REF)
      // Removing a key that is not stored changes nothing, so nothing is announced.
      await ctx.credentials.unset(EDGE_DEEPSEEK_API_KEY_REF)
      // A refused write is not announced either.
      await expect(ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, ' ')).rejects.toThrow(/empty/u)
      expect(updated).toEqual(['DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects set with empty value', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => undefined }).await()
    try {
      await expect(ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, ''))
        .rejects.toThrow(/empty/u)
      await expect(ctx.credentials.set(EDGE_DEEPSEEK_API_KEY_REF, '   '))
        .rejects.toThrow(/empty/u)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('describes unconfigured when neither DO nor env has a value', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => undefined }).await()
    try {
      expect(await ctx.credentials.describe(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        configured: false,
        writable: true,
      })
      expect(await ctx.credentials.describe(credentialRef('OTHER_KEY'))).toEqual({
        configured: false,
        writable: true,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('treats stored empty string as absent', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    await storage.put('dsh-edge:credential:DEEPSEEK_API_KEY', '  ')
    await ctx.plugin(EdgeCredentialProvider, { storage, readDeepSeekApiKey: () => 'env-key' }).await()
    try {
      expect(await ctx.credentials.resolve(EDGE_DEEPSEEK_API_KEY_REF)).toEqual({
        value: 'env-key',
        source: 'worker-secret',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the DeepInfra secret instead of a key stored earlier', async () => {
    const ctx = new Context()
    const storage = createMockStorage()
    let secret: string | undefined
    await ctx.plugin(EdgeCredentialProvider, {
      storage,
      readDeepSeekApiKey: () => 'deepseek-env-key',
      readDeepInfraApiKey: () => secret,
    }).await()
    try {
      const ref = EDGE_DEEPINFRA_API_KEY_REF
      expect(await ctx.credentials.resolve(ref)).toBeUndefined()
      await ctx.credentials.set(ref, 'page-key')
      for (const blank of [undefined, '  ']) {
        secret = blank
        expect(await ctx.credentials.resolve(ref)).toEqual({ value: 'page-key', source: 'do-storage' })
        expect(await ctx.credentials.describe(ref)).toEqual({ configured: true, source: 'do-storage', writable: true })
      }

      secret = ' env-key '
      expect(await ctx.credentials.resolve(ref)).toEqual({ value: 'env-key', source: 'worker-secret' })
      expect(await ctx.credentials.describe(ref)).toEqual({ configured: true, source: 'worker-secret', writable: false })
      // A key that would not be used is refused instead of silently stored.
      await expect(ctx.credentials.set(ref, 'new-page-key')).rejects.toThrow('set as a Worker secret')
      expect(await ctx.credentials.resolve(credentialRef('OTHER_KEY'))).toBeUndefined()

      await ctx.credentials.unset(ref)
      secret = undefined
      expect(await ctx.credentials.resolve(ref)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('lets the DeepInfra key go only to DeepInfra', () => {
    for (const url of ['https://api.deepinfra.com/v1/openai', 'https://API.deepinfra.com:443/anthropic']) {
      expect(() => { requireDeepInfraEndpoint('DEEPINFRA_API_KEY', url) }, url).not.toThrow()
    }
    for (const url of [
      undefined, '', 'not a url',
      'http://api.deepinfra.com/v1/openai',
      'https://api.deepinfra.com:8443/v1/openai',
      'https://api.deepinfra.com.example.com/v1',
      'https://api.deepinfra.com@example.com/v1',
      'https://example.com/https://api.deepinfra.com',
    ]) {
      expect(() => { requireDeepInfraEndpoint('DEEPINFRA_API_KEY', url) }, String(url)).toThrow('may only be sent to')
    }
    expect(() => { requireDeepInfraEndpoint('OPENROUTER_API_KEY', 'https://openrouter.ai/api/v1') }).not.toThrow()
  })
})
