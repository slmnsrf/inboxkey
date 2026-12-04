/**
 * Background service worker: watch-session ports.
 *
 * Every watch session is started over its own port. Several ports can
 * belong to one tab (a field replaced by another, or frames of the same
 * page), so everything a port does, and everything it is told, must be
 * bound to the session that this port started.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"

const { controllers, popupHandlerArgs, FakeSessionController, FakePopupMessageHandler } = vi.hoisted(() => {
  const controllers: any[] = []
  const popupHandlerArgs: unknown[][] = []

  // Mirrors the parts of SessionController the worker entry point uses:
  // one active session per tab, and a cancel that reports completion.
  class FakeSessionController {
    sessions = new Map<string, any>()
    counter = 0
    startGate: Promise<void> | null = null
    cancelled: string[] = []

    constructor(
      public callbacks: any,
      public popupCacheManager: unknown,
      public seenStore: unknown
    ) {
      controllers.push(this)
    }

    async initialize(): Promise<void> {}

    async startSession(params: { tabId: number; url: string; expected: unknown }) {
      for (const existing of [...this.sessions.values()]) {
        if (existing.tabId === params.tabId) {
          await this.cancelSession(existing.id)
        }
      }
      if (this.startGate) await this.startGate
      const session = {
        id: `session-${++this.counter}`,
        tabId: params.tabId,
        url: params.url,
        expected: params.expected,
        startedAt: 0,
        status: "active",
        pollSchedule: [],
        pollsCompleted: [],
        lastUpdated: 0,
        effectiveTimeout: 60,
      }
      this.sessions.set(session.id, session)
      return session
    }

    async cancelSession(sessionId: string): Promise<void> {
      const session = this.sessions.get(sessionId)
      if (!session) return
      this.cancelled.push(sessionId)
      session.status = "canceled"
      this.sessions.delete(sessionId)
      this.callbacks.onSessionCompleted(session, { status: "canceled" })
    }

    complete(sessionId: string, result: unknown): void {
      const session = this.sessions.get(sessionId)
      this.sessions.delete(sessionId)
      this.callbacks.onSessionCompleted(session, result)
    }
  }

  class FakePopupMessageHandler {
    constructor(...args: unknown[]) {
      popupHandlerArgs.push(args)
    }
    async handleMessage() {
      return { success: true }
    }
  }

  return { controllers, popupHandlerArgs, FakeSessionController, FakePopupMessageHandler }
})

vi.mock("../../src/background/session-controller", () => ({
  SessionController: FakeSessionController,
}))

vi.mock("../../src/background/popup-handler", () => ({
  PopupMessageHandler: FakePopupMessageHandler,
}))

vi.mock("@/lib/storage/storage-factory", () => ({
  StorageFactory: {
    create: vi.fn(async () => ({
      getMailboxes: vi.fn().mockResolvedValue([]),
      getSettings: vi.fn().mockResolvedValue({}),
    })),
  },
}))

const onConnectListeners: Array<(port: any) => void> = []
const onMessageListeners: Array<(msg: any, sender: any, sendResponse: any) => boolean | void> = []
const tabMessages: Array<{ tabId: number; message: any }> = []

function installChromeMock(): void {
  const storageArea = () => ({
    get: vi.fn().mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  })
  global.chrome = {
    runtime: {
      onMessage: { addListener: vi.fn((fn) => onMessageListeners.push(fn)) },
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn((fn) => onConnectListeners.push(fn)) },
      sendMessage: vi.fn(),
      getURL: vi.fn((path: string) => `chrome-extension://test/${path}`),
      lastError: undefined,
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    tabs: {
      create: vi.fn(),
      sendMessage: vi.fn((tabId: number, message: any, callback?: () => void) => {
        tabMessages.push({ tabId, message })
        callback?.()
      }),
    },
    storage: {
      local: storageArea(),
      session: storageArea(),
      sync: storageArea(),
    },
    notifications: {
      create: vi.fn(),
      clear: vi.fn(),
      onClicked: { addListener: vi.fn() },
    },
  } as any
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(0)
}

function connectPort(tabId: number) {
  const messageListeners: Array<(message: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []
  let connected = true
  const port = {
    name: "watch-session",
    sender: { tab: { id: tabId } },
    postMessage: vi.fn((_message: any) => {
      if (!connected) throw new Error("Attempting to use a disconnected port object")
    }),
    disconnect: vi.fn(),
    onMessage: { addListener: (fn: (message: unknown) => void) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn: () => void) => disconnectListeners.push(fn) },
  }
  onConnectListeners[0](port)
  return {
    port,
    async send(message: unknown): Promise<void> {
      messageListeners.forEach((fn) => fn(message))
      await flush()
    },
    async disconnect(): Promise<void> {
      connected = false
      disconnectListeners.forEach((fn) => fn())
      await flush()
    },
    received(type: string): any[] {
      return port.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type)
    },
    startedSessionId(): string {
      const started = port.postMessage.mock.calls.map(([m]) => m).filter((m) => m.type === "SESSION_STARTED")
      return started[started.length - 1].session.id
    },
  }
}

const START = { type: "START_SESSION", url: "https://example.com/verify", expected: {} }

describe("watch-session port binding", () => {
  let controller: any

  beforeEach(async () => {
    vi.useFakeTimers()
    onConnectListeners.length = 0
    onMessageListeners.length = 0
    tabMessages.length = 0
    controllers.length = 0
    popupHandlerArgs.length = 0
    installChromeMock()
    vi.resetModules()
    await import("../../src/background/index")
    await flush()
    controller = controllers[0]
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("tells the port that started a session when a later port replaces it", async () => {
    const first = connectPort(7)
    await first.send(START)
    const firstSession = first.startedSessionId()

    const second = connectPort(7)
    await second.send(START)
    const secondSession = second.startedSessionId()

    expect(secondSession).not.toBe(firstSession)
    expect(first.received("SESSION_CANCELED")).toEqual([
      { type: "SESSION_CANCELED", sessionId: firstSession },
    ])
    // The replacement must not be told that it was cancelled.
    expect(second.received("SESSION_CANCELED")).toEqual([])
    expect(controller.sessions.has(secondSession)).toBe(true)
  })

  it("ignores STOP_SESSION from a port whose session was already replaced", async () => {
    const first = connectPort(7)
    await first.send(START)
    const second = connectPort(7)
    await second.send(START)
    const secondSession = second.startedSessionId()

    // The first field's teardown arrives after the replacement started.
    await first.send({ type: "STOP_SESSION" })

    expect(controller.cancelled).not.toContain(secondSession)
    expect(controller.sessions.has(secondSession)).toBe(true)
    expect(second.received("SESSION_CANCELED")).toEqual([])
  })

  it("keeps the replacement alive when the replaced port disconnects", async () => {
    const first = connectPort(7)
    await first.send(START)
    const second = connectPort(7)
    await second.send(START)
    const secondSession = second.startedSessionId()

    await first.disconnect()

    expect(controller.cancelled).not.toContain(secondSession)
    expect(controller.sessions.has(secondSession)).toBe(true)

    // The replacement's keep-alive timer was not cleared by the stale port.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(second.received("SERVER_KEEPALIVE")).toHaveLength(1)
    expect(first.received("SERVER_KEEPALIVE")).toEqual([])
  })

  it("delivers a found code only to the port that started the session", async () => {
    const first = connectPort(7)
    await first.send(START)
    const second = connectPort(7)
    await second.send(START)
    const secondSession = second.startedSessionId()

    const code = { code: "482913", timestamp: 1, source: "noreply@example.com - Code" }
    controller.complete(secondSession, { status: "filled", code })
    await flush()

    expect(second.received("SESSION_CODE_FOUND")).toEqual([
      { type: "SESSION_CODE_FOUND", sessionId: secondSession, code },
    ])
    expect(first.received("SESSION_CODE_FOUND")).toEqual([])
    expect(tabMessages).toEqual([])

    // The finished session's keep-alive stops.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(second.received("SERVER_KEEPALIVE")).toEqual([])
  })

  it("keeps ports of different frames in one tab independent", async () => {
    const frameA = connectPort(7)
    const frameB = connectPort(7)
    await frameA.send(START)
    const sessionA = frameA.startedSessionId()

    // A port that never started a session has nothing to stop or cancel.
    await frameB.send({ type: "STOP_SESSION" })
    await frameB.disconnect()

    expect(controller.cancelled).toEqual([])
    expect(controller.sessions.has(sessionA)).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(frameA.received("SERVER_KEEPALIVE")).toHaveLength(1)
  })

  it("cancels its own session on STOP_SESSION and on disconnect", async () => {
    const stopping = connectPort(7)
    await stopping.send(START)
    const stopped = stopping.startedSessionId()
    await stopping.send({ type: "STOP_SESSION" })
    expect(controller.cancelled).toEqual([stopped])

    const leaving = connectPort(8)
    await leaving.send(START)
    const left = leaving.startedSessionId()
    await leaving.disconnect()
    expect(controller.cancelled).toEqual([stopped, left])

    // No keep-alive is sent on a port that is gone.
    const postsAfterDisconnect = leaving.port.postMessage.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(leaving.port.postMessage.mock.calls.length).toBe(postsAfterDisconnect)
  })

  it("cancels a session whose port disconnected while it was being started", async () => {
    let releaseStart!: () => void
    controller.startGate = new Promise<void>((resolve) => { releaseStart = resolve })

    const impatient = connectPort(7)
    await impatient.send(START)
    await impatient.disconnect()
    expect(controller.sessions.size).toBe(0)

    controller.startGate = null
    releaseStart()
    await flush()

    expect(controller.sessions.size).toBe(0)
    expect(controller.cancelled).toEqual(["session-1"])
  })
})

describe("background wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    onConnectListeners.length = 0
    onMessageListeners.length = 0
    tabMessages.length = 0
    controllers.length = 0
    popupHandlerArgs.length = 0
    installChromeMock()
    vi.resetModules()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("gives the session controller and the popup handler the same seen store", async () => {
    const { SeenMessageStore } = await import("../../src/lib/services/seen-message-store")
    await import("../../src/background/index")
    await flush()

    expect(controllers).toHaveLength(1)
    expect(popupHandlerArgs).toHaveLength(1)
    const controllerStore = controllers[0].seenStore
    const popupStore = popupHandlerArgs[0][2]

    expect(controllerStore).toBeInstanceOf(SeenMessageStore)
    expect(popupStore).toBe(controllerStore)
  })

  it("clears the popup cache by replacing it, not by merging", async () => {
    const { PopupCacheManager } = await import("../../src/background/popup-cache")
    const warmCache = vi.spyOn(PopupCacheManager.prototype, "warmCache")
    const updateWithNewCodes = vi.spyOn(PopupCacheManager.prototype, "updateWithNewCodes")
    await import("../../src/background/index")
    await flush()

    for (const type of ["CLEAR_CACHE", "CLEAR_ALL_CODES"]) {
      warmCache.mockClear()
      updateWithNewCodes.mockClear()
      const sendResponse = vi.fn()
      onMessageListeners[0]({ type }, { tab: { id: 1 } }, sendResponse)
      await flush()

      expect(sendResponse).toHaveBeenCalledWith({ success: true })
      expect(chrome.storage.session.remove).toHaveBeenCalledWith("inboxkey.popup_cache")
      expect(warmCache).toHaveBeenCalledWith([], 0, [])
      expect(updateWithNewCodes).not.toHaveBeenCalled()
    }
  })
})
