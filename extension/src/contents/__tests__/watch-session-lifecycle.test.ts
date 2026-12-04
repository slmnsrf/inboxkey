/**
 * WatchSession lifecycle tests.
 *
 * Covers the paths where a session ends without filling a field:
 * stop during start-up, unexpected port loss, user dismissal, manual
 * mode, a site that was disabled mid-session, and the fallbacks that
 * must never leave the field indicator in its "listening" state.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/utils/blacklist', () => ({
  isBlacklisted: vi.fn(async () => false),
  addBlacklistedUrl: vi.fn(async () => ({ success: true })),
}))

vi.mock('@/lib/utils/domain', () => ({
  extractDomain: vi.fn(() => 'example.com'),
  isDomainEnabled: vi.fn(async () => true),
}))

vi.mock('@/lib/storage/storage-factory', () => ({
  StorageFactory: { create: vi.fn() },
}))

vi.mock('@/lib/detection/email-context-guard', () => ({
  hasEmailContext: vi.fn(() => true),
}))

vi.mock('@/lib/detection/split-input-detector', () => ({
  detectSplitInputGroup: vi.fn(() => null),
}))

vi.mock('../notification', () => ({
  showNotification: vi.fn(),
}))

vi.mock('../session-chip', () => ({
  showSessionChip: vi.fn(),
}))

vi.mock('../autofill', () => ({
  findAndClickSubmitButton: vi.fn(async () => false),
}))

import {
  WatchSession,
  startWatch,
  getActiveWatch,
  stopActiveWatch,
} from '../watch-session'
import type { DetectionResult } from '@/lib/types'
import { isBlacklisted, addBlacklistedUrl } from '@/lib/utils/blacklist'
import { isDomainEnabled } from '@/lib/utils/domain'
import { StorageFactory } from '@/lib/storage/storage-factory'
import { showNotification } from '../notification'
import { showSessionChip } from '../session-chip'

interface MockPort {
  name: string
  postMessage: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  onMessage: {
    addListener: (fn: (msg: unknown) => void) => void
    removeListener: (fn: (msg: unknown) => void) => void
  }
  onDisconnect: {
    addListener: (fn: () => void) => void
    removeListener: (fn: () => void) => void
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const flush = async (rounds = 10): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

describe('WatchSession lifecycle', () => {
  let port: MockPort
  let chip: { update: ReturnType<typeof vi.fn>; hide: ReturnType<typeof vi.fn> }
  const messageListeners: Array<(msg: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []
  const connectMock = () => chrome.runtime.connect as unknown as ReturnType<typeof vi.fn>
  const sendMessageMock = () => chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>

  const storage = {
    getSettings: vi.fn(async () => ({ sessionTimeoutSeconds: 20 })),
    getMailboxes: vi.fn(async () => [
      { id: 'mb-default', providerId: 'gmail', email: 'test@example.com' },
    ]),
  }

  beforeEach(() => {
    document.body.innerHTML = ''
    messageListeners.length = 0
    disconnectListeners.length = 0

    port = {
      name: 'watch-session',
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: {
        addListener: (fn) => {
          messageListeners.push(fn)
        },
        removeListener: (fn) => {
          const index = messageListeners.indexOf(fn)
          if (index >= 0) messageListeners.splice(index, 1)
        },
      },
      onDisconnect: {
        addListener: (fn) => {
          disconnectListeners.push(fn)
        },
        removeListener: (fn) => {
          const index = disconnectListeners.indexOf(fn)
          if (index >= 0) disconnectListeners.splice(index, 1)
        },
      },
    }

    chip = { update: vi.fn(), hide: vi.fn() }

    connectMock().mockReset()
    connectMock().mockReturnValue(port)
    sendMessageMock().mockReset()
    sendMessageMock().mockResolvedValue(undefined)

    vi.mocked(isBlacklisted).mockReset()
    vi.mocked(isBlacklisted).mockResolvedValue(false)
    vi.mocked(isDomainEnabled).mockReset()
    vi.mocked(isDomainEnabled).mockResolvedValue(true)
    vi.mocked(StorageFactory.create).mockReset()
    vi.mocked(StorageFactory.create).mockResolvedValue(storage as never)
    vi.mocked(showSessionChip).mockReset()
    vi.mocked(showSessionChip).mockResolvedValue(chip)

    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      writable: true,
      configurable: true,
    })
  })

  afterEach(async () => {
    stopActiveWatch()
    await chrome.storage.local.clear()
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  const createField = (): HTMLInputElement => {
    const field = document.createElement('input')
    document.body.appendChild(field)
    return field
  }

  const detectionFor = (
    field: HTMLInputElement,
    extra: Partial<DetectionResult> = {}
  ): DetectionResult => ({
    field,
    confidence: 95,
    tier: 1,
    signals: ['test'],
    executionTime: 0.5,
    ...extra,
  })

  const emit = async (msg: unknown): Promise<void> => {
    await Promise.all([...messageListeners].map((listener) => listener(msg)))
    await flush()
  }

  const emitDisconnect = (): void => {
    ;[...disconnectListeners].forEach((listener) => listener())
  }

  const codeFound = (code = '123456') => ({
    type: 'SESSION_CODE_FOUND',
    code: { code, source: 'UnitTest', timestamp: Date.now() },
  })

  const sentMessageTypes = (): unknown[] =>
    sendMessageMock().mock.calls.map((call) => (call[0] as { type?: unknown })?.type)

  const badgeStates = (): unknown[] =>
    sendMessageMock()
      .mock.calls.map((call) => call[0] as { type?: unknown; state?: unknown })
      .filter((msg) => msg?.type === 'UPDATE_BADGE')
      .map((msg) => msg.state)

  // ─── Stop during start-up ────────────────────────────────────────────────

  describe('stop while the session is still starting', () => {
    it('does not open a port when stopped during the blacklist check', async () => {
      const gate = deferred<boolean>()
      vi.mocked(isBlacklisted).mockReturnValueOnce(gate.promise)
      const onVetoed = vi.fn()

      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onVetoed,
      })
      const starting = session.start()
      session.stop()
      gate.resolve(true)
      await starting

      expect(chrome.runtime.connect).not.toHaveBeenCalled()
      // The owner asked for the stop, so it must not be called back.
      expect(onVetoed).not.toHaveBeenCalled()
    })

    it('does not open a port when stopped while mailboxes are loading', async () => {
      const gate = deferred<typeof storage>()
      vi.mocked(StorageFactory.create).mockReturnValueOnce(gate.promise as never)

      const field = createField()
      const session = new WatchSession(field, detectionFor(field), { onCodeFound: vi.fn() })
      const starting = session.start()
      await flush(2)
      session.stop()
      gate.resolve(storage)
      await starting

      expect(chrome.runtime.connect).not.toHaveBeenCalled()
    })

    it('never posts START_SESSION when stopped while settings are loading', async () => {
      const gate = deferred<typeof storage>()
      vi.mocked(StorageFactory.create)
        .mockResolvedValueOnce(storage as never)
        .mockReturnValueOnce(gate.promise as never)

      const field = createField()
      const session = new WatchSession(field, detectionFor(field), { onCodeFound: vi.fn() })
      const starting = session.start()
      await flush(3)
      expect(chrome.runtime.connect).toHaveBeenCalledTimes(1)

      session.stop()
      gate.resolve(storage)
      await starting

      expect(port.disconnect).toHaveBeenCalledTimes(1)
      expect(port.postMessage).not.toHaveBeenCalled()
    })

    it('releases the active watch when stopped before the port exists', async () => {
      const gate = deferred<boolean>()
      vi.mocked(isBlacklisted).mockReturnValueOnce(gate.promise)

      const field = createField()
      startWatch(field, detectionFor(field), { onCodeFound: vi.fn() })
      stopActiveWatch()
      gate.resolve(false)
      await flush()

      expect(getActiveWatch()).toBeNull()
      expect(chrome.runtime.connect).not.toHaveBeenCalled()
    })

    it('opens only one port when start() is called twice before it settles', async () => {
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), { onCodeFound: vi.fn() })
      await Promise.all([session.start(), session.start()])

      expect(chrome.runtime.connect).toHaveBeenCalledTimes(1)
    })

    it('finishes cleanup even when the port is already closed', async () => {
      const field = createField()
      const session = startWatch(field, detectionFor(field), { onCodeFound: vi.fn() })
      await flush()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-closed' } })

      port.postMessage.mockImplementation(() => {
        throw new Error('Attempting to use a disconnected port object')
      })

      expect(() => session.stop()).not.toThrow()
      expect(port.disconnect).toHaveBeenCalled()
      expect(getActiveWatch()).toBeNull()
      expect(chip.hide).toHaveBeenCalledTimes(1)
    })

    it('hides a field indicator that finishes loading after the session was stopped', async () => {
      const chipGate = deferred<typeof chip>()
      vi.mocked(showSessionChip).mockReturnValueOnce(chipGate.promise)
      const onSessionStarted = vi.fn()

      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onSessionStarted,
      })
      await session.start()

      const started = emit({ type: 'SESSION_STARTED', session: { id: 's-late-chip' } })
      await flush(3)
      session.stop()
      chipGate.resolve(chip)
      await started

      expect(chip.hide).toHaveBeenCalledTimes(1)
      expect(onSessionStarted).not.toHaveBeenCalled()
    })
  })

  // ─── Port loss and replacement ───────────────────────────────────────────

  describe('port loss and replacement', () => {
    it('reports an unexpected disconnect as a cancellation', async () => {
      const onCanceled = vi.fn()
      const field = createField()
      const session = startWatch(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onCanceled,
      })
      await flush()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-lost' } })

      emitDisconnect()

      expect(onCanceled).toHaveBeenCalledTimes(1)
      expect(session.isActive()).toBe(false)
      expect(getActiveWatch()).toBeNull()
      expect(chip.hide).toHaveBeenCalledTimes(1)
    })

    it('does not report a cancellation once the session has completed', async () => {
      const onCanceled = vi.fn()
      const onTimeout = vi.fn()
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onCanceled,
        onTimeout,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-done' } })
      await emit({ type: 'SESSION_TIMED_OUT', sessionId: 's-done' })

      emitDisconnect()

      expect(onTimeout).toHaveBeenCalledTimes(1)
      expect(onCanceled).not.toHaveBeenCalled()
    })

    it('does not call the owner back when stop() ends the session', async () => {
      const callbacks = {
        onCodeFound: vi.fn(),
        onCanceled: vi.fn(),
        onVetoed: vi.fn(),
        onTimeout: vi.fn(),
        onCodeHandled: vi.fn(),
      }
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), callbacks)
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-stopped' } })

      session.stop()
      emitDisconnect()

      expect(callbacks.onCanceled).not.toHaveBeenCalled()
      expect(callbacks.onVetoed).not.toHaveBeenCalled()
      expect(callbacks.onTimeout).not.toHaveBeenCalled()
      expect(callbacks.onCodeHandled).not.toHaveBeenCalled()
    })

    it('does not call the replaced session owner when another field takes over', async () => {
      vi.useFakeTimers()
      const first = { onCodeFound: vi.fn(), onCanceled: vi.fn(), onVetoed: vi.fn() }
      const fieldA = createField()
      const fieldB = createField()

      const sessionA = startWatch(fieldA, detectionFor(fieldA), first)
      await vi.advanceTimersByTimeAsync(0)
      expect(getActiveWatch()).toBe(sessionA)

      // Step past the one-session-per-second creation limit.
      vi.advanceTimersByTime(1100)
      const sessionB = startWatch(fieldB, detectionFor(fieldB), { onCodeFound: vi.fn() })
      await vi.advanceTimersByTimeAsync(0)

      expect(getActiveWatch()).toBe(sessionB)
      expect(first.onCanceled).not.toHaveBeenCalled()
      expect(first.onVetoed).not.toHaveBeenCalled()
    })
  })

  // ─── Dismissal ───────────────────────────────────────────────────────────

  describe('dismissal from the field indicator', () => {
    it('ends the session and releases the owner without blacklisting the page', async () => {
      const onCanceled = vi.fn()
      const field = createField()
      startWatch(field, detectionFor(field), { onCodeFound: vi.fn(), onCanceled })
      await flush()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-dismiss' } })

      const options = vi.mocked(showSessionChip).mock.calls[0][2]
      const setSpy = chrome.storage.local.set as unknown as ReturnType<typeof vi.fn>
      setSpy.mockClear()
      await options?.onClose?.()

      expect(addBlacklistedUrl).not.toHaveBeenCalled()
      expect(setSpy).not.toHaveBeenCalled()
      expect(port.postMessage).toHaveBeenCalledWith({ type: 'STOP_SESSION' })
      expect(port.disconnect).toHaveBeenCalled()
      expect(chip.hide).toHaveBeenCalled()
      expect(onCanceled).toHaveBeenCalledTimes(1)
      expect(getActiveWatch()).toBeNull()
    })

    it('ignores a dismissal that arrives after the session completed', async () => {
      const onCanceled = vi.fn()
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onCanceled,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-late-dismiss' } })
      const options = vi.mocked(showSessionChip).mock.calls[0][2]
      await emit({ type: 'SESSION_TIMED_OUT', sessionId: 's-late-dismiss' })

      await options?.onClose?.()

      expect(onCanceled).not.toHaveBeenCalled()
    })
  })

  // ─── Manual mode ─────────────────────────────────────────────────────────

  describe('manual mode when the code arrives', () => {
    it('does nothing on the page and hides the field indicator', async () => {
      const onAutofill = vi.fn(async () => true)
      const onCodeHandled = vi.fn()
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill,
        onCodeHandled,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-manual' } })

      await chrome.storage.local.set({ settings: { automationLevel: 'manual' } })
      await emit(codeFound())

      expect(onAutofill).not.toHaveBeenCalled()
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
      expect(showNotification).not.toHaveBeenCalled()
      expect(sentMessageTypes()).not.toContain('SHOW_CODE_NOTIFICATION')
      expect(chip.hide).toHaveBeenCalledTimes(1)
      expect(chip.update).not.toHaveBeenCalled()
      // The owner still gets to release the field.
      expect(onCodeHandled).toHaveBeenCalledTimes(1)
      expect(badgeStates().at(-1)).toBe('clear')
    })

    it('does not create a field indicator for a session that had none', async () => {
      const field = createField()
      const session = new WatchSession(
        field,
        detectionFor(field, { channelEvidence: 'unknown' }),
        { onCodeFound: vi.fn(), onAutofill: vi.fn(async () => true) }
      )
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-manual-lazy' } })
      expect(showSessionChip).not.toHaveBeenCalled()

      await chrome.storage.local.set({ settings: { automationLevel: 'manual' } })
      await emit(codeFound())

      expect(showSessionChip).not.toHaveBeenCalled()
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
    })
  })

  // ─── Site disabled mid-session ───────────────────────────────────────────

  describe('site disabled while the session was running', () => {
    it('skips every output when the site is disabled before the code arrives', async () => {
      const onAutofill = vi.fn(async () => true)
      const field = createField()
      const session = new WatchSession(
        field,
        detectionFor(field, { channelEvidence: 'unknown' }),
        { onCodeFound: vi.fn(), onAutofill }
      )
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-disabled' } })

      vi.mocked(isDomainEnabled).mockResolvedValue(false)
      await chrome.storage.local.set({ settings: { automationLevel: 'clipboard' } })
      await emit(codeFound())

      expect(showSessionChip).not.toHaveBeenCalled()
      expect(onAutofill).not.toHaveBeenCalled()
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
      expect(showNotification).not.toHaveBeenCalled()
      expect(sentMessageTypes()).not.toContain('SHOW_CODE_NOTIFICATION')
    })

    it('skips clipboard, toast and system notification when autofill reports the site as disabled', async () => {
      const onAutofill = vi.fn(async () => 'disabled' as const)
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-disabled-race' } })
      await emit(codeFound())

      expect(onAutofill).toHaveBeenCalledTimes(1)
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
      expect(showNotification).not.toHaveBeenCalled()
      expect(sentMessageTypes()).not.toContain('SHOW_CODE_NOTIFICATION')
      expect(chip.hide).toHaveBeenCalledTimes(1)
      expect(chip.update).not.toHaveBeenCalled()
    })
  })

  // ─── Field indicator never stuck on "listening" ──────────────────────────

  describe('field indicator after completion', () => {
    it('hides the indicator when the clipboard is unavailable', async () => {
      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'))
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill: vi.fn(async () => false),
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-no-clipboard' } })
      await emit(codeFound('482913'))

      expect(chip.update).not.toHaveBeenCalled()
      expect(chip.hide).toHaveBeenCalledTimes(1)
      expect(showNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'toast_code_manual_copy_title',
          message: 'toast_code_manual_copy_hint',
          type: 'info',
        })
      )
      expect(chrome.i18n.getMessage).toHaveBeenCalledWith('toast_code_manual_copy_title', '482913')
    })

    it('moves the indicator to "copied" when autofill throws', async () => {
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill: vi.fn(async () => {
          throw new Error('fill failed')
        }),
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-throw' } })
      await emit(codeFound())

      expect(chip.update).toHaveBeenCalledWith('copied')
      expect(chip.hide).not.toHaveBeenCalled()
      expect(badgeStates().at(-1)).toBe('clear')
    })

    it('hides the indicator when handling the code fails unexpectedly', async () => {
      const onCodeHandled = vi.fn()
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(() => {
          throw new Error('owner failed')
        }),
        onAutofill: vi.fn(async () => true),
        onCodeHandled,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-owner-throw' } })
      await emit(codeFound())

      expect(chip.hide).toHaveBeenCalledTimes(1)
      expect(onCodeHandled).toHaveBeenCalledTimes(1)
    })

    it('keeps the "filled" state visible after a successful fill', async () => {
      const field = createField()
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill: vi.fn(async () => true),
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-filled' } })
      await emit(codeFound())

      expect(chip.update).toHaveBeenCalledWith('filled')
      expect(chip.hide).not.toHaveBeenCalled()
      expect(badgeStates().at(-1)).toBe('success')
    })
  })

  // ─── Stopped while the code is being handled ─────────────────────────────

  describe('stop while a found code is being handled', () => {
    it('does not fill when stopped while the site setting is being read', async () => {
      const field = createField()
      const onAutofill = vi.fn(async () => true as const)
      const onCodeFound = vi.fn()
      const session = new WatchSession(field, detectionFor(field), { onCodeFound, onAutofill })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-stop-1' } })

      const gate = deferred<boolean>()
      vi.mocked(isDomainEnabled).mockReturnValueOnce(gate.promise)
      const handling = emit(codeFound())
      await flush(3)
      session.stop()
      gate.resolve(true)
      await handling
      await flush(3)

      expect(onAutofill).not.toHaveBeenCalled()
      expect(onCodeFound).not.toHaveBeenCalled()
      expect(vi.mocked(showNotification)).not.toHaveBeenCalled()
    })

    it('tells the fill routine that it was stopped', async () => {
      const field = createField()
      let isStopped: (() => boolean) | undefined
      const fill = deferred<boolean>()
      const onAutofill = vi.fn((_result: unknown, _field: unknown, stopped: () => boolean) => {
        isStopped = stopped
        return fill.promise
      })
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-stop-3' } })

      const handling = emit(codeFound())
      await flush(5)
      expect(isStopped?.()).toBe(false)
      session.stop()
      expect(isStopped?.()).toBe(true)
      fill.resolve(false)
      await handling
    })

    it('shows nothing when stopped while the clipboard is being written', async () => {
      const field = createField()
      const copy = deferred<void>()
      const writeText = vi.fn(() => copy.promise)
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      })
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill: vi.fn(async () => false),
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-stop-4' } })

      const handling = emit(codeFound())
      await flush(8)
      expect(writeText).toHaveBeenCalledTimes(1)
      session.stop()
      copy.resolve()
      await handling
      await flush(8)

      expect(vi.mocked(showNotification)).not.toHaveBeenCalled()
      expect(sentMessageTypes()).not.toContain('SHOW_CODE_NOTIFICATION')
    })

    it('does not copy or notify when stopped during the fill', async () => {
      const field = createField()
      const fill = deferred<boolean>()
      const onAutofill = vi.fn(() => fill.promise)
      const session = new WatchSession(field, detectionFor(field), {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()
      await emit({ type: 'SESSION_STARTED', session: { id: 's-stop-2' } })

      const handling = emit(codeFound())
      await flush(5)
      expect(onAutofill).toHaveBeenCalledTimes(1)
      session.stop()
      fill.resolve(false)
      await handling
      await flush(5)

      expect(vi.mocked(showNotification)).not.toHaveBeenCalled()
      expect(sentMessageTypes()).not.toContain('SHOW_CODE_NOTIFICATION')
    })
  })

  // ─── Extension reloaded under the page ───────────────────────────────────

  describe('extension context lost', () => {
    it('shows the localized reload toast once per page', async () => {
      connectMock().mockImplementation(() => {
        throw new Error('Extension context invalidated.')
      })

      const fieldA = createField()
      const fieldB = createField()
      await new WatchSession(fieldA, detectionFor(fieldA), { onCodeFound: vi.fn() }).start()
      await new WatchSession(fieldB, detectionFor(fieldB), { onCodeFound: vi.fn() }).start()

      expect(showNotification).toHaveBeenCalledTimes(1)
      expect(showNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'toast_extension_updated_title',
          message: 'toast_extension_updated_message',
          type: 'info',
        })
      )
    })
  })
})
