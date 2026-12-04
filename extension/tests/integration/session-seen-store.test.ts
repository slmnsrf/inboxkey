/**
 * Integration tests: watch sessions, the seen store and delivery.
 *
 * These run the real SessionController, EmailPollingService,
 * SeenMessageStore, eligibility gate and matcher against an in-memory
 * mailbox. Only the provider adapter, storage and the extractor are
 * replaced, so the tests cover how the pieces interact:
 *
 * - a session reading a message must not hide it from another session
 * - a code is delivered to the page at most once
 * - only codes (never links) reach the page, and only from a sender
 *   that strictly matches the page
 * - session state written by an older version is still handled
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"

const mockGetMailboxes = vi.fn()
const mockUpdateMailbox = vi.fn()
const mockGetSettings = vi.fn()

vi.mock("../../src/lib/storage/storage-factory", () => ({
  StorageFactory: {
    create: vi.fn(() =>
      Promise.resolve({
        getMailboxes: mockGetMailboxes,
        updateMailbox: mockUpdateMailbox,
        getSettings: mockGetSettings,
      })
    ),
  },
}))

interface FakeEmail {
  id: string
  provider: "imap-bridge"
  mailboxId: string
  subject: string
  from: string
  receivedEpochMs: number
  text: string
}

const { inbox, listRecent } = vi.hoisted(() => {
  const inbox: unknown[] = []
  return {
    inbox,
    listRecent: vi.fn(async () => inbox.slice()),
  }
})

vi.mock("../../src/lib/services/provider-adapter", () => ({
  createAdaptersFromMailboxes: vi.fn(() =>
    Promise.resolve([{ id: "imap-bridge", mailboxId: "mbx-1", listRecent }])
  ),
}))

// Deterministic extractor: a 6-digit run is the code, an https URL is the
// link. "LINKFIRST" in the body makes the link outrank the code.
vi.mock("@inboxkey/extraction-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@inboxkey/extraction-core")>()
  return {
    ...actual,
    extractFromEmail: vi.fn((email: { subject?: string; text?: string }) => {
      const text = `${email.subject ?? ""} ${email.text ?? ""}`
      const code = text.match(/\b(\d{6})\b/)
      const link = text.match(/https:\/\/\S+/)
      return {
        otps: code ? [{ code: code[1], confidence: 0.8, charset: "digits" }] : [],
        links: link
          ? [{
              href: link[0],
              domain: new URL(link[0]).hostname,
              score: text.includes("LINKFIRST") ? 0.95 : 0.7,
              reasons: [],
            }]
          : [],
      }
    }),
  }
})

import { SessionController } from "../../src/background/session-controller"
import {
  EmailPollingService,
  type EmailLike,
  type ProviderAdapter,
} from "../../src/lib/services/email-polling-service"
import { SeenMessageStore } from "../../src/lib/services/seen-message-store"

const SESSIONS_KEY = "inboxkey.sessions"

let messageCounter = 0

function deliver(from: string, text: string, subject = "Your verification code"): FakeEmail {
  const email: FakeEmail = {
    id: `msg-${++messageCounter}`,
    provider: "imap-bridge",
    mailboxId: "mbx-1",
    subject,
    from,
    receivedEpochMs: Date.now(),
    text,
  }
  inbox.push(email)
  return email
}

function makePopupCache() {
  return {
    getCache: vi.fn().mockResolvedValue({ codes: [], links: [] }),
    updateWithNewCodes: vi.fn().mockResolvedValue(undefined),
    markCodeUsed: vi.fn().mockResolvedValue(undefined),
  }
}

function makeController(store = new SeenMessageStore()) {
  const onCompleted = vi.fn()
  const popupCache = makePopupCache()
  const controller = new SessionController(
    { onSessionCompleted: onCompleted },
    popupCache as any,
    store
  )
  const completionsFor = (sessionId: string) =>
    onCompleted.mock.calls
      .filter(([session]) => session.id === sessionId)
      .map(([, result]) => result)
  const filledCodes = () =>
    onCompleted.mock.calls
      .filter(([, result]) => result.status === "filled")
      .map(([session, result]) => ({ sessionId: session.id, code: result.code.code }))
  return { controller, onCompleted, popupCache, store, completionsFor, filledCodes }
}

/** Codes handed to the popup cache across all updateWithNewCodes calls. */
function forwardedToPopup(popupCache: ReturnType<typeof makePopupCache>): string[] {
  return popupCache.updateWithNewCodes.mock.calls.flatMap(([codes]) =>
    (codes as Array<{ code: string }>).map((c) => c.code)
  )
}

async function persistedPool(sessionId: string): Promise<Array<Record<string, unknown>>> {
  const stored = await chrome.storage.session.get(SESSIONS_KEY)
  return stored[SESSIONS_KEY]?.[sessionId]?.newArrivalCodes ?? []
}

/** Run the poll scheduled for "now" and let its async work settle. */
async function runDuePolls(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(1)
}

describe("watch sessions and the seen store", () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    inbox.length = 0
    listRecent.mockReset()
    listRecent.mockImplementation(async () => inbox.slice())
    mockGetMailboxes.mockReset()
    mockUpdateMailbox.mockReset()
    mockGetSettings.mockReset()
    mockGetMailboxes.mockResolvedValue([
      {
        id: "mbx-1",
        providerId: "imap-bridge",
        email: "user@example.com",
        addedAt: 0,
        lastSyncedAt: 0,
      },
    ])
    mockUpdateMailbox.mockResolvedValue(undefined)
    mockGetSettings.mockResolvedValue({})
    await chrome.storage.session.clear()
    ;(chrome.alarms.create as unknown as ReturnType<typeof vi.fn>).mockReset()
    ;(chrome.alarms.clear as unknown as ReturnType<typeof vi.fn>).mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("lets a second session on another site receive its own code from the same mailbox", async () => {
    const { controller, filledCodes } = makeController()
    await controller.initialize()

    const first = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()

    await vi.advanceTimersByTimeAsync(1000)
    const second = await controller.startSession({
      tabId: 2,
      url: "https://example.org/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()

    deliver("noreply@example.com", "Your verification code is 111111")
    deliver("noreply@example.org", "Your verification code is 222222")

    // First session polls (and reads both messages), then the second.
    await vi.advanceTimersByTimeAsync(4000)
    await vi.advanceTimersByTimeAsync(1100)

    expect(filledCodes()).toEqual(
      expect.arrayContaining([
        { sessionId: first.id, code: "111111" },
        { sessionId: second.id, code: "222222" },
      ])
    )
    expect(filledCodes()).toHaveLength(2)
  })

  it("delivers to the successor when a session is cancelled after it extracted the code", async () => {
    const { controller, filledCodes, completionsFor } = makeController()
    await controller.initialize()

    const first = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()

    deliver("noreply@example.com", "Your verification code is 482913")

    // Hold the first session's next poll after extraction has finished.
    let releasePoll!: () => void
    mockUpdateMailbox.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releasePoll = resolve })
    )
    await vi.advanceTimersByTimeAsync(5000)
    expect(releasePoll).toBeTypeOf("function")

    // The field is replaced: a new session starts on the same tab and
    // cancels the first one while its poll is still in flight.
    const successor = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    releasePoll()
    await runDuePolls()
    await vi.advanceTimersByTimeAsync(5000)

    expect(completionsFor(first.id)).toEqual([{ status: "canceled" }])
    expect(filledCodes()).toEqual([{ sessionId: successor.id, code: "482913" }])
  })

  it("does not deliver an already delivered code to a later session", async () => {
    const { controller, filledCodes, completionsFor } = makeController()
    await controller.initialize()

    const first = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()
    deliver("noreply@example.com", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)
    expect(filledCodes()).toEqual([{ sessionId: first.id, code: "482913" }])

    // "Resend code": a new session starts while the previous email is
    // still the newest message in the mailbox.
    await vi.advanceTimersByTimeAsync(10_000)
    const second = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()
    await vi.advanceTimersByTimeAsync(5000)
    expect(filledCodes()).toHaveLength(1)

    // The freshly sent code is still delivered.
    deliver("noreply@example.com", "Your verification code is 739104")
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([
      { sessionId: first.id, code: "482913" },
      { sessionId: second.id, code: "739104" },
    ])
    expect(completionsFor(second.id)).toHaveLength(1)
  })

  it("still delivers after a popup poll read the message and the worker restarted", async () => {
    const store = new SeenMessageStore()
    const before = makeController(store)
    await before.controller.initialize()

    const session = await before.controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()

    deliver("noreply@example.com", "Your verification code is 482913")

    // The popup polls with the shared store and reads the message first.
    const popupAdapter: ProviderAdapter = {
      id: "imap-bridge",
      mailboxId: "mbx-1",
      listRecent: async () => inbox.slice() as EmailLike[],
    }
    const popupPoll = await new EmailPollingService([popupAdapter], store).pollOnce()
    expect(popupPoll.candidates.map((c) => c.code?.value)).toEqual(["482913"])

    // Worker restart: timers and in-memory state are gone, storage stays.
    vi.clearAllTimers()
    const after = makeController(new SeenMessageStore())
    await after.controller.initialize()
    await vi.advanceTimersByTimeAsync(5000)

    expect(before.filledCodes()).toEqual([])
    expect(after.filledCodes()).toEqual([{ sessionId: session.id, code: "482913" }])
    // The popup already has this message; the session does not add it again.
    expect(forwardedToPopup(after.popupCache)).toEqual([])
  })

  it("delivers a code once when two eligible tabs poll at the same time", async () => {
    const { controller, filledCodes, completionsFor } = makeController()
    await controller.initialize()

    const tabOne = await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    const tabTwo = await controller.startSession({
      tabId: 2,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()

    deliver("noreply@example.com", "Your verification code is 482913")

    // Both polls are in flight before either receives the mailbox batch.
    let releaseBatch!: () => void
    const gate = new Promise<void>((resolve) => { releaseBatch = resolve })
    listRecent.mockImplementation(async () => {
      await gate
      return inbox.slice()
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(listRecent.mock.calls.length).toBeGreaterThanOrEqual(4)
    releaseBatch()
    await runDuePolls()
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toHaveLength(1)
    expect(filledCodes()[0].code).toBe("482913")
    const loser = filledCodes()[0].sessionId === tabOne.id ? tabTwo : tabOne
    expect(completionsFor(loser.id)).toEqual([{ status: "timedout" }])
  })

  it("leaves the message available when the poll that selected it was cancelled", async () => {
    const { controller, store } = makeController()
    await controller.initialize()

    await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()
    const email = deliver("noreply@example.com", "Your verification code is 482913")

    let releasePoll!: () => void
    mockUpdateMailbox.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releasePoll = resolve })
    )
    await vi.advanceTimersByTimeAsync(5000)
    const [active] = Object.keys((await chrome.storage.session.get(SESSIONS_KEY))[SESSIONS_KEY])
    await controller.cancelSession(active)
    releasePoll()
    await runDuePolls()

    expect(await store.hasSeen(`delivered:imap-bridge:mbx-1:${email.id}`)).toBe(false)
  })

  it("adds a message to the popup once, however many sessions read it", async () => {
    const { controller, popupCache } = makeController()
    await controller.initialize()

    // The sender does not match the page, so the code stays undelivered.
    await controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()
    deliver("noreply@example.net", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)
    expect(forwardedToPopup(popupCache)).toEqual(["482913"])

    await controller.startSession({
      tabId: 2,
      url: "https://example.org/verify",
      expected: {},
      timeoutSeconds: 10,
    })
    await runDuePolls()
    await vi.advanceTimersByTimeAsync(5000)

    expect(forwardedToPopup(popupCache)).toEqual(["482913"])
  })

  it("does not duplicate pool entries when the worker restarts mid-session", async () => {
    const store = new SeenMessageStore()
    const before = makeController(store)
    await before.controller.initialize()

    const session = await before.controller.startSession({
      tabId: 1,
      url: "https://example.com/verify",
      expected: {},
      timeoutSeconds: 15,
    })
    await runDuePolls()
    // Not eligible on this page, so it stays in the session's pool.
    const email = deliver("noreply@example.net", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)
    expect(await persistedPool(session.id)).toHaveLength(1)

    vi.clearAllTimers()
    const after = makeController(new SeenMessageStore())
    await after.controller.initialize()
    await vi.advanceTimersByTimeAsync(5000)

    const pool = await persistedPool(session.id)
    expect(pool).toHaveLength(1)
    expect(pool[0]).toMatchObject({
      code: "482913",
      provenanceKey: `imap-bridge:mbx-1:${email.id}`,
    })
    expect(after.filledCodes()).toEqual([])
  })
})

describe("what a session may send to the page", () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    inbox.length = 0
    listRecent.mockReset()
    listRecent.mockImplementation(async () => inbox.slice())
    mockGetMailboxes.mockReset()
    mockUpdateMailbox.mockReset()
    mockGetSettings.mockReset()
    mockGetMailboxes.mockResolvedValue([
      {
        id: "mbx-1",
        providerId: "imap-bridge",
        email: "user@example.com",
        addedAt: 0,
        lastSyncedAt: 0,
      },
    ])
    mockUpdateMailbox.mockResolvedValue(undefined)
    mockGetSettings.mockResolvedValue({})
    await chrome.storage.session.clear()
    ;(chrome.alarms.create as unknown as ReturnType<typeof vi.fn>).mockReset()
    ;(chrome.alarms.clear as unknown as ReturnType<typeof vi.fn>).mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function startOn(url: string, timeoutSeconds = 10) {
    const harness = makeController()
    await harness.controller.initialize()
    const session = await harness.controller.startSession({
      tabId: 1,
      url,
      expected: {},
      timeoutSeconds,
    })
    await runDuePolls()
    return { ...harness, session }
  }

  it("delivers the code of an email whose link scores higher", async () => {
    const { filledCodes, popupCache, session } = await startOn("https://example.com/verify")

    deliver(
      "noreply@example.com",
      "LINKFIRST Enter 482913 or open https://app.example.com/auth?token=abc"
    )
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([{ sessionId: session.id, code: "482913" }])
    // The popup is offered both the code and the link.
    expect(forwardedToPopup(popupCache).sort()).toEqual([
      "482913",
      "magic-link:https://app.example.com/auth?token=abc",
    ])
  })

  it("never sends a link-only email to the page", async () => {
    const { filledCodes, completionsFor, popupCache, session } = await startOn(
      "https://example.com/verify"
    )

    deliver("noreply@example.com", "Open https://app.example.com/auth?token=abc to sign in")
    await vi.advanceTimersByTimeAsync(5000)
    expect(await persistedPool(session.id)).toEqual([])
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([])
    expect(completionsFor(session.id)).toEqual([{ status: "timedout" }])
    expect(forwardedToPopup(popupCache)).toEqual([
      "magic-link:https://app.example.com/auth?token=abc",
    ])
  })

  it("keeps a weakly related sender's code in the popup and off the page", async () => {
    const { filledCodes, completionsFor, popupCache, session } = await startOn(
      "https://example.com/verify"
    )

    // The subject names the site, the sender is a different domain.
    deliver(
      "noreply@notifications.example.net",
      "Your verification code is 482913",
      "Your example verification code"
    )
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([])
    expect(completionsFor(session.id)).toEqual([{ status: "timedout" }])
    expect(forwardedToPopup(popupCache)).toEqual(["482913"])
  })

  it("delivers on a subdomain page of the sender's domain and through an audited alias", async () => {
    const sub = await startOn("https://login.example.com/verify")
    deliver("noreply@mail.example.com", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)
    expect(sub.filledCodes()).toEqual([{ sessionId: sub.session.id, code: "482913" }])

    vi.clearAllTimers()
    inbox.length = 0
    const alias = await startOn("https://login.live.com/verify")
    deliver("account-security-noreply@accountprotection.microsoft.com", "Your verification code is 739104")
    await vi.advanceTimersByTimeAsync(5000)
    expect(alias.filledCodes()).toEqual([{ sessionId: alias.session.id, code: "739104" }])
  })

  it("never writes the code to the console", async () => {
    const lines: string[] = []
    const capture = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
    }
    vi.spyOn(console, "log").mockImplementation(capture)
    vi.spyOn(console, "warn").mockImplementation(capture)
    vi.spyOn(console, "info").mockImplementation(capture)

    const { filledCodes } = await startOn("https://example.com/verify")
    deliver("noreply@example.com", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toHaveLength(1)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.filter((line) => line.includes("482913"))).toEqual([])
  })
})

describe("session state written by an older version", () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    inbox.length = 0
    listRecent.mockReset()
    listRecent.mockImplementation(async () => inbox.slice())
    mockGetMailboxes.mockReset()
    mockUpdateMailbox.mockReset()
    mockGetSettings.mockReset()
    mockGetMailboxes.mockResolvedValue([
      {
        id: "mbx-1",
        providerId: "imap-bridge",
        email: "user@example.com",
        addedAt: 0,
        lastSyncedAt: 0,
      },
    ])
    mockUpdateMailbox.mockResolvedValue(undefined)
    mockGetSettings.mockResolvedValue({})
    await chrome.storage.session.clear()
    ;(chrome.alarms.create as unknown as ReturnType<typeof vi.fn>).mockReset()
    ;(chrome.alarms.clear as unknown as ReturnType<typeof vi.fn>).mockReset()
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A session as persisted before pool entries carried a provenance key. */
  async function persistOldSession(pool: Array<Record<string, unknown>>): Promise<string> {
    const now = Date.now()
    const id = "restored-session"
    await chrome.storage.session.set({
      [SESSIONS_KEY]: {
        [id]: {
          id,
          tabId: 1,
          url: "https://example.com/verify",
          siteETLD: "example.com",
          expected: {},
          sessionStart: now,
          detectedChannels: ["email"],
          channelEvidence: "positive",
          effectiveTimeout: 10,
          startedAt: now,
          status: "active",
          pollSchedule: [now, now + 5000, now + 10000],
          pollsCompleted: [0],
          lastUpdated: now,
          smsBaseline: {},
          emailBaselineKeys: { "mbx-1": [] },
          newArrivalCodes: pool,
        },
      },
    })
    return id
  }

  it("drops restored link entries and never sends one to the page", async () => {
    const now = Date.now()
    const id = await persistOldSession([
      {
        code: "magic-link:https://app.example.com/auth?token=abc",
        timestamp: now,
        source: "noreply@example.com - Sign in",
        used: false,
        provider: "imap-bridge",
        siteMatch: "app.example.com",
        mailboxId: "mbx-1",
        senderETLD: "example.com",
        receivedAt: now,
      },
    ])

    const { controller, filledCodes, completionsFor } = makeController()
    await controller.initialize()
    await vi.advanceTimersByTimeAsync(5000)
    expect(await persistedPool(id)).toEqual([])
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([])
    expect(completionsFor(id)).toEqual([{ status: "timedout" }])
  })

  it("delivers a restored code entry that has no provenance key", async () => {
    const now = Date.now()
    const id = await persistOldSession([
      {
        code: "482913",
        timestamp: now,
        source: "noreply@example.com - Your verification code",
        used: false,
        provider: "imap-bridge",
        mailboxId: "mbx-1",
        senderETLD: "example.com",
        receivedAt: now,
      },
    ])

    const { controller, filledCodes, store } = makeController()
    await controller.initialize()
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([{ sessionId: id, code: "482913" }])
    // Nothing is recorded under a key built from a missing provenance.
    expect(await store.hasSeen("delivered:undefined")).toBe(false)
  })

  it("does not duplicate a restored entry when its message is read again", async () => {
    const now = Date.now()
    // Not eligible on this page, so the entry stays in the pool.
    const email = deliver("noreply@example.net", "Your verification code is 482913")
    const id = await persistOldSession([
      {
        code: "482913",
        timestamp: now,
        source: "noreply@example.net - Your verification code",
        used: false,
        provider: "imap-bridge",
        mailboxId: "mbx-1",
        senderETLD: "example.net",
        receivedAt: now,
      },
    ])

    const { controller } = makeController()
    await controller.initialize()
    await vi.advanceTimersByTimeAsync(5000)

    const pool = await persistedPool(id)
    expect(pool).toHaveLength(1)
    expect(pool[0].provenanceKey).toBe(`imap-bridge:mbx-1:${email.id}`)
  })

  it("tolerates a restored session without a pool or baselines", async () => {
    const now = Date.now()
    const id = "restored-minimal"
    await chrome.storage.session.set({
      [SESSIONS_KEY]: {
        [id]: {
          id,
          tabId: 1,
          url: "https://example.com/verify",
          siteETLD: "example.com",
          expected: {},
          sessionStart: now,
          startedAt: now,
          status: "active",
          pollSchedule: [now, now + 5000],
          pollsCompleted: [],
          lastUpdated: now,
        },
      },
    })

    const { controller, filledCodes } = makeController()
    await controller.initialize()
    await runDuePolls()
    deliver("noreply@example.com", "Your verification code is 482913")
    await vi.advanceTimersByTimeAsync(5000)

    expect(filledCodes()).toEqual([{ sessionId: id, code: "482913" }])
  })
})
