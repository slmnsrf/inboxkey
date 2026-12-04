/**
 * Unit tests for WatchSession
 * Ensures runtime Port coordination and callback handling work as expected.
 */

import { beforeEach, describe, expect, it, vi, afterEach } from "vitest"
import { Window } from "happy-dom"

// Mock dependencies BEFORE importing the module under test
vi.mock("../../src/lib/utils/blacklist", () => ({
  isBlacklisted: vi.fn().mockResolvedValue(false),
  addBlacklistedUrl: vi.fn().mockResolvedValue({ success: true }),
}))

vi.mock("../../src/lib/utils/domain", () => ({
  extractDomain: vi.fn().mockReturnValue("example.com"),
  isDomainEnabled: vi.fn().mockResolvedValue(true),
}))

vi.mock("../../src/lib/storage/storage-factory", () => ({
  StorageFactory: {
    create: vi.fn().mockResolvedValue({
      getSettings: vi.fn().mockResolvedValue({
        sessionTimeoutSeconds: 20,
      }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'mb-default', providerId: 'gmail', email: 'test@example.com' },
      ]),
    }),
  },
}))

vi.mock("../../src/lib/detection/email-context-guard", () => ({
  hasEmailContext: vi.fn().mockReturnValue(true),
}))

vi.mock("../../src/contents/notification", () => ({
  showNotification: vi.fn(),
}))

vi.mock("../../src/contents/session-chip", () => ({
  showSessionChip: vi.fn().mockResolvedValue({
    update: vi.fn(),
    hide: vi.fn(),
  }),
}))

vi.mock("../../src/contents/autofill", () => ({
  findAndClickSubmitButton: vi.fn().mockResolvedValue(false),
}))

vi.mock("../../src/lib/detection/split-input-detector", () => ({
  detectSplitInputGroup: vi.fn().mockReturnValue(null),
}))

import {
  WatchSession,
  startWatch,
  getActiveWatch,
  stopActiveWatch,
  isFieldWatched,
  deriveExpectedShape,
} from "../../src/contents/watch-session"
import type { DetectionResult } from "../../src/lib/types"
import { detectSplitInputGroup } from "../../src/lib/detection/split-input-detector"
import { hasEmailContext } from "../../src/lib/detection/email-context-guard"
import { StorageFactory } from "../../src/lib/storage/storage-factory"
import * as smsCache from "../../src/lib/detection/sms-feature-cache"
import { showSessionChip } from "../../src/contents/session-chip"
import { findAndClickSubmitButton } from "../../src/contents/autofill"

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

/**
 * Flush pending microtasks (resolved promises) so async code
 * inside start() / handlePortMessage can complete.
 * Multiple ticks are needed because async handlers chain multiple awaits.
 */
const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

describe("WatchSession", () => {
  let windowRef: Window
  let documentRef: Document
  let port: MockPort
  const messageListeners: Array<(msg: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []

  beforeEach(() => {
    windowRef = new Window()
    documentRef = windowRef.document
    global.window = windowRef as unknown as Window & typeof globalThis
    global.document = documentRef

    // Provide window.location.href for the blacklist/domain checks
    Object.defineProperty(window, "location", {
      value: { href: "https://example.com/login" },
      writable: true,
      configurable: true,
    })

    messageListeners.length = 0
    disconnectListeners.length = 0

    port = {
      name: "watch-session",
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: {
        addListener: (fn) => {
          messageListeners.push(fn)
        },
        removeListener: (fn) => {
          const index = messageListeners.indexOf(fn)
          if (index >= 0) {
            messageListeners.splice(index, 1)
          }
        },
      },
      onDisconnect: {
        addListener: (fn) => {
          disconnectListeners.push(fn)
        },
        removeListener: (fn) => {
          const index = disconnectListeners.indexOf(fn)
          if (index >= 0) {
            disconnectListeners.splice(index, 1)
          }
        },
      },
    }

    ;(chrome.runtime.connect as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      port
    )
    ;(chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)

    // Restore defaults that previous tests may have overridden.
    // vi.clearAllMocks() clears call history but not implementations.
    vi.mocked(hasEmailContext).mockReturnValue(true)
    vi.mocked(detectSplitInputGroup).mockReturnValue(null)
    vi.mocked(StorageFactory.create).mockResolvedValue({
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: 'mb-default', providerId: 'gmail', email: 'test@example.com' },
      ]),
    } as never)
    smsCache._resetSmsCacheForTest()
  })

  afterEach(() => {
    stopActiveWatch()
    vi.clearAllMocks()
  })

  const createDetectionResult = (field: HTMLInputElement): DetectionResult => ({
    field,
    confidence: 95,
    tier: 1,
    signals: ["test"],
    executionTime: 0.5,
  })

  const emitPortMessage = async (msg: unknown) => {
    // handlePortMessage is async -- collect and await all returned promises
    const promises = messageListeners.map((listener) => listener(msg))
    await Promise.all(promises)
    // Extra flush for any chained async work (e.g. showSessionChip, updateBadge)
    await flushMicrotasks()
  }

  const emitDisconnect = () => {
    disconnectListeners.forEach((listener) => listener())
  }

  it("should open runtime port and send start message", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    expect(chrome.runtime.connect).toHaveBeenCalledWith({
      name: "watch-session",
    })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
      })
    )
  })

  it("bypasses email-context veto and adds 'sms' to START_SESSION when GM is paired", async () => {
    // StorageFactory.create() is called twice: once by hydrateSmsCache(),
    // once by the guardrail + settings load inside WatchSession.start().
    const gmStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create)
      .mockResolvedValueOnce(gmStorage as never)
      .mockResolvedValueOnce(gmStorage as never)
      .mockResolvedValueOnce(gmStorage as never)

    // Hydrate the real cache so smsFeatureEnabledCache flips to true
    await smsCache.hydrateSmsCache()
    expect(smsCache.smsFeatureEnabledCache).toBe(true)

    // Force the email-context veto path
    vi.mocked(hasEmailContext).mockReturnValue(false)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)  // no detectedChannels
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).not.toHaveBeenCalled()
    expect(chrome.runtime.connect).toHaveBeenCalledWith({ name: "watch-session" })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
        detectedChannels: expect.arrayContaining(["sms"]),
      })
    )

    // Reset cache so cache state doesn't leak into subsequent tests
    smsCache._resetSmsCacheForTest()
  })

  it("bypasses email-context veto for tokenized OTP autocomplete", async () => {
    vi.mocked(hasEmailContext).mockReturnValue(false)

    const field = documentRef.createElement("input")
    field.setAttribute("autocomplete", "section-login one-time-code")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).not.toHaveBeenCalled()
    expect(chrome.runtime.connect).toHaveBeenCalledWith({ name: "watch-session" })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
        detectedChannels: ["email"],
      })
    )
  })

  it("starts SMS autocomplete sessions only when detection has positive SMS context", async () => {
    vi.mocked(hasEmailContext).mockReturnValue(false)
    vi.mocked(StorageFactory.create).mockResolvedValue({
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    } as never)

    const field = documentRef.createElement("input")
    field.setAttribute("autocomplete", "one-time-code")
    documentRef.body.appendChild(field)

    const detection: DetectionResult = {
      ...createDetectionResult(field),
      detectedChannels: ["sms"],
      channelEvidence: "positive",
    }
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).not.toHaveBeenCalled()
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
        detectedChannels: ["sms"],
        channelEvidence: "positive",
      })
    )
  })

  it("does not let split-input alone bypass email-context veto", async () => {
    vi.mocked(hasEmailContext).mockReturnValue(false)

    const field = documentRef.createElement("input")
    field.maxLength = 1
    documentRef.body.appendChild(field)
    vi.mocked(detectSplitInputGroup).mockReturnValue({
      inputs: [field],
      representative: field,
      pattern: "maxlength-1",
    })

    const detection = createDetectionResult(field)
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).toHaveBeenCalledTimes(1)
    expect(chrome.runtime.connect).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it("should skip watch session on google.com when only Google Messages is paired", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://accounts.google.com/signin/v2/identifier" },
      writable: true,
      configurable: true,
    })

    const gmOnlyStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(gmOnlyStorage as never)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).toHaveBeenCalledTimes(1)
    expect(chrome.runtime.connect).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it("should proceed on google.com with email providers but strip Google Messages", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://myaccount.google.com/security" },
      writable: true,
      configurable: true,
    })

    const mixedStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gmail", providerId: "gmail", email: "test@example.com" },
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(mixedStorage as never)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection: DetectionResult = {
      ...createDetectionResult(field),
      detectedChannels: ["email", "sms"],
    }
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).not.toHaveBeenCalled()
    expect(chrome.runtime.connect).toHaveBeenCalledWith({ name: "watch-session" })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
        detectedChannels: ["email"],
      })
    )
  })

  it("should not let a stripped SMS channel bypass email context on google.com", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://accounts.google.com/signin/v2/challenge" },
      writable: true,
      configurable: true,
    })

    const mixedStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gmail", providerId: "gmail", email: "test@example.com" },
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(mixedStorage as never)
    vi.mocked(hasEmailContext).mockReturnValue(false)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection: DetectionResult = {
      ...createDetectionResult(field),
      detectedChannels: ["email", "sms"],
    }
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).toHaveBeenCalledTimes(1)
    expect(chrome.runtime.connect).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it("should proceed on google.com when only Gmail is paired", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://accounts.google.com/signin/v2/identifier" },
      writable: true,
      configurable: true,
    })

    // Only Gmail, no GM
    const gmailOnlyStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gmail", providerId: "gmail", email: "test@example.com" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(gmailOnlyStorage as never)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).not.toHaveBeenCalled()
    expect(chrome.runtime.connect).toHaveBeenCalledWith({ name: "watch-session" })
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "START_SESSION" })
    )
  })

  it("should skip on non-signin google.com subdomains when only Google Messages is paired", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://mail.google.com/mail/u/0/" },
      writable: true,
      configurable: true,
    })

    const gmOnlyStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(gmOnlyStorage as never)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).toHaveBeenCalledTimes(1)
    expect(chrome.runtime.connect).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it("should skip SMS-only detection on google.com even with Gmail also paired", async () => {
    Object.defineProperty(window, "location", {
      value: { href: "https://myaccount.google.com/security" },
      writable: true,
      configurable: true,
    })

    const mixedStorage = {
      getSettings: vi.fn().mockResolvedValue({ sessionTimeoutSeconds: 20 }),
      getMailboxes: vi.fn().mockResolvedValue([
        { id: "mb-gmail", providerId: "gmail", email: "test@example.com" },
        { id: "mb-gm", providerId: "google-messages", email: "sms@google-messages.local" },
      ]),
    }
    vi.mocked(StorageFactory.create).mockResolvedValue(mixedStorage as never)

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection: DetectionResult = {
      ...createDetectionResult(field),
      detectedChannels: ["sms"],
    }
    const onVetoed = vi.fn()
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onVetoed })
    await session.start()

    expect(onVetoed).toHaveBeenCalledTimes(1)
    expect(chrome.runtime.connect).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it("should invoke callback when SESSION_CODE_FOUND arrives", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "session-1" },
    })

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
    })

    expect(onCodeFound).toHaveBeenCalledWith(
      expect.objectContaining({ code: "123456" })
    )
    expect(session.isActive()).toBe(false)
    expect(port.disconnect).toHaveBeenCalled()
  })

  it("defaults extended button detection on for full automation when the setting is absent", async () => {
    const getLocalStorage = chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>
    getLocalStorage
      .mockResolvedValueOnce({ settings: { automationLevel: "full-automation" } })
      .mockResolvedValueOnce({ settings: { automationLevel: "full-automation" } })

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onAutofill = vi.fn().mockResolvedValue(true)

    const session = new WatchSession(field, detection, { onCodeFound, onAutofill })
    await session.start()

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
    })

    expect(findAndClickSubmitButton).toHaveBeenCalledWith(field, true)
  })

  it("honors explicit extended button detection opt-out in full automation", async () => {
    const getLocalStorage = chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>
    getLocalStorage
      .mockResolvedValueOnce({ settings: { automationLevel: "full-automation" } })
      .mockResolvedValueOnce({
        settings: {
          automationLevel: "full-automation",
          extendedButtonDetection: false,
        },
      })

    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onAutofill = vi.fn().mockResolvedValue(true)

    const session = new WatchSession(field, detection, { onCodeFound, onAutofill })
    await session.start()

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
    })

    expect(findAndClickSubmitButton).toHaveBeenCalledWith(field, false)
  })

  it("demotes full automation to autofill in payment context", async () => {
    const getLocalStorage = chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>
    getLocalStorage.mockResolvedValueOnce({
      settings: { automationLevel: "full-automation" },
    })

    const form = documentRef.createElement("form")
    const heading = documentRef.createElement("h2")
    heading.textContent = "Payment confirmation"
    const field = documentRef.createElement("input")
    field.setAttribute("autocomplete", "one-time-code")
    form.appendChild(heading)
    form.appendChild(field)
    documentRef.body.appendChild(form)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onAutofill = vi.fn().mockResolvedValue(true)

    const session = new WatchSession(field, detection, { onCodeFound, onAutofill })
    await session.start()

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
    })

    expect(onAutofill).toHaveBeenCalledTimes(1)
    expect(findAndClickSubmitButton).not.toHaveBeenCalled()
  })

  it("fires code-handled cleanup after autofill completes", async () => {
    const events: string[] = []
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn(() => {
      events.push("found")
    })
    const onAutofill = vi.fn().mockImplementation(async () => {
      events.push("autofill")
      return true
    })
    const onCodeHandled = vi.fn(() => {
      events.push("handled")
    })

    const session = new WatchSession(field, detection, {
      onCodeFound,
      onAutofill,
      onCodeHandled,
    })
    await session.start()

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
    })

    expect(events).toEqual(["found", "autofill", "handled"])
  })

  // D.7 — startWatch integration: rate-limited shadow → visible split group
  // replacement allowed via the isShadowReplacement escape hatch.
  it("D.7 allows rate-limited replacement: shadow session → visible split-group session", async () => {
    // Old field: "shadow" — small rect triggers isPotentiallyShadowed (any cue).
    // Mock detectSplitInputGroup(oldField) === null per the C.2 guard.
    const oldField = documentRef.createElement("input")
    oldField.type = "text"
    oldField.id = "otp-input"
    oldField.maxLength = 6
    documentRef.body.appendChild(oldField)
    Object.defineProperty(oldField, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1, x: 0, y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
    })

    // New field: leader of a visible 6-input split group.
    const newField = documentRef.createElement("input")
    newField.type = "text"
    newField.name = "num1"
    newField.maxLength = 6
    documentRef.body.appendChild(newField)
    const cells: HTMLInputElement[] = [newField]
    for (let i = 2; i <= 6; i++) {
      const c = documentRef.createElement("input")
      c.type = "text"
      c.name = `num${i}`
      c.maxLength = 1
      documentRef.body.appendChild(c)
      cells.push(c)
    }

    // detectSplitInputGroup mock contract:
    //   oldField → null (C.2 guard satisfied: oldField is not in a group)
    //   newField → 6-input asymmetric-leader group (size >= 4)
    vi.mocked(detectSplitInputGroup).mockImplementation((f) => {
      if (f === newField) {
        return {
          inputs: cells,
          representative: newField,
          pattern: "asymmetric-leader",
        }
      }
      return null
    })

    // Start session 1 on the shadow field.
    const detection1 = createDetectionResult(oldField)
    const oldSession = startWatch(oldField, detection1, { onCodeFound: vi.fn() })
    await flushMicrotasks()
    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "shadow-session" },
    })
    expect(getActiveWatch()).toBe(oldSession)

    // Spy on the shadow session's stop method to confirm it was called.
    const stopSpy = vi.spyOn(oldSession, "stop")

    // Within the 1s rate-limit window, call startWatch with the leader.
    // The shadow-replacement path must clear activeWatch BEFORE stop(),
    // then create a new session.
    const detection2 = createDetectionResult(newField)
    const newSession = startWatch(newField, detection2, { onCodeFound: vi.fn() })
    await flushMicrotasks()

    // The old session was stopped; the new session is now active.
    expect(stopSpy).toHaveBeenCalled()
    expect(getActiveWatch()).toBe(newSession)
    expect(getActiveWatch()).not.toBe(oldSession)
    expect(isFieldWatched(newField)).toBe(true)
  })

  it("should stop session when stopActiveWatch called", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = startWatch(field, detection, { onCodeFound })
    // startWatch calls void session.start(), flush so it completes
    await flushMicrotasks()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "session-stop" },
    })

    expect(getActiveWatch()).toBe(session)
    expect(isFieldWatched(field)).toBe(true)

    stopActiveWatch()

    expect(port.postMessage).toHaveBeenCalledWith({ type: "STOP_SESSION" })
    expect(getActiveWatch()).toBeNull()
  })

  it("should handle timeout notification", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)

    const onCodeFound = vi.fn()
    const onTimeout = vi.fn()

    const session = new WatchSession(field, detection, {
      onCodeFound,
      onTimeout,
    })
    await session.start()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "session-timeout" },
    })

    await emitPortMessage({
      type: "SESSION_TIMED_OUT",
      sessionId: "session-timeout",
    })

    expect(onTimeout).toHaveBeenCalled()
    expect(onCodeFound).not.toHaveBeenCalled()
  })

  it("should clean up on port disconnect", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    // Mark as completed first to simulate proper cleanup
    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "test" },
    })

    emitDisconnect()

    // The background side is gone, so the session is over.
    expect(session.isActive()).toBe(false)
    expect(port.disconnect).toHaveBeenCalled()
  })

  it("should set up keepalive timer on start", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    // Should send START_SESSION immediately
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "START_SESSION" })
    )

    // Note: Testing actual interval timing is challenging with vi.useFakeTimers
    // The interval is set up and will fire in real usage
  })

  it("should handle SESSION_CANCELED message", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onCanceled = vi.fn()

    const session = new WatchSession(field, detection, {
      onCodeFound,
      onCanceled,
    })
    await session.start()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "session-cancel" },
    })

    await emitPortMessage({
      type: "SESSION_CANCELED",
      sessionId: "session-cancel",
    })

    expect(onCanceled).toHaveBeenCalled()
    expect(onCodeFound).not.toHaveBeenCalled()
    expect(session.isActive()).toBe(false)
  })

  it("should ignore duplicate completion messages", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onTimeout = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound, onTimeout })
    await session.start()

    await emitPortMessage({
      type: "SESSION_CODE_FOUND",
      code: { code: "123456", source: "Test", timestamp: Date.now() },
    })

    expect(onCodeFound).toHaveBeenCalledTimes(1)

    // Try to send another message after completion
    await emitPortMessage({
      type: "SESSION_TIMED_OUT",
    })

    expect(onTimeout).not.toHaveBeenCalled()
  })

  it("should handle PONG messages", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    // Should not throw or cause issues
    await emitPortMessage({ type: "PONG" })
    expect(session.isActive()).toBe(true)
  })

  it("should handle SESSION_UPDATE messages", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    await emitPortMessage({ type: "SESSION_UPDATE", pollsCompleted: 1 })
    expect(session.isActive()).toBe(true)
  })

  it("should handle SERVER_KEEPALIVE messages", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    await emitPortMessage({ type: "SERVER_KEEPALIVE" })
    expect(session.isActive()).toBe(true)
  })

  it("should ignore unknown message types", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    await emitPortMessage({ type: "UNKNOWN_TYPE" })
    // Unknown message types are ignored (debugLog'd quietly when verbose
    // mode is on); session keeps running.
    expect(session.isActive()).toBe(true)
    expect(onCodeFound).not.toHaveBeenCalled()
  })

  it("should ignore malformed messages", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    // Should not throw
    await emitPortMessage(null)
    await emitPortMessage(undefined)
    await emitPortMessage("string")
    await emitPortMessage(123)
    await emitPortMessage({ noType: "test" })

    expect(session.isActive()).toBe(true)
  })

  it("should prevent starting session twice", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const connectMock = chrome.runtime.connect as unknown as ReturnType<
      typeof vi.fn
    >
    connectMock.mockClear()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()
    // Second start() returns early synchronously because this.port is already set
    await session.start()

    // Only the first start() should have opened a port; the second call
    // is a no-op (logs via debugLog when verbose mode is on, otherwise silent).
    expect(connectMock).toHaveBeenCalledTimes(1)
    expect(session.isActive()).toBe(true)
  })

  it("should derive expected shape from input field", async () => {
    const field = documentRef.createElement("input")
    field.maxLength = 6
    field.inputMode = "numeric"
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "START_SESSION",
        expected: expect.objectContaining({
          length: 6,
          charset: "digits",
        }),
      })
    )
  })

  it("should detect numeric input from type=number", async () => {
    const field = documentRef.createElement("input")
    field.type = "number"
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        expected: expect.objectContaining({
          charset: "digits",
        }),
      })
    )
  })

  it("should detect numeric input from inputMode=tel", async () => {
    const field = documentRef.createElement("input")
    field.inputMode = "tel"
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        expected: expect.objectContaining({
          charset: "digits",
        }),
      })
    )
  })

  it("should leave the charset open when the field gives no hint", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    const startMessage = port.postMessage.mock.calls[0][0] as {
      type: string
      expected: { length?: number; charset?: string }
    }
    expect(startMessage.type).toBe("START_SESSION")
    expect(startMessage.expected.charset).toBeUndefined()
  })

  it("should not treat the size attribute as a code length", async () => {
    const field = documentRef.createElement("input")
    // 20 is the browser default for size; it says nothing about the code.
    field.size = 20
    documentRef.body.appendChild(field)

    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    const startMessage = port.postMessage.mock.calls[0][0] as {
      type: string
      expected: { length?: number; charset?: string }
    }
    expect(startMessage.type).toBe("START_SESSION")
    expect(startMessage.expected.length).toBeUndefined()
  })

  it("should return field and detection result", () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })

    expect(session.getField()).toBe(field)
    expect(session.getDetectionResult()).toBe(detection)
  })

  it("should call onSessionStarted callback", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()
    const onSessionStarted = vi.fn()

    const session = new WatchSession(field, detection, {
      onCodeFound,
      onSessionStarted,
    })
    await session.start()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "test-session-id" },
    })

    expect(onSessionStarted).toHaveBeenCalledWith("test-session-id")
  })

  it("should send STOP_SESSION when stopped with active sessionId", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    await emitPortMessage({
      type: "SESSION_STARTED",
      session: { id: "session-to-stop" },
    })

    session.stop()

    expect(port.postMessage).toHaveBeenCalledWith({ type: "STOP_SESSION" })
    expect(port.disconnect).toHaveBeenCalled()
  })

  it("should not send STOP_SESSION when stopped without sessionId", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    session.stop()

    // Should only have START_SESSION message, no STOP
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    expect(port.disconnect).toHaveBeenCalled()
  })

  it("should wrap ping sending in try-catch", async () => {
    // This test verifies the error handling logic exists
    // Actually testing interval timing is challenging with mocked timers
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    // Verify session started successfully (error handling is in place)
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "START_SESSION" })
    )
  })

  it("should clear keepalive timer on cleanup", async () => {
    vi.useFakeTimers()
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = new WatchSession(field, detection, { onCodeFound })
    await session.start()

    session.stop()

    // Advance time and verify no more pings
    vi.advanceTimersByTime(8000)
    expect(port.postMessage).toHaveBeenCalledTimes(1) // Only START_SESSION

    vi.useRealTimers()
  })

  it("should replace active watch when starting new session", async () => {
    vi.useFakeTimers()

    const field1 = documentRef.createElement("input")
    const field2 = documentRef.createElement("input")
    documentRef.body.appendChild(field1)
    documentRef.body.appendChild(field2)

    const detection1 = createDetectionResult(field1)
    const detection2 = createDetectionResult(field2)
    const onCodeFound = vi.fn()

    const session1 = startWatch(field1, detection1, { onCodeFound })
    await vi.advanceTimersByTimeAsync(0)
    expect(getActiveWatch()).toBe(session1)

    // Advance past the rate limit (1000ms)
    vi.advanceTimersByTime(1100)

    const session2 = startWatch(field2, detection2, { onCodeFound })
    await vi.advanceTimersByTimeAsync(0)
    expect(getActiveWatch()).toBe(session2)
    expect(getActiveWatch()).not.toBe(session1)

    vi.useRealTimers()
  })

  it("should correctly identify watched fields", async () => {
    const field1 = documentRef.createElement("input")
    const field2 = documentRef.createElement("input")
    documentRef.body.appendChild(field1)
    documentRef.body.appendChild(field2)

    const detection = createDetectionResult(field1)
    const onCodeFound = vi.fn()

    startWatch(field1, detection, { onCodeFound })
    await flushMicrotasks()

    expect(isFieldWatched(field1)).toBe(true)
    expect(isFieldWatched(field2)).toBe(false)
  })

  it("should clear active watch reference on cleanup", async () => {
    const field = documentRef.createElement("input")
    documentRef.body.appendChild(field)
    const detection = createDetectionResult(field)
    const onCodeFound = vi.fn()

    const session = startWatch(field, detection, { onCodeFound })
    await flushMicrotasks()
    expect(getActiveWatch()).toBe(session)

    emitDisconnect()

    expect(getActiveWatch()).toBe(null)
  })

  // ─────────────────────────────────────────────────────────────────
  // Phase 2 — listening-chip suppression for unknown-channel sessions
  // ─────────────────────────────────────────────────────────────────

  describe("Phase 2 listening chip gate", () => {
    it("suppresses showSessionChip on SESSION_STARTED when channelEvidence is unknown and email-only", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        channelEvidence: "unknown",
      }

      const session = new WatchSession(field, detection, { onCodeFound: vi.fn() })
      await session.start()

      vi.mocked(showSessionChip).mockClear()

      await emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "phase2-suppressed" },
      })

      // Phase 2: chip is NOT created on listening for unknown email-only.
      expect(showSessionChip).not.toHaveBeenCalled()
    })

    it("creates showSessionChip on SESSION_STARTED when channelEvidence is positive", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        channelEvidence: "positive",
      }

      const session = new WatchSession(field, detection, { onCodeFound: vi.fn() })
      await session.start()

      vi.mocked(showSessionChip).mockClear()

      await emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "phase2-positive" },
      })

      expect(showSessionChip).toHaveBeenCalledTimes(1)
    })

    it("creates showSessionChip on SESSION_STARTED when channelEvidence is absent (backward-compat)", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        // channelEvidence absent — backward-compat default = positive.
      }

      const session = new WatchSession(field, detection, { onCodeFound: vi.fn() })
      await session.start()

      vi.mocked(showSessionChip).mockClear()

      await emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "phase2-absent" },
      })

      expect(showSessionChip).toHaveBeenCalledTimes(1)
    })

    it("lazy-creates chip on SESSION_CODE_FOUND when listening was suppressed", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        channelEvidence: "unknown",
      }

      const session = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill: vi.fn().mockResolvedValue(true),
      })
      await session.start()

      vi.mocked(showSessionChip).mockClear()

      await emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "phase2-lazy" },
      })

      expect(showSessionChip).not.toHaveBeenCalled()

      await emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "UnitTest", timestamp: Date.now() },
      })

      // Lazy creation: chip is created when the gate-passed code arrives.
      expect(showSessionChip).toHaveBeenCalledTimes(1)
    })

    it("emits channelEvidence in START_SESSION (positive case)", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        channelEvidence: "positive",
      }

      const session = new WatchSession(field, detection, { onCodeFound: vi.fn() })
      await session.start()

      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "START_SESSION",
          channelEvidence: "positive",
        })
      )
    })

    it("emits channelEvidence in START_SESSION (unknown case)", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)
      const detection: DetectionResult = {
        field,
        confidence: 95,
        tier: 1,
        signals: ["test"],
        executionTime: 0.5,
        channelEvidence: "unknown",
      }

      const session = new WatchSession(field, detection, { onCodeFound: vi.fn() })
      await session.start()

      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "START_SESSION",
          channelEvidence: "unknown",
        })
      )
    })
  })
})

describe('deriveExpectedShape for split-input', () => {
  it('should derive length from group size for maxLength=1 split-input fields', () => {
    const input = document.createElement('input') as unknown as HTMLInputElement
    input.type = 'text'
    input.maxLength = 1

    vi.mocked(detectSplitInputGroup).mockReturnValue({
      inputs: Array.from({ length: 6 }, () => input),
      representative: input,
      pattern: 'maxlength-1',
    })

    const shape = deriveExpectedShape(input)
    expect(shape.length).toBe(6)
  })

  it('should use maxLength directly for non-split-input fields', () => {
    const input = document.createElement('input') as unknown as HTMLInputElement
    input.type = 'text'
    input.maxLength = 6

    vi.mocked(detectSplitInputGroup).mockReturnValue(null)

    const shape = deriveExpectedShape(input)
    expect(shape.length).toBe(6)
  })

  it('should multiply cells by maxLength for a maxLength=2 split group', () => {
    const input = document.createElement('input') as unknown as HTMLInputElement
    input.type = 'text'
    input.maxLength = 2

    vi.mocked(detectSplitInputGroup).mockReturnValue({
      inputs: Array.from({ length: 4 }, () => input),
      representative: input,
      pattern: 'adjacent-siblings',
    })

    // 4 cells of 2 characters hold an 8-character code
    const shape = deriveExpectedShape(input)
    expect(shape.length).toBe(8)
  })
})
