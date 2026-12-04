/**
 * Content-script lifecycle tests.
 *
 * The entry point sets up one field-detector observation, one URL timer
 * and one field-removal observer. They are torn down on `pagehide` and
 * set up again, exactly once, when the page comes back from the
 * back/forward cache (`pageshow` with `persisted`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetectionResult } from '@/lib/types'

type DetectorCallback = (field: HTMLInputElement, result: DetectionResult) => void

const h = vi.hoisted(() => {
  // Mutable detector state lives in its own object so the mocks below
  // can refer to it without referring to the object they are part of.
  const runtime = {
    detectExistingResults: [] as unknown[],
    observerCallback: null as unknown,
    activeObservations: 0,
  }

  return {
    runtime,
    detector: {
      detectExisting: vi.fn(() => runtime.detectExistingResults),
      startObserving: vi.fn((callback: unknown) => {
        runtime.observerCallback = callback
        runtime.activeObservations += 1
      }),
      stopObserving: vi.fn(() => {
        if (runtime.observerCallback !== null) {
          runtime.observerCallback = null
          runtime.activeObservations -= 1
        }
      }),
      forgetField: vi.fn(),
    },
    watch: {
      startWatch: vi.fn(),
      getActiveWatch: vi.fn((): unknown => null),
      isFieldWatched: vi.fn(() => false),
      stopActiveWatch: vi.fn(),
    },
    attemptAutofill: vi.fn(async (): Promise<string> => 'filled'),
    hydrateSmsCache: vi.fn(async (): Promise<void> => {}),
    cancelPendingNotifications: vi.fn(),
    watcher: { onUrlChanged: vi.fn(), cleanup: vi.fn() },
    initPasswordlessWatcher: vi.fn(),
  }
})

vi.mock('@/lib/detection/field-detector', () => ({
  FieldDetector: vi.fn(() => h.detector),
}))
vi.mock('../watch-session', () => h.watch)
vi.mock('../autofill', () => ({
  attemptAutofill: h.attemptAutofill,
  clearAutofillTracking: vi.fn(),
}))
vi.mock('../notification', () => ({
  cancelPendingNotifications: h.cancelPendingNotifications,
}))
vi.mock('@/lib/utils/domain', () => ({
  isExtensionEnabled: vi.fn(async () => true),
}))
vi.mock('@/lib/utils/is-html-document', () => ({
  isHTMLDocument: vi.fn(() => true),
}))
vi.mock('@/lib/detection/split-input-detector', () => ({
  detectSplitInputGroup: vi.fn(() => null),
}))
vi.mock('@/lib/detection/email-context-guard', () => ({
  hasEmailContext: vi.fn(() => true),
}))
vi.mock('@/lib/detection/sms-feature-cache', () => ({
  hydrateSmsCache: h.hydrateSmsCache,
}))
vi.mock('@/lib/detection/detection-utils', () => ({
  getMatchingAutocompleteToken: vi.fn(() => null),
}))
vi.mock('@/lib/detection/patterns', () => ({
  AUTOCOMPLETE_VALUES: [],
}))
vi.mock('@/lib/detection/passwordless-watcher', () => ({
  initPasswordlessWatcher: h.initPasswordlessWatcher,
}))

/** Stand-in for MutationObserver that only tracks which instances are live. */
class CountingObserver {
  static live = new Set<CountingObserver>()
  constructor(public readonly callback: () => void) {}
  observe(): void {
    CountingObserver.live.add(this)
  }
  disconnect(): void {
    CountingObserver.live.delete(this)
  }
  takeRecords(): MutationRecord[] {
    return []
  }
}

const flush = async (rounds = 10): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('content script lifecycle', () => {
  const liveIntervals = new Set<unknown>()
  const registered: Array<[string, EventListenerOrEventListenerObject]> = []

  beforeEach(() => {
    document.body.innerHTML = ''
    liveIntervals.clear()
    registered.length = 0
    CountingObserver.live.clear()

    h.runtime.detectExistingResults = []
    h.runtime.observerCallback = null
    h.runtime.activeObservations = 0
    vi.clearAllMocks()
    h.watch.getActiveWatch.mockReturnValue(null)
    h.watch.isFieldWatched.mockReturnValue(false)
    h.attemptAutofill.mockResolvedValue('filled')
    h.hydrateSmsCache.mockResolvedValue(undefined)
    h.initPasswordlessWatcher.mockReturnValue(h.watcher)

    vi.stubGlobal('MutationObserver', CountingObserver)

    const realSetInterval = window.setInterval.bind(window)
    const realClearInterval = window.clearInterval.bind(window)
    vi.spyOn(window, 'setInterval').mockImplementation(((handler: TimerHandler, ms?: number) => {
      const id = realSetInterval(handler, ms)
      liveIntervals.add(id)
      return id
    }) as typeof window.setInterval)
    vi.spyOn(window, 'clearInterval').mockImplementation(((id?: number) => {
      liveIntervals.delete(id)
      realClearInterval(id)
    }) as typeof window.clearInterval)

    // Remember what this copy of the content script registers on the
    // window so it can be detached again after the test.
    const realAdd = window.addEventListener.bind(window)
    vi.spyOn(window, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      registered.push([type, listener])
      realAdd(type, listener, options)
    }) as typeof window.addEventListener)
  })

  afterEach(async () => {
    for (const [type, listener] of registered) {
      window.removeEventListener(type, listener)
    }
    for (const id of Array.from(liveIntervals)) {
      window.clearInterval(id as number)
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await chrome.storage.local.clear()
    document.body.innerHTML = ''
  })

  async function loadContentScript(): Promise<void> {
    vi.resetModules()
    await import('../index')
    await flush()
  }

  function transition(type: 'pagehide' | 'pageshow', persisted: boolean): void {
    const event = new Event(type)
    Object.defineProperty(event, 'persisted', { value: persisted })
    window.dispatchEvent(event)
  }

  function createField(): HTMLInputElement {
    const field = document.createElement('input')
    field.type = 'text'
    document.body.appendChild(field)
    return field
  }

  function detection(field: HTMLInputElement, confidence: number): DetectionResult {
    return { field, confidence, tier: 1, signals: ['test'], executionTime: 0.1 }
  }

  function expectExactlyOneOfEach(): void {
    expect(h.runtime.activeObservations).toBe(1)
    expect(liveIntervals.size).toBe(1)
    expect(CountingObserver.live.size).toBe(1)
  }

  function expectNothingRunning(): void {
    expect(h.runtime.activeObservations).toBe(0)
    expect(liveIntervals.size).toBe(0)
    expect(CountingObserver.live.size).toBe(0)
  }

  // ─── Setup and teardown ──────────────────────────────────────────────────

  it('sets up one observation, one URL timer and one removal observer on load', async () => {
    await loadContentScript()

    expectExactlyOneOfEach()
    expect(h.detector.detectExisting).toHaveBeenCalledTimes(1)
    expect(h.initPasswordlessWatcher).toHaveBeenCalledTimes(1)
  })

  it('tears everything down on pagehide', async () => {
    await loadContentScript()

    transition('pagehide', true)

    expectNothingRunning()
    expect(h.detector.stopObserving).toHaveBeenCalled()
    expect(h.watcher.cleanup).toHaveBeenCalledTimes(1)
    expect(h.cancelPendingNotifications).toHaveBeenCalledTimes(1)
  })

  it('keeps running on beforeunload, which the page may still cancel', async () => {
    await loadContentScript()

    window.dispatchEvent(new Event('beforeunload'))

    expectExactlyOneOfEach()
    expect(h.detector.stopObserving).not.toHaveBeenCalled()
    expect(h.watcher.cleanup).not.toHaveBeenCalled()
  })

  // ─── Back/forward cache ──────────────────────────────────────────────────

  it('sets everything up exactly once after a back/forward cache restore', async () => {
    await loadContentScript()

    transition('pagehide', true)
    transition('pageshow', true)
    await flush()

    expectExactlyOneOfEach()
    expect(h.detector.startObserving).toHaveBeenCalledTimes(2)
    expect(h.detector.detectExisting).toHaveBeenCalledTimes(2)
    expect(h.initPasswordlessWatcher).toHaveBeenCalledTimes(2)
  })

  it('stays at exactly one of each across repeated hide and restore cycles', async () => {
    await loadContentScript()

    for (let i = 0; i < 3; i++) {
      transition('pagehide', true)
      expectNothingRunning()
      transition('pageshow', true)
      await flush()
      expectExactlyOneOfEach()
    }
  })

  it('ignores a pageshow that is not a cache restore', async () => {
    await loadContentScript()

    transition('pageshow', false)
    await flush()

    expectExactlyOneOfEach()
    expect(h.detector.startObserving).toHaveBeenCalledTimes(1)
    expect(h.detector.detectExisting).toHaveBeenCalledTimes(1)
  })

  it('does not set up twice when pageshow repeats without a pagehide in between', async () => {
    await loadContentScript()

    transition('pagehide', true)
    transition('pageshow', true)
    transition('pageshow', true)
    await flush()
    transition('pageshow', true)
    await flush()

    expectExactlyOneOfEach()
    expect(h.detector.startObserving).toHaveBeenCalledTimes(2)
  })

  it('sets nothing up when the page is hidden while start-up is still running', async () => {
    let finishHydration!: () => void
    h.hydrateSmsCache.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishHydration = resolve
      })
    )

    await loadContentScript()
    transition('pagehide', true)
    finishHydration()
    await flush()

    expectNothingRunning()
    expect(h.detector.startObserving).not.toHaveBeenCalled()
    expect(h.detector.detectExisting).not.toHaveBeenCalled()

    // The interrupted start-up does not block the restore.
    transition('pageshow', true)
    await flush()
    expectExactlyOneOfEach()
  })

  it('sets up once when the page is hidden and restored during start-up', async () => {
    let finishHydration!: () => void
    h.hydrateSmsCache.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishHydration = resolve
      })
    )

    await loadContentScript()
    transition('pagehide', true)
    transition('pageshow', true)
    finishHydration()
    await flush()

    expectExactlyOneOfEach()
    expect(h.detector.startObserving).toHaveBeenCalledTimes(1)
  })

  // ─── Field state across a restore ────────────────────────────────────────

  it('removes pending focus gates on pagehide and registers them again on restore', async () => {
    const field = createField()
    h.runtime.detectExistingResults = [detection(field, 50)]
    await loadContentScript()
    expect(field.hasAttribute('data-inboxkey-focus-gated')).toBe(true)

    transition('pagehide', true)
    expect(field.hasAttribute('data-inboxkey-focus-gated')).toBe(false)
    expect(h.detector.forgetField).toHaveBeenCalledWith(field)

    // A focus while the page is hidden reaches no stale listener.
    field.focus()
    field.blur()
    expect(h.watch.startWatch).not.toHaveBeenCalled()

    transition('pageshow', true)
    await flush()
    expect(field.hasAttribute('data-inboxkey-focus-gated')).toBe(true)

    field.focus()
    expect(h.watch.startWatch).toHaveBeenCalledTimes(1)
  })

  it('stops the active session and releases its field on pagehide', async () => {
    const field = createField()
    field.setAttribute('data-inboxkey-watching', 'true')
    await loadContentScript()
    h.watch.getActiveWatch.mockReturnValue({ getField: () => field })

    transition('pagehide', true)

    expect(h.watch.stopActiveWatch).toHaveBeenCalledTimes(1)
    expect(h.detector.forgetField).toHaveBeenCalledWith(field)
    expect(field.hasAttribute('data-inboxkey-watching')).toBe(false)
  })

  it('drops a pending dynamic-detection batch on pagehide', async () => {
    await loadContentScript()
    const field = createField()
    ;(h.runtime.observerCallback as DetectorCallback)(field, detection(field, 95))

    transition('pagehide', true)
    await wait(80)

    expect(h.watch.startWatch).not.toHaveBeenCalled()
    expect(field.hasAttribute('data-inboxkey-focus-gated')).toBe(false)
  })

  // ─── Shadow DOM ──────────────────────────────────────────────────────────

  function createShadowField(): HTMLInputElement {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const shadow = host.attachShadow({ mode: 'open' })
    const field = document.createElement('input')
    field.type = 'text'
    shadow.appendChild(field)
    return field
  }

  it('processes a dynamically detected field that lives in a shadow root', async () => {
    await loadContentScript()
    const field = createShadowField()
    ;(h.runtime.observerCallback as DetectorCallback)(field, detection(field, 95))

    await wait(80)
    await flush()

    expect(h.watch.startWatch).toHaveBeenCalledTimes(1)
    expect(h.watch.startWatch.mock.calls[0][0]).toBe(field)
  })

  it('keeps the session while the watched field is attached inside a shadow root', async () => {
    await loadContentScript()
    const field = createShadowField()
    h.watch.getActiveWatch.mockReturnValue({ getField: () => field })

    const [removalObserver] = Array.from(CountingObserver.live)
    removalObserver.callback()
    expect(h.watch.stopActiveWatch).not.toHaveBeenCalled()

    field.remove()
    removalObserver.callback()
    expect(h.watch.stopActiveWatch).toHaveBeenCalledTimes(1)
  })

  // ─── Autofill wiring ─────────────────────────────────────────────────────

  it.each([
    ['filled', true],
    ['failed', false],
    ['disabled', 'disabled'],
  ] as const)('reports an autofill outcome of "%s" to the session as %s', async (outcome, expected) => {
    const field = createField()
    h.runtime.detectExistingResults = [detection(field, 95)]
    h.attemptAutofill.mockResolvedValue(outcome)
    await loadContentScript()

    expect(h.watch.startWatch).toHaveBeenCalledTimes(1)
    const callbacks = h.watch.startWatch.mock.calls[0][2] as {
      onAutofill: (
        result: { code: string; source: string; timestamp: number },
        target: HTMLInputElement
      ) => Promise<boolean | 'disabled'>
    }
    const reported = await callbacks.onAutofill(
      { code: '123456', source: 'UnitTest', timestamp: 0 },
      field
    )

    expect(reported).toBe(expected)
    expect(h.attemptAutofill).toHaveBeenCalledWith({ code: '123456', field })
  })

  it('releases the field when the session reports a cancellation', async () => {
    const field = createField()
    h.runtime.detectExistingResults = [detection(field, 95)]
    await loadContentScript()

    const callbacks = h.watch.startWatch.mock.calls[0][2] as {
      onSessionStarted: (id: string) => void
      onCanceled: () => void
    }
    callbacks.onSessionStarted('s-1')
    expect(field.hasAttribute('data-inboxkey-watching')).toBe(true)

    // Dismissal with Escape and a lost port both arrive as onCanceled.
    callbacks.onCanceled()

    expect(field.hasAttribute('data-inboxkey-watching')).toBe(false)
    expect(h.detector.forgetField).toHaveBeenCalledWith(field)
  })

  it('does not start listening again on a field dismissed with Escape', async () => {
    const field = createField()
    h.runtime.detectExistingResults = [detection(field, 95)]
    await loadContentScript()
    expect(h.watch.startWatch).toHaveBeenCalledTimes(1)

    const callbacks = h.watch.startWatch.mock.calls[0][2] as {
      onDismissed: () => void
      onCanceled: () => void
    }
    callbacks.onDismissed()
    callbacks.onCanceled()

    // A rescan reports the same field again (class mutation, tab return).
    ;(h.runtime.observerCallback as DetectorCallback)(field, detection(field, 95))
    await wait(80)

    expect(h.watch.startWatch).toHaveBeenCalledTimes(1)
  })

  it('listens again after a plain cancellation', async () => {
    const field = createField()
    h.runtime.detectExistingResults = [detection(field, 95)]
    await loadContentScript()

    const callbacks = h.watch.startWatch.mock.calls[0][2] as { onCanceled: () => void }
    callbacks.onCanceled()

    ;(h.runtime.observerCallback as DetectorCallback)(field, detection(field, 95))
    await wait(80)

    expect(h.watch.startWatch).toHaveBeenCalledTimes(2)
  })
})
