/**
 * Background Service Worker
 * Entry point for the MV3 background service worker.
 *
 * Responsibilities:
 * - Coordinate watch sessions via SessionController
 * - Maintain keep-alive ports from content scripts
 * - Handle extension lifecycle events
 */

import {
  SessionController,
  type SessionCompletion,
  type SessionState,
} from "./session-controller"
import { PopupCacheManager } from "./popup-cache"
import { PopupMessageHandler } from "./popup-handler"
import { ErrorStateManager } from "./error-state-manager"
import { StorageFactory } from "@/lib/storage/storage-factory"
import { AsyncMutex } from "@/lib/storage/plaintext-storage"
import {
  clearLog as clearExtractionDebugLog,
  EXTRACTION_DEBUG_LOG_CLEAR_MESSAGE,
  type ExtractionDebugLogClearResponse,
} from "@/lib/services/extraction-debug-log"
import {
  SETTINGS_MUTATE_MESSAGE_TYPE,
  settingsMutationToTransform,
  type SettingsMutateMessage,
  type SettingsMutateResponse,
} from "@/lib/storage/settings-rpc"
import type { Mailbox } from "@/lib/storage/schema"
import {
  setBadgeListening,
  setBadgeSuccess,
  setBadgeNoCode,
  setBadgeCount,
  setBadgeSyncError,
  clearBadge,
} from "@/contents/badge-manager"
import { countBadgeEligible } from "@/lib/popup/popup-filters"
import { addBlacklistedDomain, removeBlacklistedDomain } from "@/lib/utils/blacklist"
import { getMessagesTabManager } from "@/lib/providers/google-messages/tab-manager"
import { SeenMessageStore } from "@/lib/services/seen-message-store"

interface StartSessionMessage {
  type: "START_SESSION"
  url: string
  expected?: {
    length?: number
    charset?: "digits" | "alnum"
  }
  timeoutSeconds?: number
  detectedChannels?: Array<'email' | 'sms'>
  /**
   * Phase 2 — quality of the channel signal. 'positive' when the field-
   * level classifier returned a known channel; 'unknown' when defaulted.
   * Optional for backward compat — absent values are treated as
   * 'positive' (preserves pre-Phase-2 behavior for any in-flight or
   * cross-version sessions).
   */
  channelEvidence?: 'positive' | 'unknown'
}

interface StopSessionMessage {
  type: "STOP_SESSION"
}

interface PingMessage {
  type: "PING"
}

type WatchPortMessage = StartSessionMessage | StopSessionMessage | PingMessage

/**
 * State of one watch-session port. A tab can have several ports at once
 * (a field replaced by another one, or frames of the same page), so the
 * session, its keep-alive timer and its completion message all belong to
 * the port that started the session, never to the tab.
 */
interface WatchPortContext {
  tabId: number
  port: chrome.runtime.Port
  /** The session this port started, while it is running. */
  sessionId?: string
  keepAliveTimer?: NodeJS.Timeout
  /** Set once the port's onDisconnect fired. */
  disconnected?: boolean
}

/** Running sessions, keyed by session ID, mapped to the port that started them. */
const sessionContexts = new Map<string, WatchPortContext>()

// One seen store for the whole worker. The session controller and the
// popup handler both persist through it; separate instances would
// overwrite each other's entries.
const seenMessageStore = new SeenMessageStore()

// Create popup cache manager and handler
const popupCacheManager = new PopupCacheManager()
const errorStateManager = new ErrorStateManager()
const popupMessageHandler = new PopupMessageHandler(
  popupCacheManager,
  errorStateManager,
  seenMessageStore
)

// One-time migration: remove legacy OAuth-Gmail and OAuth-Outlook mailboxes
// in a single read-filter-write pass so they can't race each other and
// resurrect each other's records. Both providers now use IMAP only.
// Reads raw storage to bypass schema validation (neither 'gmail' nor
// 'outlook' is a valid ProviderId after the union narrowing).
// MUST complete before serving any storage-backed requests (GET_MAILBOXES,
// TRIGGER_SYNC, etc.) to prevent the race where validated getMailboxes()
// rejects stale legacy rows.
//
// For legacy Gmail rows, we ALSO best-effort POST to Google's OAuth revoke
// endpoint to invalidate the upstream grant so the user's Google account
// stops listing this app under "Apps with access." This requires the
// access token still in the legacy record (we capture it before the write
// and never persist it again). The revoke endpoint is a public Google
// endpoint and does not require chrome.identity (which has been removed).
// Failures are swallowed: storage cleanup happens regardless, and the
// follow-up of deleting the OAuth client itself in Google Cloud Console
// remains the authoritative way to invalidate every grant for every user.
const outlookMigrationDone = (async () => {
  try {
    const raw = await chrome.storage.local.get('mailboxes_plain')
    const all: Array<{
      id: string
      providerId: string
      email?: string
      accessToken?: string
      refreshToken?: string
    }> = raw['mailboxes_plain'] || []
    const isLegacy = (m: { providerId: string }) =>
      m.providerId === 'outlook' || m.providerId === 'gmail'
    const removed = all.filter(isLegacy)
    if (removed.length === 0) return

    const kept = all.filter(m => !isLegacy(m))
    await chrome.storage.local.set({ mailboxes_plain: kept })

    for (const mb of removed) {
      // Best-effort revoke for Gmail rows so the upstream grant is invalidated.
      // Fire-and-forget so a slow or blocked oauth2.googleapis.com cannot
      // delay this IIFE, which gates GET_MAILBOXES / GET_POPUP_DATA
      // responses. Storage cleanup has already happened above.
      if (mb.providerId === 'gmail') {
        const token = mb.accessToken || mb.refreshToken
        if (typeof token === 'string' && token.length > 0) {
          const ctrl = new AbortController()
          const timeoutId = setTimeout(() => ctrl.abort(), 3000)
          const labelForLog = mb.email ?? mb.id
          fetch(
            `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              signal: ctrl.signal,
            }
          )
            .then((response) => {
              if (response.ok) {
                console.log(`[Background] Revoked legacy Gmail OAuth grant for ${labelForLog}`)
              } else {
                // 400 commonly means token was already invalidated; treat
                // 4xx as best-effort and log without escalating.
                console.warn(
                  `[Background] Gmail revoke returned HTTP ${response.status} for ${labelForLog}`
                )
              }
            })
            .catch((revokeError) => {
              console.warn(
                `[Background] Best-effort Gmail revoke failed for ${labelForLog}:`,
                revokeError
              )
            })
            .finally(() => {
              clearTimeout(timeoutId)
            })
        }
      }

      await errorStateManager.removeMailboxErrors(mb.id)
      const label = mb.providerId === 'gmail' ? 'Gmail' : 'Outlook'
      console.log(`[Background] Removed legacy ${label} OAuth mailbox: ${mb.email ?? mb.id}`)
    }
  } catch (e) {
    console.warn('[Background] Legacy OAuth migration cleanup failed:', e)
  }
})()

const sessionController = new SessionController(
  {
    onSessionUpdated: (session) => {
      deliverSessionUpdate(session)
    },
    onSessionCompleted: (session, result) => {
      deliverSessionCompletion(session, result)
    },
  },
  popupCacheManager, // Pass cache manager for updates
  seenMessageStore
)

sessionController
  .initialize()
  .then(async () => {
    console.log("[InboxKey] SessionController initialized")
    await popupCacheManager.initialize()
    console.log("[InboxKey] PopupCacheManager initialized")

    // Warm popup cache with current mailbox metadata WITHOUT wiping the
    // persisted items[]. The previous implementation called
    // `updateWithNewCodes([], ...)` here, which ran the full pipeline and
    // overwrote items[] with an empty array on every SW restart. Service
    // workers idle out frequently, so any code captured in a prior poll
    // was lost from the popup before the user could open it. The
    // persisted cache is restored by `popupCacheManager.initialize()`
    // above; here we only need to refresh the in-memory mailbox map so
    // popup projections (provider name, mailbox email) stay accurate
    // when mailboxes were added/removed while the SW was asleep.
    try {
      const storage = await StorageFactory.create()

      const mailboxes = await storage.getMailboxes()
      popupCacheManager.updateMailboxCache(mailboxes)
      console.log(
        `[InboxKey] PopupCache mailbox map refreshed (${mailboxes.length} mailboxes); items preserved`
      )

      // Update count badge with unseen items (codes + magic links).
      // Uses the same safety/freshness/score pipeline as the popup
      // display so the badge matches what the user will actually see.
      const cache = await popupCacheManager.getCache()
      const unseenCount = countBadgeEligible(cache.items ?? [], Date.now())
      if (unseenCount > 0) {
        setBadgeCount(unseenCount)
      }

      // Restore error badge if needed
      if (await errorStateManager.shouldShowBadge()) {
        console.log('[InboxKey] Restoring error badge from previous session')
        setBadgeSyncError()
      }
    } catch (error) {
      console.warn("[InboxKey] Failed to warm popup cache:", error)
    }
  })
  .catch((error) => {
    console.error("[InboxKey] Failed to initialize:", error)
  })

// Recover Google Messages tab state after service worker restarts
getMessagesTabManager().recoverFromRestart().catch((error) => {
  console.warn("[InboxKey] Failed to recover Google Messages tab state:", error)
})

// Track lifecycle across restarts
let startupTimestamp = Date.now()
let messageCount = 0
let lastMessageTimestamp = 0

console.log("[InboxKey] Service worker started at", new Date().toISOString())

// Auto-open options page on first install
chrome.runtime.onInstalled.addListener(async (details) => {
  console.log("[InboxKey] SW onInstalled fired:", details.reason)
  console.log("[InboxKey] Installation timestamp:", Date.now())

  if (details.reason === 'install') {
    chrome.tabs.create({
      url: chrome.runtime.getURL('options.html?tab=accounts')
    })
  }

  // Clean up legacy migration-related storage keys on any install/update
  // (Harmless if keys don't exist)
  await chrome.storage.local.remove([
    'masterKeySalt',
    'keyVerification',
    'lockState',
    'lastUnlockedAt',
    'autoLockTimeout',
    'migration_backup'
  ])
  await chrome.storage.sync.remove(['lockEnabled', 'lockTimeoutMinutes'])
  console.log('[InboxKey] Cleaned up legacy migration keys')
})

chrome.runtime.onStartup.addListener(async () => {
  console.log("[InboxKey] SW onStartup fired at:", new Date().toISOString())
  startupTimestamp = Date.now()

})

// V2: SessionPoller handles alarms internally via its own listener
// No need to register chrome.alarms.onAlarm listener here

// Click-to-copy for code notifications.
//
// The notifId -> code mapping lives in chrome.storage.session so it
// survives a service-worker restart. Without persistence, Chrome
// suspending the worker between notification creation and the user's
// click silently dropped the clipboard copy.
//
// Read-modify-write on the map is serialized through `notificationMapMutex`
// so that two concurrent SHOW_CODE_NOTIFICATION events (or a click firing
// between another event's get and set) can't drop an entry.
const NOTIFICATION_CODE_KEY = 'inboxkey.notificationCodes'
const notificationMapMutex = new AsyncMutex()

async function rememberNotificationCode(notifId: string, code: string): Promise<void> {
  try {
    await notificationMapMutex.runExclusive(async () => {
      const existing = await chrome.storage.session.get(NOTIFICATION_CODE_KEY)
      const map: Record<string, string> = existing[NOTIFICATION_CODE_KEY] ?? {}
      map[notifId] = code
      await chrome.storage.session.set({ [NOTIFICATION_CODE_KEY]: map })
    })
  } catch { /* best-effort */ }
}

async function consumeNotificationCode(notifId: string): Promise<string | undefined> {
  try {
    return await notificationMapMutex.runExclusive(async () => {
      const existing = await chrome.storage.session.get(NOTIFICATION_CODE_KEY)
      const map: Record<string, string> = existing[NOTIFICATION_CODE_KEY] ?? {}
      const code = map[notifId]
      if (code !== undefined) {
        delete map[notifId]
        await chrome.storage.session.set({ [NOTIFICATION_CODE_KEY]: map })
      }
      return code
    })
  } catch {
    return undefined
  }
}

chrome.notifications.onClicked.addListener((notifId) => {
  void (async () => {
    const code = await consumeNotificationCode(notifId)
    if (code) {
      try {
        // @ts-ignore -- navigator.clipboard available in SW in Chrome 105+
        navigator.clipboard.writeText(code).catch(() => {})
      } catch { /* fallback: user can still open popup */ }
    }
    chrome.notifications.clear(notifId)
  })()
})

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "watch-session") {
    return
  }

  const tabId = port.sender?.tab?.id
  if (tabId === undefined) {
    console.warn("[InboxKey] Watch port connected without tabId")
    port.disconnect()
    return
  }

  attachPort({ tabId, port })
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const now = Date.now()
  messageCount += 1

  const timeSinceStartup = now - startupTimestamp
  const timeSinceLastMessage =
    lastMessageTimestamp > 0 ? now - lastMessageTimestamp : 0

  const isFreshWake = timeSinceStartup < 100

  console.log("[InboxKey] ==========================================")
  console.log("[InboxKey] Message received:", msg.type)
  console.log("[InboxKey] Message #:", messageCount)
  console.log("[InboxKey] Timestamp:", new Date(now).toISOString())
  console.log("[InboxKey] Time since SW startup:", `${timeSinceStartup}ms`)
  console.log("[InboxKey] Time since last message:", `${timeSinceLastMessage}ms`)
  console.log("[InboxKey] Fresh wake?:", isFreshWake)
  console.log("[InboxKey] Sender tab ID:", sender.tab?.id)
  console.log("[InboxKey] Sender URL:", sender.url)
  console.log("[InboxKey] ==========================================")

  lastMessageTimestamp = now

  // Handle badge update messages from content scripts
  if (msg.type === "UPDATE_BADGE") {
    handleBadgeUpdate(msg)
    return false
  }

  // Cross-context clear for the extraction debug log. The SW owns
  // appendEntries; routing clear through the SW keeps both writes on
  // the same module-scoped queue and avoids racing an in-flight
  // append from a concurrent options-page click.
  if (msg.type === EXTRACTION_DEBUG_LOG_CLEAR_MESSAGE) {
    ;(async () => {
      try {
        await clearExtractionDebugLog()
        const resp: ExtractionDebugLogClearResponse = { ok: true }
        sendResponse(resp)
      } catch (error) {
        const resp: ExtractionDebugLogClearResponse = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
        sendResponse(resp)
      }
    })()
    return true
  }

  // Cross-context settings mutation funnel. Callers anywhere in the
  // extension route through here so the SW's singleton PlaintextStorage
  // + mutex is the one serializer for every settings write.
  if (msg.type === SETTINGS_MUTATE_MESSAGE_TYPE) {
    const typed = msg as SettingsMutateMessage
    ;(async () => {
      try {
        const storage = await StorageFactory.create()
        await storage.mutateSettings(settingsMutationToTransform(typed.mutation))
        const resp: SettingsMutateResponse = { ok: true }
        sendResponse(resp)
      } catch (error) {
        const resp: SettingsMutateResponse = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
        sendResponse(resp)
      }
    })()
    return true // keep the port open for the async sendResponse
  }

  // Silent notification when code found but autofill failed
  if (msg.type === "SHOW_CODE_NOTIFICATION") {
    void (async () => {
      const notifId = `inboxkey-code-${Date.now()}`
      // Persist BEFORE the notification is visible so an immediate
      // click can always find the code. A fire-and-forget write would
      // leave a narrow window where the user can click a notification
      // whose code hasn't landed in chrome.storage.session yet.
      await rememberNotificationCode(notifId, msg.code)
      // Resolve the icon path from the manifest at runtime. Plasmo
      // content-hashes the icon filename in production builds (e.g.
      // `icon128.plasmo.3c1ed2d2.png`), so a hardcoded
      // `icon128.plasmo.png` would 404 and Chrome would reject the
      // create() promise with "Unable to download all specified images".
      const manifest = chrome.runtime.getManifest()
      const iconPath =
        manifest.icons?.['128'] ??
        manifest.icons?.['64'] ??
        manifest.icons?.['48']
      const iconUrl = iconPath
        ? chrome.runtime.getURL(iconPath)
        : undefined
      // Wrap in try/catch so a failed create (notifications disabled,
      // icon missing on a future Plasmo upgrade, etc.) doesn't surface
      // as an uncaught promise rejection in the user's console.
      try {
        await chrome.notifications.create(notifId, {
          type: 'basic',
          iconUrl: iconUrl ?? '',
          title: 'Verification code found',
          message: `${msg.code} -- click to copy.`,
          silent: true,
          priority: 1,
        })
      } catch (err) {
        console.warn('[InboxKey] notifications.create failed:', err)
        await consumeNotificationCode(notifId)
        return
      }
      // Auto-dismiss after 7 seconds. Consume the persisted mapping
      // even though the user didn't click, otherwise
      // chrome.storage.session accumulates orphan entries for
      // notifications that timed out.
      setTimeout(() => {
        chrome.notifications.clear(notifId)
        void consumeNotificationCode(notifId)
      }, 7000)
    })()
    return false
  }

  // Handle popup messages
  if (
    msg.type === "GET_POPUP_DATA" ||
    msg.type === "TRIGGER_SYNC" ||
    msg.type === "MARK_CODE_USED" ||
    msg.type === "MARK_CODES_SEEN" ||
    msg.type === "MARK_LINK_OPENED" ||
    msg.type === "GET_SYNC_ERROR" ||
    msg.type === "GET_MAILBOXES" ||
    msg.type === "TEST_MAILBOX_CONNECTION" ||
    msg.type === "TRIGGER_INBOX_POLL"
  ) {
    outlookMigrationDone
      .then(() => popupMessageHandler.handleMessage(msg))
      .then(sendResponse)
      .catch((error) => {
        sendResponse({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return true // Async response
  }

  // Handle mailbox management
  if (msg.type === "REMOVE_MAILBOX") {
    handleRemoveMailbox(msg, sendResponse)
    return true
  }

  if (msg.type === "STORE_IMAP_MAILBOX") {
    handleStoreImapMailbox(msg, sendResponse)
    return true
  }

  // Google Messages connect/disconnect handlers
  if (msg.type === "CONNECT_GOOGLE_MESSAGES") {
    handleConnectGoogleMessages(msg, sendResponse)
    return true
  }

  if (msg.type === "CHECK_GM_PAIRING_STATUS") {
    handleCheckGmPairingStatus(sendResponse)
    return true
  }

  if (msg.type === "CANCEL_GM_SETUP") {
    handleCancelGmSetup(sendResponse)
    return true
  }

  if (msg.type === "DISCONNECT_GOOGLE_MESSAGES") {
    handleDisconnectGoogleMessages(msg, sendResponse)
    return true
  }

  if (msg.type === "FOCUS_EXTENSION_TAB") {
    // Focus the extension's options/settings tab (used after pairing success)
    chrome.runtime.getURL('options.html')
    chrome.tabs.query({ url: chrome.runtime.getURL('options.html') + '*' }, (tabs) => {
      if (tabs.length > 0 && tabs[0].id) {
        chrome.tabs.update(tabs[0].id, { active: true })
        // Also focus the window containing the tab
        if (tabs[0].windowId) {
          chrome.windows.update(tabs[0].windowId, { focused: true })
        }
      }
    })
    sendResponse({ ok: true })
    return true
  }

  if (msg.type === "CLEAR_ALL_CODES") {
    handleClearAllCodes(sendResponse)
    return true
  }

  if (msg.type === "CLEAR_CACHE") {
    handleClearCache(sendResponse)
    return true
  }

  if (msg.type === "GET_AUTOMATION_LEVEL") {
    handleGetAutomationLevel(sendResponse)
    return true
  }

  if (msg.type === "SET_AUTOMATION_LEVEL") {
    handleSetAutomationLevel(msg, sendResponse)
    return true
  }

  if (msg.type === "SET_DOMAIN_PREFERENCE") {
    handleSetDomainPreference(msg, sendResponse)
    return true
  }

  if (msg.type === "RESET_SETTINGS") {
    handleResetSettings(sendResponse)
    return true
  }

  if (msg.type === "FETCH_CODE") {
    console.warn(
      "[InboxKey] FETCH_CODE is deprecated. SessionController now manages polling."
    )
    sendResponse({
      error: "FETCH_CODE_DEPRECATED",
      codes: [],
    })
    return false
  }

  console.warn("[InboxKey] Unknown message type:", msg.type)
  sendResponse({ error: "Unknown message type" })
  return false
})

// Provide idle logging for debugging
let idleTimeout: NodeJS.Timeout | null = null
chrome.runtime.onMessage.addListener(() => {
  if (idleTimeout) {
    clearTimeout(idleTimeout)
  }

  idleTimeout = setTimeout(() => {
    console.log(
      "[InboxKey] SW has been idle for 5 seconds, may be terminated soon"
    )
  }, 5000)
})

console.log("[InboxKey] Service worker initialization complete")

/**
 * Handle badge update requests from content scripts
 */
function handleBadgeUpdate(msg: { state: string }): void {
  switch (msg.state) {
    case 'listening':
      setBadgeListening()
      break
    case 'success':
      setBadgeSuccess()
      break
    case 'no-code':
      setBadgeNoCode()
      break
    case 'clear':
      clearBadge()
      break
    default:
      console.warn('[InboxKey] Unknown badge state:', msg.state)
  }
}

/**
 * Wire up a newly connected watch-session port.
 */
function attachPort(context: WatchPortContext): void {
  const { port } = context

  port.onDisconnect.addListener(() => {
    console.log(
      `[InboxKey] Port disconnected for tab ${context.tabId}, session ${context.sessionId}`
    )
    context.disconnected = true
    stopKeepAlivePing(context)

    // GUARDRAIL 4: Cancel session on disconnect.
    // context.sessionId is the session this port started, so a port that
    // was replaced by a newer one (user switched fields) can only ever
    // cancel its own session, never the replacement's.
    if (context.sessionId) {
      sessionController.cancelSession(context.sessionId).catch((error) => {
        console.warn("[InboxKey] Failed to cancel session on disconnect:", error)
      })
    }
  })

  port.onMessage.addListener((message: WatchPortMessage) => {
    handleWatchPortMessage(context, message).catch((error) => {
      console.warn("[InboxKey] Failed handling watch-port message:", error)
    })
  })
}

/**
 * Handle messages arriving on the watch session port.
 */
async function handleWatchPortMessage(
  context: WatchPortContext,
  message: WatchPortMessage
): Promise<void> {
  const { port } = context

  if (message.type === "PING") {
    port.postMessage({ type: "PONG", timestamp: Date.now() })
    return
  }

  if (message.type === "STOP_SESSION") {
    // Only the session this port started. When that session was already
    // replaced or completed, sessionId is unset and there is nothing to
    // stop; in particular the replacement keeps running.
    if (context.sessionId) {
      const sessionId = context.sessionId
      await sessionController.cancelSession(sessionId)
      // Normally already done when the cancellation was delivered.
      sessionContexts.delete(sessionId)
      if (context.sessionId === sessionId) {
        context.sessionId = undefined
      }
    }
    return
  }

  if (message.type === "START_SESSION") {
    const expected = message.expected ?? {}
    const session = await sessionController.startSession({
      tabId: context.tabId,
      url: message.url,
      expected,
      timeoutSeconds: message.timeoutSeconds,
      detectedChannels: message.detectedChannels,
      channelEvidence: message.channelEvidence,
    })

    // Starting a session cancels the tab's previous one. If that was this
    // port's own session its mapping was removed on completion; drop a
    // leftover mapping defensively.
    if (context.sessionId) {
      sessionContexts.delete(context.sessionId)
    }

    // The port went away while the session was being started. Nobody is
    // left to receive its result, so do not leave it polling.
    if (context.disconnected) {
      await sessionController.cancelSession(session.id)
      return
    }

    context.sessionId = session.id
    sessionContexts.set(session.id, context)

    port.postMessage({
      type: "SESSION_STARTED",
      session: serializeSession(session),
      effectiveTimeoutSeconds: session.effectiveTimeout,
    })

    ensureKeepAlivePing(context)
  }
}

/**
 * Ensure we send periodic keepalive pings back to the port (mirrors content pings).
 * The timer belongs to this port's context and is cleared only through it.
 */
function ensureKeepAlivePing(context: WatchPortContext): void {
  stopKeepAlivePing(context)

  context.keepAliveTimer = setInterval(() => {
    try {
      context.port.postMessage({ type: "SERVER_KEEPALIVE", timestamp: Date.now() })
    } catch (error) {
      console.warn("[InboxKey] Failed to send keepalive:", error)
    }
  }, 10000)
}

function stopKeepAlivePing(context: WatchPortContext): void {
  if (context.keepAliveTimer) {
    clearInterval(context.keepAliveTimer)
    context.keepAliveTimer = undefined
  }
}

/**
 * Deliver intermediate session updates back to the content script if port is alive.
 */
function deliverSessionUpdate(session: SessionState): void {
  const context = sessionContexts.get(session.id)
  if (!context) {
    return
  }

  if (!context.disconnected) {
    try {
      context.port.postMessage({
        type: "SESSION_UPDATE",
        session: serializeSession(session),
      })
    } catch (error) {
      console.warn("[InboxKey] Failed delivering session update:", error)
    }
  }
}

/**
 * Deliver final session results back to the content script / tab.
 */
function deliverSessionCompletion(
  session: SessionState,
  result: SessionCompletion
): void {
  const message =
    result.status === "filled"
      ? {
          type: "SESSION_CODE_FOUND" as const,
          sessionId: session.id,
          code: result.code,
        }
      : {
          type:
            result.status === "timedout"
              ? "SESSION_TIMED_OUT"
              : "SESSION_CANCELED",
          sessionId: session.id,
        }

  const context = sessionContexts.get(session.id)

  // Post-SW-restart path: sessionContexts is in-memory only and empty
  // after Chrome wakes the worker. The session's persisted tabId still
  // lets us reach the content script, so fall through instead of
  // dropping the code on the floor.
  if (!context) {
    sendTabMessage(session.tabId, message)
    return
  }

  // Only the port that started this session is told about its outcome.
  // Another port of the same tab may already run the replacement session
  // and must not receive this session's cancellation or code.
  if (!context.disconnected) {
    try {
      context.port.postMessage(message)
    } catch (error) {
      console.warn("[InboxKey] Failed to notify via port:", error)
      sendTabMessage(context.tabId, message)
    }
  } else {
    sendTabMessage(context.tabId, message)
  }

  cleanupSessionContext(session.id, context)
}

/**
 * Remove session context mappings after completion or cancellation.
 * The context is the one that started `sessionId`; its keep-alive timer
 * is stopped only while it has not moved on to a newer session.
 */
function cleanupSessionContext(
  sessionId: string,
  context: WatchPortContext
): void {
  sessionContexts.delete(sessionId)

  if (context.sessionId === sessionId) {
    context.sessionId = undefined
    stopKeepAlivePing(context)
  }
}

/**
 * Helper to send message directly to tab when port is unavailable.
 */
function sendTabMessage(tabId: number, message: unknown): void {
  chrome.tabs.sendMessage(tabId, message, () => {
    if (chrome.runtime.lastError) {
      console.warn(
        "[InboxKey] Failed to send tab message:",
        chrome.runtime.lastError.message
      )
    }
  })
}

/**
 * Serialize session state for messaging (omit sensitive fields).
 */
function serializeSession(session: SessionState) {
  return {
    id: session.id,
    tabId: session.tabId,
    url: session.url,
    expected: session.expected,
    startedAt: session.startedAt,
    status: session.status,
    pollSchedule: session.pollSchedule,
    pollsCompleted: session.pollsCompleted,
    lastUpdated: session.lastUpdated,
  }
}

/**
 * Handle REMOVE_MAILBOX requests.
 */
function handleRemoveMailbox(msg: any, sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      // Use StorageFactory to get appropriate storage
      const storage = await StorageFactory.create()

      // Read mailbox before removal for provider-specific cleanup
      const allMailboxes = await storage.getMailboxes()
      const mailbox = allMailboxes.find(m => m.id === msg.mailboxId)
      const isImap = mailbox?.providerId === 'imap-bridge'

      // Remove from storage FIRST -- if this fails, token stays valid (safe)
      await storage.removeMailbox(msg.mailboxId)

      // Clean up any error entries for this mailbox
      await errorStateManager.removeMailboxErrors(msg.mailboxId)

      // Also remove from InboxBridge native app if IMAP.
      //
      // The uninstall flow (UninstallBridgeModal) sets skipBridgeCall=true
      // *after* a successful bridge.uninstall RPC has already wiped every
      // keychain entry and deleted accounts.json atomically. Calling
      // account.remove per account at that point would fail (state is
      // empty) and spam the console with warnings. When skipBridgeCall is
      // unset or false, we fall through to the legacy per-account path --
      // used by normal account-removal UI and by the uninstall fallback
      // for old bridges that lack bridge.uninstall entirely.
      if (isImap && mailbox?.imapAccountId && !msg.skipBridgeCall) {
        try {
          const { getNativeClient } = await import('@/lib/native-messaging')
          const client = getNativeClient()
          await client.call('account.remove', { accountId: mailbox.imapAccountId })
        } catch (e) {
          console.warn('[Background] Failed to remove from native app:', e)
        }
      }

      // Update popup cache
      const mailboxes = await storage.getMailboxes()
      await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to remove mailbox:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleRemoveMailbox unhandled rejection:", error)
  })
}

/**
 * Handle STORE_IMAP_MAILBOX requests.
 */
function handleStoreImapMailbox(msg: any, sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      // Use StorageFactory to get appropriate storage
      const storage = await StorageFactory.create()

      // Create IMAP mailbox record
      const mailbox: Mailbox = {
        id: crypto.randomUUID(),
        providerId: 'imap-bridge',
        email: msg.email,
        imapServer: msg.server,
        imapPort: msg.port,
        imapAccountId: msg.accountId,
        imapUsername: msg.email, // Default username to email
        addedAt: Date.now(),
        lastSyncedAt: 0,
      }

      await storage.addMailbox(mailbox)

      // Update popup cache with new mailbox count
      const mailboxes = await storage.getMailboxes()
      await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

      sendResponse({
        success: true,
        mailbox: { id: mailbox.id, email: mailbox.email },
      })
    } catch (error) {
      console.warn("[Background] Failed to store IMAP mailbox:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleStoreImapMailbox unhandled rejection:", error)
  })
}

/**
 * Handle CLEAR_ALL_CODES requests.
 * Note: Codes are now ephemeral (chrome.storage.session only), so this clears the popup cache.
 */
function handleClearAllCodes(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      // Clear popup cache (ephemeral codes only)
      await chrome.storage.session.remove('inboxkey.popup_cache')

      // Re-initialize empty cache
      const storage = await StorageFactory.create()
      const mailboxes = await storage.getMailboxes()
      await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to clear all codes:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleClearAllCodes unhandled rejection:", error)
  })
}

/**
 * Handle CLEAR_CACHE requests.
 */
function handleClearCache(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      // Clear session storage cache (ephemeral codes only)
      await chrome.storage.session.remove('inboxkey.popup_cache')

      // Re-warm the cache with empty codes. warmCache replaces the items
      // held in memory; updateWithNewCodes would merge and keep them.
      const storage = await StorageFactory.create()
      const mailboxes = await storage.getMailboxes()
      await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

      console.log("[Background] Popup cache cleared and refreshed")
      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to clear cache:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleClearCache unhandled rejection:", error)
  })
}

/**
 * Handle GET_AUTOMATION_LEVEL requests.
 */
function handleGetAutomationLevel(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const result = await chrome.storage.local.get('settings')
      const automationLevel = result.settings?.automationLevel || 'autofill'

      sendResponse({ success: true, level: automationLevel })
    } catch (error) {
      console.warn("[Background] Failed to get automation level:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleGetAutomationLevel unhandled rejection:", error)
  })
}

/**
 * Handle SET_AUTOMATION_LEVEL requests.
 */
function handleSetAutomationLevel(msg: any, sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const storage = await StorageFactory.create()

      // Get current settings
      const settings = await storage.getSettings()

      // Update automation level
      settings.automationLevel = msg.level

      // Save back to storage
      await chrome.storage.local.set({ settings })

      console.log(`[Background] Automation level updated to: ${msg.level}`)
      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to set automation level:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleSetAutomationLevel unhandled rejection:", error)
  })
}

/**
 * Handle SET_DOMAIN_PREFERENCE requests.
 */
function handleSetDomainPreference(msg: any, sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const storage = await StorageFactory.create()

      // Validate inputs
      if (!msg.domain || typeof msg.domain !== 'string') {
        throw new Error('Invalid domain')
      }
      if (typeof msg.enabled !== 'boolean') {
        throw new Error('Invalid enabled value')
      }

      // Set domain preference
      await storage.setDomainPreference(msg.domain, msg.enabled)

      // Sync with blacklist
      if (msg.enabled) {
        // Remove domain from blacklist (but preserve URL entries)
        await removeBlacklistedDomain(msg.domain)
        console.log(`[Background] Removed ${msg.domain} from blacklist (domain enabled)`)
      } else {
        // Add domain to blacklist
        await addBlacklistedDomain(msg.domain)
        console.log(`[Background] Added ${msg.domain} to blacklist (domain disabled)`)
      }

      console.log(`[Background] Domain preference updated: ${msg.domain} -> ${msg.enabled}`)
      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to set domain preference:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleSetDomainPreference unhandled rejection:", error)
  })
}

/**
 * Handle RESET_SETTINGS requests.
 * Resets all user settings to factory defaults.
 */
function handleResetSettings(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const { DEFAULT_SETTINGS } = await import("@/lib/storage/schema")
      // Full replace (not merge) to clear optional fields like extendedButtonDetection
      await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS } })

      console.log("[Background] Settings reset to defaults")
      sendResponse({ success: true })
    } catch (error) {
      console.warn("[Background] Failed to reset settings:", error)
      sendResponse({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleResetSettings unhandled rejection:", error)
  })
}

/**
 * Handle MARK_CODES_SEEN requests.
 */
// Removed handleMarkCodesSeen - now handled in popup-handler.ts

/**
 * Handle CONNECT_GOOGLE_MESSAGES requests.
 * Opens the Messages for Web tab, persists pending setup, and checks pairing.
 */
function handleConnectGoogleMessages(
  msg: { phoneNumber: string; repair?: boolean },
  sendResponse: (response: any) => void
) {
  ;(async () => {
    try {
      const tabManager = getMessagesTabManager()

      // If re-pairing, delete the existing google-messages mailbox first
      if (msg.repair) {
        const storage = await StorageFactory.create()
        const existing = await storage.getMailboxes()
        const gmMailbox = existing.find((m) => m.providerId === 'google-messages')
        if (gmMailbox) {
          await storage.removeMailbox(gmMailbox.id)
        }
      }

      // 1. Persist pending setup to session storage
      await tabManager.savePendingSetup({
        phoneNumber: msg.phoneNumber,
        owned: false,
        startedAt: Date.now(),
      })

      // 2. Ensure a Messages tab is open (visible for pairing)
      const tab = await tabManager.ensureTab({ forPairing: true })

      // 3. Update pending setup with tab info
      await tabManager.savePendingSetup({
        phoneNumber: msg.phoneNumber,
        tabId: tab.tabId,
        owned: tab.owned,
        startedAt: Date.now(),
      })

      // 4. Check if already paired
      const pairingStatus = await tabManager.checkPairingStatus(tab.tabId)

      if (pairingStatus === 'paired') {
        // Already paired -- save mailbox immediately
        const storage = await StorageFactory.create()

        // Enforce one-account limit
        const existing = await storage.getMailboxes()
        const hasGm = existing.some((m) => m.providerId === 'google-messages')
        if (hasGm) {
          await tabManager.clearPendingSetup()
          sendResponse({ status: 'error', error: 'A Google Messages account already exists' })
          return
        }

        const mailbox: Mailbox = {
          id: crypto.randomUUID(),
          providerId: 'google-messages',
          email: 'sms@google-messages.local',
          gmPhoneNumber: msg.phoneNumber,
          addedAt: Date.now(),
          lastSyncedAt: 0,
        }

        await storage.addMailbox(mailbox)
        await tabManager.clearPendingSetup()
        // Don't close Messages tab on pairing success --
        // settings tab is focused back, user keeps Messages open

        // Update popup cache
        const mailboxes = await storage.getMailboxes()
        await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

        sendResponse({ status: 'paired' })
      } else {
        // Not paired -- UI will poll via CHECK_GM_PAIRING_STATUS
        sendResponse({ status: 'pairing' })
      }
    } catch (error) {
      console.warn("[Background] Failed to connect Google Messages:", error)
      sendResponse({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleConnectGoogleMessages unhandled rejection:", error)
  })
}

/**
 * Handle CHECK_GM_PAIRING_STATUS requests.
 * Polls pairing state from the pending setup tab. Saves mailbox when paired.
 */
function handleCheckGmPairingStatus(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const tabManager = getMessagesTabManager()
      const pending = await tabManager.getPendingSetup()

      if (!pending) {
        sendResponse({ status: 'not-open' })
        return
      }

      if (!pending.tabId) {
        sendResponse({ status: 'unpaired' })
        return
      }

      const pairingStatus = await tabManager.checkPairingStatus(pending.tabId)

      if (pairingStatus === 'paired') {
        const storage = await StorageFactory.create()

        // Enforce one-account limit
        const existing = await storage.getMailboxes()
        const hasGm = existing.some((m) => m.providerId === 'google-messages')
        if (hasGm) {
          await tabManager.clearPendingSetup()
          await tabManager.closeIfOwned()
          sendResponse({ status: 'error', error: 'A Google Messages account already exists' })
          return
        }

        const mailbox: Mailbox = {
          id: crypto.randomUUID(),
          providerId: 'google-messages',
          email: 'sms@google-messages.local',
          gmPhoneNumber: pending.phoneNumber,
          addedAt: Date.now(),
          lastSyncedAt: 0,
        }

        await storage.addMailbox(mailbox)
        await tabManager.clearPendingSetup()
        // Don't close Messages tab on pairing success --
        // settings tab is focused back, user keeps Messages open

        // Update popup cache
        const mailboxes = await storage.getMailboxes()
        await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

        sendResponse({ status: 'paired' })
      } else {
        sendResponse({ status: 'unpaired' })
      }
    } catch (error) {
      console.warn("[Background] Failed to check GM pairing status:", error)
      sendResponse({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleCheckGmPairingStatus unhandled rejection:", error)
  })
}

/**
 * Handle CANCEL_GM_SETUP requests.
 * Cleans up pending setup and closes the tab if extension-owned.
 */
function handleCancelGmSetup(sendResponse: (response: any) => void) {
  ;(async () => {
    try {
      const tabManager = getMessagesTabManager()
      await tabManager.clearPendingSetup()
      await tabManager.closeIfOwned()
      sendResponse({ ok: true })
    } catch (error) {
      console.warn("[Background] Failed to cancel GM setup:", error)
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleCancelGmSetup unhandled rejection:", error)
  })
}

/**
 * Handle DISCONNECT_GOOGLE_MESSAGES requests.
 * Removes the Google Messages mailbox from storage.
 */
function handleDisconnectGoogleMessages(
  msg: { mailboxId: string },
  sendResponse: (response: any) => void
) {
  ;(async () => {
    try {
      const storage = await StorageFactory.create()
      await storage.removeMailbox(msg.mailboxId)

      // Clean up any error entries for this mailbox
      await errorStateManager.removeMailboxErrors(msg.mailboxId)

      // Update popup cache
      const mailboxes = await storage.getMailboxes()
      await popupCacheManager.warmCache([], mailboxes.length, mailboxes)

      sendResponse({ ok: true })
    } catch (error) {
      console.warn("[Background] Failed to disconnect Google Messages:", error)
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })().catch((error) => {
    console.error("[Background] handleDisconnectGoogleMessages unhandled rejection:", error)
  })
}
