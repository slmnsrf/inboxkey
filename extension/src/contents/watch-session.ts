/**
 * Watch Session Manager
 * Coordinates long-lived sessions with the background service worker.
 *
 * The content script opens a dedicated runtime Port that keeps the service worker
 * alive during the active watch window. The background worker performs polling
 * and notifies this module whenever a matching code is found or the session times out.
 */

export const config = {
  matches: ["https://*/*"],
}

import type { DetectionResult } from "@/lib/types"
import { t } from "@/lib/i18n"
import { showNotification } from "./notification"
import { showSessionChip, type ChipHandle } from "./session-chip"
import { extractDomain, isDomainEnabled } from "@/lib/utils/domain"
import { StorageFactory } from '@/lib/storage/storage-factory'
import { findAndClickSubmitButton } from './autofill'
import { isBlacklisted } from "@/lib/utils/blacklist"
import { detectSplitInputGroup } from "@/lib/detection/split-input-detector"
import { hasEmailContext } from '@/lib/detection/email-context-guard'
import { smsFeatureEnabledCache } from '@/lib/detection/sms-feature-cache'
import { AUTOCOMPLETE_VALUES } from '@/lib/detection/patterns'
import { getMatchingAutocompleteToken } from '@/lib/detection/detection-utils'
import { POSITIVE_SIGNAL_GATE_ENABLED } from '@/lib/constants'
import { getFullAutomationSafety } from '@/lib/automation/automation-safety'
import { debugLog } from '@/lib/utils/debug-log'

/**
 * Google deliberately hides its own SMS codes from messages.google.com web.
 * Treat Google Messages as unavailable on google.com and all subdomains.
 */
function isGoogleComUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return hostname === 'google.com' || hostname.endsWith('.google.com')
  } catch {
    return false
  }
}

interface SessionCodeResult {
  code: string
  source: string
  timestamp: number
}

/**
 * Result of an autofill attempt reported by the session owner.
 * `'disabled'` means InboxKey is turned off for this site, so the code
 * must not be filled, copied or announced anywhere.
 */
export type AutofillAttemptResult = boolean | 'disabled'

interface WatchSessionCallbacks {
  onCodeFound: (result: SessionCodeResult) => void
  onTimeout?: () => void
  /**
   * Called when the session ends without a result: the background
   * canceled it, the port was lost, or the user dismissed it. Not called
   * when the owner itself calls stop().
   */
  onCanceled?: () => void
  /**
   * Called before onCanceled when the user dismissed the session with
   * Escape, so the owner can keep the field quiet for this page view.
   */
  onDismissed?: () => void
  onVetoed?: () => void  // Called when a pre-flight guardrail blocks session start
  onSessionStarted?: (sessionId: string) => void
  onAutofill?: (
    result: SessionCodeResult,
    field: HTMLInputElement,
    /** True once the session was stopped; the field must then stay untouched. */
    isStopped: () => boolean
  ) => Promise<AutofillAttemptResult>
  onCodeHandled?: () => void
}

interface ExpectedShape {
  length?: number
  charset?: "digits" | "alnum"
}

const KEEPALIVE_INTERVAL_MS = 8000

/**
 * The "extension was updated" toast is shown at most once per page. Every
 * later connection attempt fails the same way until the page is reloaded.
 */
let contextLostNotified = false

/**
 * Text of that toast, read while the page loads. Once the extension has
 * been reloaded the i18n API is gone as well, so it cannot be looked up
 * at the moment the toast is needed.
 */
const CONTEXT_LOST_TITLE = t('toast_extension_updated_title')
const CONTEXT_LOST_MESSAGE = t('toast_extension_updated_message')

/**
 * Active watch session managed in the content script.
 */
export class WatchSession {
  private port: chrome.runtime.Port | null = null
  private sessionId: string | null = null
  private keepAliveTimer: number | null = null
  private completed = false
  /** Set once start() has been entered, so it never runs twice. */
  private started = false
  /** Set by stop(). start() checks it after every await. */
  private stopped = false
  private chipHandle: ChipHandle | null = null
  /** True once the chip shows a result state that dismisses itself. */
  private chipSettled = false
  /** True while the toolbar badge shows this session as listening. */
  private badgeListening = false
  /**
   * Phase 2 — when true, SESSION_STARTED skips creating the listening
   * chip. The chip is created lazily on SESSION_CODE_FOUND if a code
   * arrives that survives the background-side strict-affinity gate.
   * Set during the START_SESSION setup based on session-level
   * channelEvidence + email-only check.
   */
  private suppressListeningChip = false
  /** Cached close callback for lazy chip creation (Phase 2). */
  private chipCloseHandler: (() => Promise<void>) | null = null
  /** Cached chip timeout for lazy chip creation (Phase 2). */
  private chipTimeoutSeconds: number = 60

  constructor(
    private readonly field: HTMLInputElement,
    private readonly detectionResult: DetectionResult,
    private readonly callbacks: WatchSessionCallbacks
  ) {}

  /**
   * Start the watch session and open a keep-alive Port to the background worker.
   */
  async start(): Promise<void> {
    if (this.started || this.stopped) {
      debugLog("[WatchSession] Session already started")
      return
    }
    this.started = true

    // Check if URL is blacklisted (before domain check)
    const currentUrl = window.location.href
    const blacklisted = await isBlacklisted(currentUrl)
    if (this.stopped) return
    if (blacklisted) {
      console.log("[WatchSession] URL is blacklisted, skipping watch session")
      this.callbacks.onVetoed?.()
      return
    }

    // Check if domain is enabled before starting session
    const domain = extractDomain(currentUrl)
    if (domain) {
      const enabled = await isDomainEnabled(domain)
      if (this.stopped) return
      if (!enabled) {
        console.log("[WatchSession] Domain is disabled, skipping watch session")
        this.callbacks.onVetoed?.()
        return
      }
    }

    const googleMessagesDisabled = isGoogleComUrl(currentUrl)

    // GUARDRAIL 1: No-mailbox check + google.com SMS-only skip
    // Skip silently if no mailboxes are connected (failure-open on error).
    // Also skip when the user has ONLY Google Messages paired on google.com:
    // Google Messages cannot surface Google's own SMS codes in the web app.
    try {
      const guardStorage = await StorageFactory.create()
      if (this.stopped) return
      const mailboxes = await guardStorage.getMailboxes()
      if (this.stopped) return
      if (mailboxes.length === 0) {
        console.log("[WatchSession] No mailboxes connected, skipping watch session")
        this.callbacks.onVetoed?.()
        return
      }
      if (googleMessagesDisabled && mailboxes.every(m => m.providerId === 'google-messages')) {
        console.log("[WatchSession] google.com + Google Messages-only: session skipped")
        this.callbacks.onVetoed?.()
        return
      }
    } catch (error) {
      console.log("[WatchSession] Failed to check mailboxes, proceeding (failure-open):", error)
    }
    if (this.stopped) return

    // GUARDRAIL 3: Email context check
    // Bypass for OTP autocomplete. Split-input alone is not enough:
    // false split groups must still pass email-context validation.
    const isOtpAutocomplete = getMatchingAutocompleteToken(this.field, AUTOCOMPLETE_VALUES) !== null

    const isSmsChannel = !googleMessagesDisabled &&
      this.detectionResult.detectedChannels?.includes('sms')
    // When a google-messages mailbox is paired, SMS is a valid source even if
    // the classifier's narrow nearbyText missed the channel label (e.g. Google
    // 2-Step Verification "idvPin" field). Mirrors the GM bypass in
    // tier1-fast.ts and tier2-deep.ts so the guardrail stays consistent.
    const gmPaired = !googleMessagesDisabled && smsFeatureEnabledCache
    // Track whether the GM bypass actually saved this session (no email context,
    // allowed only because GM is paired). This narrower flag determines whether
    // we should inject 'sms' into the session below - if email context exists,
    // we should NOT broaden the session to hybrid email+SMS for normal pages.
    let gmBypassFired = false
    if (!isOtpAutocomplete && !isSmsChannel && !gmPaired) {
      if (!hasEmailContext(this.field)) {
        console.log("[WatchSession] No email context near field, skipping watch session")
        this.callbacks.onVetoed?.()
        return
      }
    } else if (!isOtpAutocomplete && !isSmsChannel && gmPaired) {
      // GM is paired and SMS wasn't classified - only treat as SMS source if
      // the email-context guardrail would have rejected this field.
      if (!hasEmailContext(this.field)) {
        gmBypassFired = true
      }
    }

    // Filter out 'authenticator' -- background only accepts 'email' | 'sms'
    const rawActionableChannels = (this.detectionResult.detectedChannels ?? ['email'])
      .filter((ch): ch is 'email' | 'sms' => ch === 'email' || ch === 'sms')
    const actionableChannels = googleMessagesDisabled
      ? rawActionableChannels.filter(ch => ch !== 'sms')
      : [...rawActionableChannels]

    // When the GM bypass fired (no email context, allowed only because GM is
    // paired), inject 'sms' so session-controller includes the google-messages
    // adapter. Scoped to gmBypassFired so normal email-only pages don't become
    // hybrid email+SMS sessions for users with GM paired.
    if (gmBypassFired && !actionableChannels.includes('sms')) {
      actionableChannels.push('sms')
    }

    if (googleMessagesDisabled &&
        rawActionableChannels.includes('sms') &&
        actionableChannels.length === 0) {
      console.log("[WatchSession] google.com SMS-only session skipped")
      this.callbacks.onVetoed?.()
      return
    }

    // Phase 2: derive session-level channel evidence and decide whether
    // to suppress the listening chip. Evidence is 'positive' when the
    // field-level classifier returned a known channel OR when GM bypass
    // injected SMS (intentional SMS use). 'unknown' otherwise.
    //
    // The listening chip is suppressed only when (a) feature flag is on,
    // (b) evidence is 'unknown', AND (c) the session is email-only
    // (preserves SMS / hybrid / GM-bypass UX). On TOTP screens this
    // hides the listening UI entirely; if a strict-matching code later
    // arrives the background gate will pass and the chip is lazily
    // created in SESSION_CODE_FOUND.
    const detectionEvidence = this.detectionResult.channelEvidence ?? 'positive'
    const sessionChannels: Array<'email' | 'sms'> =
      actionableChannels.length > 0 ? actionableChannels : ['email']
    const sessionChannelEvidence: 'positive' | 'unknown' =
      detectionEvidence === 'positive' || gmBypassFired ? 'positive' : 'unknown'
    const isEmailOnly =
      sessionChannels.length === 1 && sessionChannels[0] === 'email'
    this.suppressListeningChip =
      POSITIVE_SIGNAL_GATE_ENABLED &&
      sessionChannelEvidence === 'unknown' &&
      isEmailOnly

    try {
      this.port = chrome.runtime.connect({ name: "watch-session" })
    } catch (error) {
      // Extension context invalidated (extension reloaded while content script still running)
      debugLog("[WatchSession] Failed to connect to background:", error)
      debugLog("[WatchSession] Extension context invalidated. Please refresh the page.")

      // Tell the user once. The session stays registered as the active
      // watch so the same field is not retried until the page reloads.
      if (!contextLostNotified) {
        contextLostNotified = true
        showNotification({
          title: CONTEXT_LOST_TITLE,
          message: CONTEXT_LOST_MESSAGE,
          type: "info",
          duration: 10000,
        })
      }

      return
    }

    this.port.onMessage.addListener(this.handlePortMessage)
    this.port.onDisconnect.addListener(this.handlePortDisconnect)

    const expected = deriveExpectedShape(this.field)

    // Load timeout setting
    const storage = await StorageFactory.create()
    if (this.stopped) return
    const settings = await storage.getSettings()
    // stop() has already closed the port; nothing was started in the background.
    if (this.stopped || !this.port) return
    const timeoutSeconds = settings.sessionTimeoutSeconds ?? 60

    try {
      this.port.postMessage({
        type: "START_SESSION",
        url: window.location.href,
        expected,
        timeoutSeconds,
        detectedChannels: sessionChannels,
        // Phase 2: explicit channel evidence — see computation above.
        channelEvidence: sessionChannelEvidence,
      })
    } catch (error) {
      debugLog("[WatchSession] Failed to send START_SESSION:", error)
      this.cleanup()
      return
    }

    this.keepAliveTimer = window.setInterval(() => {
      try {
        this.port?.postMessage({ type: "PING" })
      } catch (error) {
        console.log("[WatchSession] Failed to send keepalive ping:", error)
      }
    }, KEEPALIVE_INTERVAL_MS)
  }

  /**
   * Stop the watch session. Safe to call at any point, including while
   * start() is still running its checks. Owner callbacks are not invoked:
   * the caller decided to stop, typically because another field took over,
   * and calling back would let two fields keep replacing each other.
   */
  stop(): void {
    this.stopped = true

    if (this.port && this.sessionId) {
      try {
        this.port.postMessage({ type: "STOP_SESSION" })
      } catch {
        // Port already closed; the background cancels on disconnect.
      }
    }

    this.cleanup()
  }

  /**
   * End the session at the user's request (Escape on the watched field).
   * Only this session is dismissed. Nothing is stored, so the page stays
   * eligible for later sessions, and the owner is told through onCanceled
   * so it can release the field.
   */
  private dismiss(): void {
    if (this.completed || this.stopped) {
      return
    }

    this.stop()
    this.callbacks.onDismissed?.()
    this.callbacks.onCanceled?.()
  }

  /**
   * @returns true if the session is active and waiting for results.
   */
  isActive(): boolean {
    return !this.completed
  }

  getField(): HTMLInputElement {
    return this.field
  }

  getDetectionResult(): DetectionResult {
    return this.detectionResult
  }

  private handlePortMessage = async (message: unknown): Promise<void> => {
    if (
      typeof message !== "object" ||
      message === null ||
      typeof (message as { type?: unknown }).type !== "string"
    ) {
      return
    }

    const { type } = message as { type: string }

    switch (type) {
      case "SESSION_STARTED": {
        const session = message as {
          session: { id: string }
          effectiveTimeoutSeconds?: number
        }
        this.sessionId = session.session.id

        // Use effective timeout from background (accounts for SMS capping)
        // Falls back to settings value if not provided (backward compat)
        let chipTimeout: number
        if (session.effectiveTimeoutSeconds != null) {
          chipTimeout = session.effectiveTimeoutSeconds
        } else {
          const storage = await StorageFactory.create()
          const settings = await storage.getSettings()
          chipTimeout = settings.sessionTimeoutSeconds ?? 60
        }

        // The session may have ended while the timeout was being loaded.
        if (!this.port) return

        // Phase 2: cache chip parameters for lazy creation in
        // SESSION_CODE_FOUND when listening was suppressed.
        this.chipTimeoutSeconds = chipTimeout
        this.chipCloseHandler = async () => {
          console.log('[WatchSession] Session dismissed from the field')
          this.dismiss()
        }

        // Phase 2: skip listening UI for unknown-channel email-only
        // sessions. Chip will be created lazily on SESSION_CODE_FOUND if
        // the strict-affinity gate passes. For positive-evidence and
        // SMS / hybrid / GM-bypass sessions, show the listening chip.
        if (!this.suppressListeningChip) {
          const handle = await showSessionChip(
            this.field,
            chipTimeout,
            { onClose: this.chipCloseHandler }
          )
          if (!this.port) {
            // The session ended while the chip was being created.
            handle.hide()
            return
          }
          this.chipHandle = handle
        }
        this.updateBadge('listening')

        this.callbacks.onSessionStarted?.(session.session.id)
        break
      }

      case "SESSION_UPDATE":
      case "PONG":
      case "SERVER_KEEPALIVE": {
        // noop telemetry/keepalive messages
        break
      }

      case "SESSION_CODE_FOUND": {
        if (this.completed) return

        const payload = message as {
          code: SessionCodeResult
        }

        this.completed = true

        // Try to autofill if callback provided
        if (this.callbacks.onAutofill) {
          this.handleCodeFoundWithAutofill(payload.code)
            .catch((error) => {
              debugLog("[WatchSession] Autofill error:", error)
            })
            .finally(() => {
              try {
                this.callbacks.onCodeHandled?.()
              } finally {
                // Also removes a chip that never reached a result state.
                this.cleanup()
              }
            })
        } else {
          // Legacy path: just call onCodeFound
          this.callbacks.onCodeFound(payload.code)
          this.callbacks.onCodeHandled?.()
          this.cleanup()
        }

        break
      }

      case "SESSION_TIMED_OUT": {
        if (this.completed) return

        this.completed = true

        // V2: Update chip to timeout state and set badge to "no code"
        this.settleChip("timeout")
        this.updateBadge('no-code')

        this.callbacks.onTimeout?.()
        this.cleanup()
        break
      }

      case "SESSION_CANCELED": {
        if (this.completed) return

        this.completed = true
        this.callbacks.onCanceled?.()
        this.cleanup()
        break
      }

      default:
        debugLog("[WatchSession] Unknown port message:", message)
        break
    }
  }

  private handlePortDisconnect = (): void => {
    debugLog("[WatchSession] Port disconnected")
    // Our own cleanup() removes this listener before disconnecting, so
    // reaching this point means the background side went away.
    const interrupted = !this.completed && !this.stopped
    this.cleanup()

    if (interrupted) {
      // Report it like a cancellation so the owner releases the field and
      // a later focus or page change can start a fresh session.
      this.completed = true
      this.callbacks.onCanceled?.()
    }
  }

  /**
   * @returns false when InboxKey has been turned off for the current site.
   */
  private async isSiteEnabled(): Promise<boolean> {
    const domain = extractDomain(window.location.href)
    return domain ? isDomainEnabled(domain) : true
  }

  /** Move the chip to a result state. Result states dismiss themselves. */
  private settleChip(state: 'filled' | 'copied' | 'timeout'): void {
    if (!this.chipHandle) {
      return
    }
    this.chipHandle.update(state)
    this.chipSettled = true
  }

  /** Remove the chip immediately, without showing a result state. */
  private hideChip(): void {
    this.chipHandle?.hide()
    this.chipHandle = null
  }

  /**
   * Handle code found with autofill attempt and fallback
   */
  private async handleCodeFoundWithAutofill(
    codeResult: SessionCodeResult
  ): Promise<void> {
    console.log("[WatchSession] Code found (redacted)")

    // Check automation level from settings
    let automationLevel: string = 'autofill'
    try {
      const result = await chrome.storage.local.get('settings')
      automationLevel = result.settings?.automationLevel || 'autofill'
    } catch (error) {
      console.log("[WatchSession] Failed to load automation level:", error)
    }

    console.log(`[WatchSession] Automation level: ${automationLevel}`)

    // Settings can change while a session is running. In manual mode, or
    // once the site has been disabled, the code must not reach the page in
    // any form: no fill, no clipboard, no toast, no chip. The code remains
    // available in the popup.
    if (automationLevel === 'manual' || !(await this.isSiteEnabled())) {
      console.log("[WatchSession] Manual mode or disabled site - leaving the page untouched")
      this.hideChip()
      return
    }

    // The owner can stop this session while the settings above are being
    // read, for example because another field took over or the page
    // moved on. From then on the field is no longer this session's to
    // fill; the code stays available in the popup.
    if (this.stopped) return

    // Phase 2: lazy-create the chip if listening was suppressed.
    // The chip starts in 'listening' state and is updated to 'filled'
    // by tryAutofill. A brief flash is acceptable for the rare case
    // of an unknown-channel session that survived the gate.
    if (!this.chipHandle && this.suppressListeningChip && this.chipCloseHandler) {
      this.chipHandle = await showSessionChip(
        this.field,
        this.chipTimeoutSeconds,
        { onClose: this.chipCloseHandler }
      )
      if (this.stopped) {
        this.hideChip()
        return
      }
    }

    this.callbacks.onCodeFound(codeResult)

    let effectiveAutomationLevel = automationLevel
    if (automationLevel === 'full-automation') {
      const safety = getFullAutomationSafety({
        url: window.location.href,
        field: this.field,
      })
      if (safety.shouldDemote) {
        effectiveAutomationLevel = 'autofill'
        console.log(
          `[WatchSession] Full automation demoted to autofill (${safety.reasons.join(', ')})`
        )
      }
    }

    // Handle based on automation level
    if (effectiveAutomationLevel === 'clipboard') {
      // Clipboard-only mode: skip autofill, go straight to clipboard
      console.log("[WatchSession] Clipboard mode - skipping autofill")
      await this.handleAutofillFailure(codeResult)
      return
    }

    // Try to autofill (for 'autofill' and 'full-automation' modes)
    const outcome = await this.tryAutofill(codeResult)

    if (outcome === 'disabled') {
      // The site was disabled between the check above and the fill.
      this.hideChip()
      return
    }

    // Stopped during the fill: no submit click, no clipboard, no toast.
    if (this.stopped) return

    if (outcome === 'filled' && effectiveAutomationLevel === 'full-automation') {
      // Full automation: try to click submit button
      console.log("[WatchSession] Full automation - attempting auto-submit")
      await this.tryAutoSubmit()
    } else if (outcome === 'failed') {
      // If autofill failed, use fallback
      await this.handleAutofillFailure(codeResult)
      if (this.stopped) return
      // Silent Chrome notification (visible even if user is on another tab)
      chrome.runtime.sendMessage({
        type: 'SHOW_CODE_NOTIFICATION',
        code: codeResult.code,
      }).catch(() => { /* best effort */ })
    }
  }

  /**
   * Try to autofill the code into the field
   * @returns 'filled' on success, 'failed' if the field is not fillable,
   *          'disabled' if InboxKey is turned off for this site
   */
  private async tryAutofill(
    codeResult: SessionCodeResult
  ): Promise<'filled' | 'failed' | 'disabled'> {
    if (!this.callbacks.onAutofill) {
      return 'failed'
    }

    try {
      const result = await this.callbacks.onAutofill(codeResult, this.field, () => this.stopped)
      if (result === 'disabled') {
        console.log("[WatchSession] Site is disabled, nothing was filled")
        return 'disabled'
      }

      if (result === true) {
        console.log("[WatchSession] Autofill successful")

        // V3: Show green shimmer success state (auto-dismiss handles cleanup)
        this.settleChip('filled')
        this.updateBadge('success')
        return 'filled'
      }

      console.log("[WatchSession] Autofill failed or field not available")
      return 'failed'
    } catch (error) {
      debugLog("[WatchSession] Autofill error:", error)
      return 'failed'
    }
  }

  /**
   * Try to auto-submit the form after autofill
   */
  private async tryAutoSubmit(): Promise<void> {
    try {
      // Load extended detection setting
      const result = await chrome.storage.local.get('settings')
      const extendedDetection = result.settings?.extendedButtonDetection ?? true

      if (extendedDetection) {
        console.log('[WatchSession] Extended button detection enabled')
      }

      if (this.stopped) return

      const clicked = await findAndClickSubmitButton(this.field, extendedDetection)

      if (clicked) {
        console.log("[WatchSession] Auto-submit successful")
      } else {
        console.log("[WatchSession] No submit button found for auto-submit")
      }
    } catch (error) {
      debugLog("[WatchSession] Auto-submit failed:", error)
    }
  }

  /**
   * Handle autofill failure by copying to clipboard and showing notification
   */
  private async handleAutofillFailure(
    codeResult: SessionCodeResult
  ): Promise<void> {
    console.log("[WatchSession] Handling autofill failure with fallback")

    try {
      // Try to copy to clipboard
      await navigator.clipboard.writeText(codeResult.code)

      // Stopped while the clipboard was being written: show nothing.
      if (this.stopped) return

      // V2: Update chip to "copied" state
      this.settleChip("copied")

      // Show success notification with clipboard copy. The OTP value is
      // interpolated into the title so the user can read the code at a
      // glance and paste with confidence. The 12s default and the close
      // button keep the toast forgiving for slow paste flows without
      // turning into a nag.
      showNotification({
        title: t('toast_code_copied_with_code', codeResult.code),
        message: t('toast_code_copied_paste_hint'),
        type: "success",
      })

      console.log("[WatchSession] Code copied to clipboard and user notified")
    } catch (clipboardError) {
      debugLog("[WatchSession] Clipboard copy failed:", clipboardError)

      // Nothing was filled or copied, so the chip has no result to show.
      this.hideChip()

      // Stopped while the clipboard was being written: show nothing.
      if (this.stopped) return

      // Even if clipboard fails, show notification with code
      showNotification({
        title: t('toast_code_manual_copy_title', codeResult.code),
        message: t('toast_code_manual_copy_hint'),
        type: "info",
        duration: 20000, // The code has to be typed in by hand, so leave time for it
      })
    }
  }

  /**
   * Update badge state via background script
   */
  private updateBadge(state: 'listening' | 'success' | 'no-code' | 'clear'): void {
    this.badgeListening = state === 'listening'

    try {
      chrome.runtime.sendMessage({
        type: 'UPDATE_BADGE',
        state
      }).catch((error) => {
        console.log('[WatchSession] Failed to update badge:', error)
      })
    } catch (error) {
      // sendMessage throws synchronously once the extension context is gone.
      console.log('[WatchSession] Failed to update badge:', error)
    }
  }

  private cleanup(): void {
    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }

    if (this.port) {
      try {
        // Remove both listeners before the explicit disconnect() call.
        // Otherwise handlePortDisconnect fires again from our own
        // disconnect and re-enters cleanup() - harmless today but
        // latent source of duplicate log lines and reentrancy bugs.
        this.port.onMessage.removeListener(this.handlePortMessage)
        this.port.onDisconnect.removeListener(this.handlePortDisconnect)
        this.port.disconnect()
      } catch {
        // Ignore disconnect errors (port may already be closed)
      }
    }

    // V2: Clean up chip and badge
    if (this.chipHandle) {
      // A chip showing a result state (filled, copied, timeout) dismisses
      // itself. One that is still "listening" has nothing left to wait for
      // and is removed now, whatever ended the session.
      if (!this.chipSettled) {
        this.chipHandle.hide()
      }
      this.chipHandle = null
    }
    // The same rule for the toolbar badge: success and no-code states are
    // left visible briefly as feedback, a listening badge is cleared.
    if (this.badgeListening) {
      this.updateBadge('clear')
    }

    this.port = null
    this.sessionId = null

    if (activeWatch === this) {
      activeWatch = null
    }
  }
}

let activeWatch: WatchSession | null = null
let lastSessionCreated = 0
const SESSION_CREATION_RATE_LIMIT_MS = 1000  // Max 1 session per second

/**
 * Internal: cheap "potentially shadowed" probe for the rate-limit
 * replacement path. Intentionally less strict than the detection-side
 * `isShadowedByVisibleSplitGroup` (any cue) — the C.2 helper compounds
 * this probe with `detectSplitInputGroup(oldField) === null` and a
 * positive split-group check on the newField, which together provide
 * the precision. Kept local to avoid a content-script -> lib import
 * cycle.
 */
function isPotentiallyShadowed(input: HTMLInputElement): boolean {
  const rect = input.getBoundingClientRect()
  if (rect.width < 30 || rect.height < 10) return true
  try {
    const op = parseFloat(window.getComputedStyle(input).opacity || '1')
    if (Number.isFinite(op) && op < 0.05) return true
  } catch { /* ignore */ }
  return false
}

/**
 * Returns true when the active watch was started on a visually-shadowed
 * input and the new startWatch caller is the representative of a
 * coexisting visible split-input group. Lets the rate-limit fast-path
 * relinquish a stale shadow session in favor of the correct visible
 * one. Symmetric guard: the old field must NOT itself be a member of
 * a split group (prevents a small visible split cell from being
 * mistaken for a shadow).
 */
export function isShadowReplacement(
  oldField: HTMLInputElement,
  newField: HTMLInputElement
): boolean {
  if (oldField === newField) return false
  // isConnected also covers inputs rendered inside a shadow root.
  if (!oldField.isConnected || !newField.isConnected) return false
  if (!isPotentiallyShadowed(oldField)) return false
  // Guard: oldField must NOT itself be part of a visible split group
  // (prevents small split cell from being mistaken for a shadow).
  if (detectSplitInputGroup(oldField) !== null) return false
  // newField must be a visible split-group representative.
  const newGroup = detectSplitInputGroup(newField)
  if (!newGroup || newGroup.inputs.length < 4) return false
  return true
}

/**
 * Start watching a field for verification codes. Existing sessions are canceled.
 * Defense-in-depth: Rate limiting prevents runaway session creation bugs.
 */
export function startWatch(
  field: HTMLInputElement,
  detectionResult: DetectionResult,
  callbacks: WatchSessionCallbacks
): WatchSession {
  // DEFENSE 1: Rate limiting (catches bugs that bypass other checks)
  const now = Date.now()
  if (now - lastSessionCreated < SESSION_CREATION_RATE_LIMIT_MS) {
    if (activeWatch && isShadowReplacement(activeWatch.getField(), field)) {
      console.log('[WatchSession] Allowing rate-limited replacement: shadow → visible split group')
      const stoppedWatch = activeWatch
      activeWatch = null  // Clear FIRST so later DEFENSE 2/3 can't see stopped watch
      stoppedWatch.stop()
      // Fall through to creation path
    } else if (activeWatch) {
      console.log('[WatchSession] Reusing existing session due to rate limit')
      console.log(`[WatchSession] Last session created ${now - lastSessionCreated}ms ago (limit: ${SESSION_CREATION_RATE_LIMIT_MS}ms)`)
      return activeWatch
    } else {
      console.log('[WatchSession] No active session but rate limit triggered - allowing this session')
    }
  }

  // DEFENSE 2: Same field check
  if (activeWatch && activeWatch.getField() === field) {
    console.log('[WatchSession] Field already has active session, reusing existing session')
    return activeWatch
  }

  // DEFENSE 3: Stop existing session with diagnostic logging
  if (activeWatch) {
    console.log('[WatchSession] Stopping previous session for different field')
    console.log('[WatchSession]   Previous field:', activeWatch.getField().id || activeWatch.getField().name || '(no id)')
    console.log('[WatchSession]   New field:', field.id || field.name || '(no id)')
    activeWatch.stop()
  }

  const session = new WatchSession(field, detectionResult, {
    ...callbacks,
    onVetoed: () => {
      if (activeWatch === session) {
        activeWatch = null
      }
      callbacks.onVetoed?.()
    },
  })
  activeWatch = session
  lastSessionCreated = now
  void session.start()

  return session
}

export function getActiveWatch(): WatchSession | null {
  return activeWatch
}

export function stopActiveWatch(): void {
  if (activeWatch) {
    activeWatch.stop()
    activeWatch = null
  }
}

export function isFieldWatched(field: HTMLInputElement): boolean {
  return activeWatch?.getField() === field
}

/**
 * A `pattern` that starts with a digit class: `[0-9]{6}`, `\d*`, `^\d{6}$`,
 * `([0-9]{3})-?([0-9]{3})`.
 */
const DIGIT_CLASS_PATTERN = /^\^?\(?(?:\[0-9\]|\[\\d\]|\\d)/

/**
 * A `pattern` that explicitly admits letters: a letter range inside a
 * character class (`[A-Z0-9]`, `[a-f]`), `\w`, or a Unicode letter class.
 */
const LETTER_CLASS_PATTERN = /\[[^\]]*[A-Za-z]-[A-Za-z][^\]]*\]|\\w|\\p\{L/

/**
 * The maxLength shared by every cell of a split group, or null when the
 * cells differ (asymmetric leader) or declare none.
 */
function sharedCellMaxLength(cells: HTMLInputElement[]): number | null {
  const first = cells[0].maxLength
  if (!first || first < 1) return null
  return cells.every(cell => cell.maxLength === first) ? first : null
}

/**
 * Derive expected code shape information from an input element.
 *
 * Both fields are hints for the extractor and stay undefined unless the
 * markup states them. A guessed length or charset would hide valid codes.
 */
export function deriveExpectedShape(field: HTMLInputElement): ExpectedShape {
  const expected: ExpectedShape = {}

  // Check if field belongs to a split-input group FIRST,
  // before interpreting maxLength (which may be per-box, not total)
  const group = detectSplitInputGroup(field)
  const cells = group && group.inputs.length > 1 ? group.inputs : null
  const groupSize = cells ? cells.length : 1
  const cellMaxLength = cells ? sharedCellMaxLength(cells) : null

  if (cellMaxLength !== null && cellMaxLength > 1 && cellMaxLength !== groupSize) {
    // Every box takes the same number of characters, more than one:
    // e.g. 4 inputs with maxLength=2 hold an 8-character code.
    // Boxes whose maxLength equals the box count are the exception: that
    // is the paste-friendly convention (each box accepts the whole code),
    // so the code is still one character per box and is handled below.
    expected.length = groupSize * cellMaxLength
  } else if (field.maxLength && field.maxLength > 0) {
    if ((field.maxLength === 1 || cellMaxLength !== null) && groupSize > 1) {
      // One character per box: total code length = group size
      // e.g., maxLength=1, 6 inputs -> expected length = 6
      expected.length = groupSize
    } else {
      // Single field, or the leader of an asymmetric group: use directly
      expected.length = field.maxLength
    }
  } else if (groupSize > 1) {
    // Split group with unset maxLength (e.g., Microsoft codeEntry-0..5)
    expected.length = groupSize
  }
  // No fallback to `size`: it is a display width (browser default 20),
  // not a statement about the code.

  // The attribute is read as well because not every DOM implementation
  // reflects it on the inputMode property.
  const inputMode = (field.inputMode || field.getAttribute("inputmode") || "").toLowerCase()
  const type = field.type?.toLowerCase()
  const pattern = field.getAttribute("pattern") ?? ""
  const patternAllowsLetters = LETTER_CLASS_PATTERN.test(pattern)

  if (
    inputMode === "numeric" ||
    inputMode === "tel" ||
    type === "number" ||
    type === "tel" ||
    (DIGIT_CLASS_PATTERN.test(pattern) && !patternAllowsLetters)
  ) {
    expected.charset = "digits"
  } else if (patternAllowsLetters) {
    expected.charset = "alnum"
  }

  return expected
}
