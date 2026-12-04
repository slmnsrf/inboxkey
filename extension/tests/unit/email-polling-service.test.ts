/**
 * Unit Tests for EmailPollingService - mailboxId propagation
 */

import { describe, it, expect, vi } from 'vitest'

// Mock extraction-core before importing the service
vi.mock('@inboxkey/extraction-core', () => ({
  extractFromEmail: vi.fn((email: { subject?: string }, _ctx: unknown) => {
    // Extract a 6-digit code from subject if present (supports freshness-floor tests)
    const match = (email.subject || '').match(/\b(\d{6})\b/)
    const code = match ? match[1] : '123456'
    return {
      otps: [{ code, confidence: 0.95, charset: 'digits' }],
      links: [],
    }
  }),
  // Stub the extractor version constant the polling service stamps into
  // its seen-message keys. Real value lives in extraction-types.ts.
  EXTRACTOR_VERSION: '1',
}))

// Mock popup-config
vi.mock('@/lib/popup/popup-config', () => ({
  SCORE_POPUP: 0.6,
}))

import { EmailPollingService } from '../../src/lib/services/email-polling-service'
import type { ProviderAdapter } from '../../src/lib/services/email-polling-service'
import { SeenMessageStore } from '../../src/lib/services/seen-message-store'
import { extractFromEmail } from '@inboxkey/extraction-core'

describe('mailboxId propagation', () => {
  it('should skip adapters without mailboxId and log warning', async () => {
    const adapterWithoutMailboxId = {
      id: 'imap-bridge' as const,
      // mailboxId intentionally omitted
      listRecent: vi.fn().mockResolvedValue([]),
    }
    const adapterWithMailboxId: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-123',
      listRecent: vi.fn().mockResolvedValue([]),
    }

    const service = new EmailPollingService([adapterWithoutMailboxId as any, adapterWithMailboxId])
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await service.pollOnce()

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('skipping adapter without mailboxId')
    )
    expect(adapterWithoutMailboxId.listRecent).not.toHaveBeenCalled()
    expect(adapterWithMailboxId.listRecent).toHaveBeenCalled()

    warnSpy.mockRestore()
  })

  it('should set mailboxId on all CandidateRecords', async () => {
    const adapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-456',
      listRecent: vi.fn().mockResolvedValue([{
        id: 'msg-1',
        provider: 'imap-bridge',
        mailboxId: 'mbx-456',
        subject: 'Your code is 123456',
        from: 'noreply@example.com',
        receivedEpochMs: Date.now(),
        text: 'Your verification code is 123456',
      }]),
    }

    const service = new EmailPollingService([adapter])
    const { candidates } = await service.pollOnce()

    expect(candidates.length).toBeGreaterThan(0)
    for (const r of candidates) {
      expect(r.mailboxId).toBe('mbx-456')
    }
  })
})

describe('freshness floor', () => {
  it('should filter out messages older than the time window', async () => {
    const now = Date.now()
    const adapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-1',
      listRecent: vi.fn().mockResolvedValue([
        {
          id: 'fresh-msg',
          provider: 'imap-bridge',
          mailboxId: 'mbx-1',
          subject: 'Your code is 111222',
          from: 'noreply@test.com',
          receivedEpochMs: now - 2 * 60 * 1000, // 2 min ago (within 10-min window)
          text: 'Your verification code is 111222',
        },
        {
          id: 'stale-msg',
          provider: 'imap-bridge',
          mailboxId: 'mbx-1',
          subject: 'Your code is 333444',
          from: 'noreply@test.com',
          receivedEpochMs: now - 60 * 60 * 1000, // 60 min ago (outside window)
          text: 'Your verification code is 333444',
        },
      ]),
    }

    const service = new EmailPollingService([adapter])
    const { candidates } = await service.pollOnce({}, { timeWindowMin: 10 })

    const codes = candidates.map(r => r.code?.value).filter(Boolean)
    expect(codes).toContain('111222')
    expect(codes).not.toContain('333444')
  })
})

describe('per-adapter result tracking', () => {
  it('should return adapterResults with success/failure per mailbox', async () => {
    const goodAdapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-good',
      listRecent: vi.fn().mockResolvedValue([]),
    }
    const badAdapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-bad',
      listRecent: vi.fn().mockRejectedValue(new Error('Network error')),
    }

    const service = new EmailPollingService([goodAdapter, badAdapter])
    const result = await service.pollOnce()

    expect(result.adapterResults).toBeDefined()
    expect(result.adapterResults).toHaveLength(2)

    const good = result.adapterResults.find(r => r.mailboxId === 'mbx-good')
    expect(good?.success).toBe(true)

    const bad = result.adapterResults.find(r => r.mailboxId === 'mbx-bad')
    expect(bad?.success).toBe(false)
    expect(bad?.error).toContain('Network error')
  })
})

describe('IMAP adapter error propagation (Finding #3)', () => {
  it('should mark adapter as failed when listRecent throws (not silent success)', async () => {
    const imapAdapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-imap',
      listRecent: vi.fn().mockRejectedValue(new Error('IMAP auth failed')),
    }
    const gmailAdapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-gmail',
      listRecent: vi.fn().mockResolvedValue([]),
    }

    const service = new EmailPollingService([imapAdapter, gmailAdapter])
    const result = await service.pollOnce()

    const imapResult = result.adapterResults.find(r => r.mailboxId === 'mbx-imap')
    expect(imapResult?.success).toBe(false)
    expect(imapResult?.error).toContain('IMAP auth failed')

    const gmailResult = result.adapterResults.find(r => r.mailboxId === 'mbx-gmail')
    expect(gmailResult?.success).toBe(true)
  })
})

describe('duplicate suppression persistence', () => {
  it('should not re-process messages seen by a previous EmailPollingService instance', async () => {
    // Use real in-memory storage (not overridden mock) so the store actually persists
    const store = new SeenMessageStore()
    const email = {
      id: 'msg-dup-1',
      provider: 'imap-bridge' as const,
      mailboxId: 'mbx-1',
      subject: 'Your code is 999888',
      from: 'noreply@test.com',
      receivedEpochMs: Date.now(),
      text: 'Your verification code is 999888',
    }
    const adapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-1',
      listRecent: vi.fn().mockResolvedValue([email]),
    }

    // First poll - message should be processed
    const service1 = new EmailPollingService([adapter], store)
    const { candidates: candidates1 } = await service1.pollOnce()
    expect(candidates1.length).toBeGreaterThan(0)

    // Second poll with a NEW EmailPollingService instance but the SAME store
    const service2 = new EmailPollingService([adapter], store)
    const { candidates: candidates2 } = await service2.pollOnce()
    // Message was already seen - must not appear again
    expect(candidates2.length).toBe(0)
  })
})

describe('code and link on the same record', () => {
  const makeAdapter = (id: string): ProviderAdapter => ({
    id: 'imap-bridge',
    mailboxId: 'mbx-both',
    listRecent: vi.fn().mockResolvedValue([{
      id,
      provider: 'imap-bridge',
      mailboxId: 'mbx-both',
      subject: 'Sign in to Acme',
      from: 'noreply@example.com',
      receivedEpochMs: Date.now(),
      text: 'Use the button or enter the code.',
    }]),
  })

  it('keeps the code when the link scores higher', async () => {
    vi.mocked(extractFromEmail).mockReturnValueOnce({
      otps: [{ code: '482913', confidence: 0.8, charset: 'digits' }],
      links: [{ href: 'https://app.example.com/auth?token=abc', domain: 'app.example.com', score: 0.95, reasons: [] }],
    } as any)

    const service = new EmailPollingService([makeAdapter('msg-both-1')])
    const { candidates } = await service.pollOnce()

    expect(candidates).toHaveLength(1)
    expect(candidates[0].code).toEqual({ value: '482913', kind: 'digits', score: 0.8 })
    expect(candidates[0].link).toEqual({
      href: 'https://app.example.com/auth?token=abc',
      domain: 'app.example.com',
      score: 0.95,
    })
    expect(candidates[0].score).toBe(0.95)
  })

  it('keeps the link when the code scores higher', async () => {
    vi.mocked(extractFromEmail).mockReturnValueOnce({
      otps: [{ code: '482913', confidence: 0.95, charset: 'digits' }],
      links: [{ href: 'https://app.example.com/auth?token=abc', domain: 'app.example.com', score: 0.7, reasons: [] }],
    } as any)

    const service = new EmailPollingService([makeAdapter('msg-both-2')])
    const { candidates } = await service.pollOnce()

    expect(candidates[0].code?.value).toBe('482913')
    expect(candidates[0].link?.href).toBe('https://app.example.com/auth?token=abc')
  })

  it('omits the side that is below the minimum score', async () => {
    vi.mocked(extractFromEmail).mockReturnValueOnce({
      otps: [{ code: '482913', confidence: 0.3, charset: 'digits' }],
      links: [{ href: 'https://app.example.com/auth?token=abc', domain: 'app.example.com', score: 0.9, reasons: [] }],
    } as any)

    const linkOnly = await new EmailPollingService([makeAdapter('msg-both-3')]).pollOnce()
    expect(linkOnly.candidates[0].code).toBeUndefined()
    expect(linkOnly.candidates[0].link?.score).toBe(0.9)

    vi.mocked(extractFromEmail).mockReturnValueOnce({
      otps: [{ code: '482913', confidence: 0.9, charset: 'digits' }],
      links: [{ href: 'https://app.example.com/auth?token=abc', domain: 'app.example.com', score: 0.2, reasons: [] }],
    } as any)

    const codeOnly = await new EmailPollingService([makeAdapter('msg-both-4')]).pollOnce()
    expect(codeOnly.candidates[0].code?.value).toBe('482913')
    expect(codeOnly.candidates[0].link).toBeUndefined()
  })
})

describe('caller-supplied seen store', () => {
  it('accepts any store with the hasSeen/add shape and keeps scopes independent', async () => {
    const email = {
      id: 'msg-scope-1',
      provider: 'imap-bridge' as const,
      mailboxId: 'mbx-1',
      subject: 'Your code is 555666',
      from: 'noreply@example.com',
      receivedEpochMs: Date.now(),
      text: 'Your verification code is 555666',
    }
    const adapter: ProviderAdapter = {
      id: 'imap-bridge',
      mailboxId: 'mbx-1',
      listRecent: vi.fn().mockResolvedValue([email]),
    }
    const makeScope = () => {
      const seen = new Set<string>()
      return {
        hasSeen: async (key: string) => seen.has(key),
        add: async (key: string) => { seen.add(key) },
      }
    }
    const scopeA = makeScope()
    const scopeB = makeScope()

    const first = await new EmailPollingService([adapter], scopeA).pollOnce()
    expect(first.candidates).toHaveLength(1)

    // Same scope: the message is not extracted twice.
    const again = await new EmailPollingService([adapter], scopeA).pollOnce()
    expect(again.candidates).toHaveLength(0)

    // A different scope has not seen it and still receives the candidate.
    const other = await new EmailPollingService([adapter], scopeB).pollOnce()
    expect(other.candidates).toHaveLength(1)
    expect(other.candidates[0].code?.value).toBe('555666')
  })
})
