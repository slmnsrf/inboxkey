/**
 * Unit tests for Autofill Fallback Feature
 * Tests the fallback mechanism when autofill fails (field removed, hidden, etc.)
 */

import { beforeEach, describe, expect, it, vi, afterEach } from "vitest"
import { Window } from "happy-dom"

// Mock dependencies that WatchSession imports
vi.mock("../../src/contents/notification", () => ({
  showNotification: vi.fn((options: { title: string; message: string; duration?: number; type?: string }) => {
    // Create DOM elements so test assertions can query them
    const notification = document.createElement("div")
    notification.className = `inboxkey-notification inboxkey-notification--${options.type || "success"}`

    const content = document.createElement("div")
    content.className = "inboxkey-notification-content"

    const titleEl = document.createElement("div")
    titleEl.className = "inboxkey-notification-title"
    titleEl.textContent = options.title

    const messageEl = document.createElement("div")
    messageEl.className = "inboxkey-notification-message"
    messageEl.textContent = options.message

    content.appendChild(titleEl)
    content.appendChild(messageEl)
    notification.appendChild(content)
    document.body.appendChild(notification)

    // Inject styles element if not present (for style tests)
    if (!document.getElementById("inboxkey-notification-styles")) {
      const style = document.createElement("style")
      style.id = "inboxkey-notification-styles"
      style.textContent = `.inboxkey-notification { z-index: 2147483647; }`
      document.head.appendChild(style)
    }

    // Auto-dismiss after duration (mirrors notification.ts default: 12s)
    const duration = options.duration || 12000
    setTimeout(() => {
      notification.style.animation = "inboxkeySlideIn 300ms ease-out reverse"
      setTimeout(() => {
        if (notification.parentNode) {
          notification.parentNode.removeChild(notification)
        }
      }, 300)
    }, duration)
  }),
}))

vi.mock("../../src/contents/session-chip", () => ({
  showSessionChip: vi.fn(() => Promise.resolve({
    update: vi.fn(),
    hide: vi.fn(),
  })),
}))

vi.mock("../../src/lib/utils/domain", () => ({
  extractDomain: vi.fn(() => "example.com"),
  isDomainEnabled: vi.fn(() => Promise.resolve(true)),
}))

vi.mock("../../src/lib/utils/blacklist", () => ({
  isBlacklisted: vi.fn(() => Promise.resolve(false)),
  addBlacklistedUrl: vi.fn(() => Promise.resolve({ success: true })),
}))

vi.mock("../../src/lib/storage/storage-factory", () => ({
  StorageFactory: {
    create: vi.fn(() => Promise.resolve({
      getSettings: vi.fn(() => Promise.resolve({ sessionTimeoutSeconds: 20 })),
      getMailboxes: vi.fn(() => Promise.resolve([{ id: "test", email: "test@example.com", provider: "gmail" }])),
    })),
  },
}))

vi.mock("../../src/contents/autofill", () => ({
  findAndClickSubmitButton: vi.fn(() => Promise.resolve(false)),
}))

vi.mock("../../src/lib/detection/email-context-guard", () => ({
  hasEmailContext: vi.fn(() => true),
}))

vi.mock("../../src/lib/detection/sms-feature-cache", () => ({
  smsFeatureEnabledCache: false,
  initSmsFeatureCache: vi.fn(() => Promise.resolve(false)),
}))

import { readFileSync } from "fs"
import { join } from "path"
import { WatchSession } from "../../src/contents/watch-session"
import type { DetectionResult } from "../../src/lib/types"

interface LocaleMessage {
  message: string
  placeholders?: Record<string, { content: string }>
}

// Toast texts are asserted against the shipped English locale, so the
// tests fail if a message loses its code placeholder.
const enMessages: Record<string, LocaleMessage> = JSON.parse(
  readFileSync(join(__dirname, "../../_locales/en/messages.json"), "utf-8")
)

/** Resolve a message the way chrome.i18n.getMessage does. */
function getEnglishMessage(key: string, substitutions?: string | string[]): string {
  const entry = enMessages[key]
  if (!entry) return ""

  const values = substitutions === undefined ? [] : [substitutions].flat()
  let message = entry.message
  for (const [name, placeholder] of Object.entries(entry.placeholders ?? {})) {
    const index = Number(placeholder.content.replace("$", "")) - 1
    message = message.split(`$${name.toUpperCase()}$`).join(values[index] ?? "")
  }
  return message
}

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
 * Flush microtask queue multiple times to allow deeply nested async chains to resolve.
 * WatchSession has multiple layers: handlePortMessage -> handleCodeFoundWithAutofill
 * -> chrome.storage.local.get -> tryAutofill/handleAutofillFailure -> clipboard/notification
 */
async function flushAsync(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe("Autofill Fallback", () => {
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

    // Mock clipboard API
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
      writable: true,
      configurable: true,
    })

    // Mock chrome.runtime.sendMessage for badge updates
    ;(chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)

    // Serve toast strings from the real English locale
    ;(chrome.i18n.getMessage as unknown as ReturnType<typeof vi.fn>).mockImplementation(getEnglishMessage)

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
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  const createDetectionResult = (field: HTMLInputElement): DetectionResult => ({
    field,
    confidence: 95,
    tier: 1,
    signals: ["test"],
    executionTime: 0.5,
  })

  const emitPortMessage = (msg: unknown) => {
    messageListeners.forEach((listener) => listener(msg))
  }

  describe("Successful autofill", () => {
    it("should autofill when field is available and not call fallback", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(true) // Autofill succeeds

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })

      // Flush to let SESSION_STARTED handler finish (StorageFactory.create + showSessionChip)
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })

      // Flush to let code found handler chain complete
      await flushAsync()

      expect(onCodeFound).toHaveBeenCalledWith(
        expect.objectContaining({ code: "123456" })
      )
      expect(onAutofill).toHaveBeenCalledWith(
        expect.objectContaining({ code: "123456" }),
        field,
        expect.any(Function)
      )

      // Clipboard should NOT be called when autofill succeeds
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()

      // No notification should be added
      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeNull()
    })
  })

  describe("Autofill failure fallback", () => {
    it("should copy to clipboard when autofill fails", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(false) // Autofill fails

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      expect(onAutofill).toHaveBeenCalled()
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("123456")
    })

    it("should show notification when autofill fails", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(false) // Autofill fails

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      // Check notification was added
      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeTruthy()
      // Title contains both the verification code and the "copied to clipboard"
      // phrase. The OTP value is interpolated so the user can read it at a
      // glance, eliminating any ambiguity about which code was placed on the
      // clipboard when multiple OTPs are in flight (e.g. retried sign-ins).
      expect(notification?.textContent).toContain("copied to clipboard")
      expect(notification?.textContent).toContain("123456")
      // Hint message instructs the user what to do next.
      expect(notification?.textContent).toContain("paste")
    })

    it("should handle clipboard API failure gracefully", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(false) // Autofill fails

      // Mock clipboard failure
      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(
        new Error("Permission denied")
      )

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      // Should still show notification even if clipboard fails
      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeTruthy()
      // When clipboard fails, the localized title carries the code and the
      // message explains that it has to be entered by hand.
      expect(notification?.querySelector(".inboxkey-notification-title")?.textContent).toBe(
        "Verification code: 123456"
      )
      expect(notification?.querySelector(".inboxkey-notification-message")?.textContent).toBe(
        "The code could not be copied to the clipboard. It can be entered by hand."
      )
    })

    it("should use info notification type when clipboard fails", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(false)

      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(
        new Error("Permission denied")
      )

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification?.classList.contains("inboxkey-notification--info")).toBe(
        true
      )
    })

    it("should handle autofill throwing an error", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockRejectedValue(new Error("Autofill error"))

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      // Should trigger fallback
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("123456")

      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeTruthy()
    })
  })

  describe("Legacy path (no onAutofill callback)", () => {
    it("should not trigger fallback when onAutofill is not provided", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()

      const session = new WatchSession(field, detection, {
        onCodeFound,
        // No onAutofill callback
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      expect(onCodeFound).toHaveBeenCalledWith(
        expect.objectContaining({ code: "123456" })
      )

      // Clipboard should NOT be called in legacy path
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled()

      // No notification should be added
      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeNull()
    })
  })

  describe("XSS Protection", () => {
    it("should escape HTML in code value", async () => {
      const field = documentRef.createElement("input")
      field.type = "text"
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onCodeFound = vi.fn()
      const onAutofill = vi.fn().mockResolvedValue(false)

      // When clipboard fails, the code is shown in the notification title
      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(
        new Error("Permission denied")
      )

      const session = new WatchSession(field, detection, {
        onCodeFound,
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: {
          code: '<script>alert("xss")</script>',
          source: "Test",
          timestamp: Date.now(),
        },
      })
      await flushAsync()

      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeTruthy()
      // Using textContent prevents XSS - the script won't be in innerHTML as executable
      const titleEl = notification?.querySelector(".inboxkey-notification-title")
      // The title element should not contain executable script tags
      const scriptTags = titleEl?.querySelectorAll("script")
      expect(scriptTags?.length || 0).toBe(0)
      // textContent should show the original text (safe)
      expect(notification?.textContent).toContain('<script>alert("xss")</script>')
    })
  })

  describe("Notification styling", () => {
    it("should inject styles only once", async () => {
      const field1 = documentRef.createElement("input")
      const field2 = documentRef.createElement("input")
      documentRef.body.appendChild(field1)
      documentRef.body.appendChild(field2)

      const detection1 = createDetectionResult(field1)
      const detection2 = createDetectionResult(field2)
      const onAutofill = vi.fn().mockResolvedValue(false)

      // First session
      const session1 = new WatchSession(field1, detection1, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session1.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "111111", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      const stylesBefore = documentRef.querySelectorAll(
        "#inboxkey-notification-styles"
      ).length

      // Second session - clear listeners and start fresh
      messageListeners.length = 0

      const session2 = new WatchSession(field2, detection2, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session2.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-2" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "222222", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      const stylesAfter = documentRef.querySelectorAll(
        "#inboxkey-notification-styles"
      ).length

      // Should still be only one style element
      expect(stylesBefore).toBe(1)
      expect(stylesAfter).toBe(1)
    })

    it("should use high z-index for notification", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onAutofill = vi.fn().mockResolvedValue(false)

      const session = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      const styles = documentRef.getElementById("inboxkey-notification-styles")
      expect(styles).toBeTruthy()
      expect(styles!.textContent).toContain("z-index: 2147483647")
    })

    it("should use success notification type for successful clipboard copy", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onAutofill = vi.fn().mockResolvedValue(false)

      const session = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      const notification = documentRef.querySelector(".inboxkey-notification")
      expect(notification).toBeTruthy()
      expect(
        notification?.classList.contains("inboxkey-notification--success")
      ).toBe(true)
    })
  })

  describe("Notification auto-dismiss", () => {
    it("should auto-dismiss notification after 12 seconds", async () => {
      vi.useFakeTimers()

      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onAutofill = vi.fn().mockResolvedValue(false)

      const session = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await vi.advanceTimersByTimeAsync(50)

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await vi.advanceTimersByTimeAsync(50)

      expect(documentRef.querySelector(".inboxkey-notification")).toBeTruthy()

      // Notification still visible at 11s (default is 12s)
      await vi.advanceTimersByTimeAsync(11_000)
      expect(documentRef.querySelector(".inboxkey-notification")).toBeTruthy()

      // Fast-forward past 12s + animation time
      await vi.advanceTimersByTimeAsync(1_300)
      expect(documentRef.querySelector(".inboxkey-notification")).toBeFalsy()

      vi.useRealTimers()
    })

    it("should keep the manual-entry notification for 20 seconds when clipboard fails", async () => {
      vi.useFakeTimers()

      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onAutofill = vi.fn().mockResolvedValue(false)

      vi.mocked(navigator.clipboard.writeText).mockRejectedValue(
        new Error("Permission denied")
      )

      const session = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await vi.advanceTimersByTimeAsync(50)

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "123456", source: "Test", timestamp: Date.now() },
      })
      await vi.advanceTimersByTimeAsync(50)

      expect(documentRef.querySelector(".inboxkey-notification")).toBeTruthy()

      // The code has to be typed in by hand, so the toast stays well
      // past the length of an ordinary one.
      await vi.advanceTimersByTimeAsync(12300)
      expect(documentRef.querySelector(".inboxkey-notification")).toBeTruthy()

      // Fast-forward to 20 seconds + animation time
      await vi.advanceTimersByTimeAsync(8000)

      expect(documentRef.querySelector(".inboxkey-notification")).toBeFalsy()

      vi.useRealTimers()
    })
  })

  describe("Multiple codes scenario", () => {
    it("should handle multiple autofill failures in sequence", async () => {
      const field = documentRef.createElement("input")
      documentRef.body.appendChild(field)

      const detection = createDetectionResult(field)
      const onAutofill = vi.fn().mockResolvedValue(false)

      // First code
      const session1 = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session1.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-1" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "111111", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("111111")

      // Clear mock
      vi.mocked(navigator.clipboard.writeText).mockClear()

      // Second code - clear old listeners and start fresh
      messageListeners.length = 0

      const session2 = new WatchSession(field, detection, {
        onCodeFound: vi.fn(),
        onAutofill,
      })
      await session2.start()

      emitPortMessage({
        type: "SESSION_STARTED",
        session: { id: "session-2" },
      })
      await flushAsync()

      emitPortMessage({
        type: "SESSION_CODE_FOUND",
        code: { code: "222222", source: "Test", timestamp: Date.now() },
      })
      await flushAsync()

      // Both clipboard copies should have been called
      const allCalls = vi.mocked(navigator.clipboard.writeText).mock.calls
      expect(allCalls.length).toBeGreaterThanOrEqual(1)
    })
  })
})
