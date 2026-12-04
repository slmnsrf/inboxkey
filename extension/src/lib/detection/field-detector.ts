/**
 * Two-tier verification code field detection engine (Refactored)
 *
 * NEW ARCHITECTURE (Phase 3, Task 6):
 * - 4-Layer Defense-in-Depth (Cooldown → Password → Attribute/Autocomplete → Context)
 * - Tier 1 (Fast): <0.15ms per field - detectTier1() from tier1-fast.ts
 * - Tier 2 (Deep): <0.50ms per field - detectTier2() from tier2-deep.ts
 *
 * This module is now a thin orchestration layer that:
 * 1. Manages cooldown registry singleton
 * 2. Collects visible input fields
 * 3. Delegates to tier1-fast → tier2-deep
 * 4. Converts new result format to legacy DetectionResult for backward compatibility
 *
 * BACKWARD COMPATIBILITY:
 * - Public API unchanged (detectVerificationField, detectAllFields, FieldDetector)
 * - Return type unchanged (DetectionResult)
 * - All existing call sites continue to work
 */

import type { DetectionResult } from '../types'
import { createCooldownRegistry, type CooldownRegistry } from './cooldown-registry'
import { detectTier1, type Tier1Result } from './tier1-fast'
import { detectTier2, type Tier2Result } from './tier2-deep'
import { isRelevantInputType } from './patterns'
import { detectSplitInputGroup } from './split-input-detector'

// ═══════════════════════════════════════════════════════════════
// Shadow-input vs visible-split-group filtering
// ═══════════════════════════════════════════════════════════════
//
// Some sites (e.g. IKEA Turkey) render a hidden "shadow" OTP input
// alongside a visible split-cell group (num1..num6). The shadow is
// visually suppressed (tiny rect / opacity 0 / transparent caret) but
// otherwise passes the basic visibility filter. Without this pass,
// Tier-1 attribute-match on the shadow's id="otp-input" wins detection
// at high confidence; the visible split group is then ignored or, in
// the dynamic path, rejected by the watch-session rate limit. The
// fill targets the shadow, IKEA's submission rejects it.
//
// Strategy: when both coexist within the same form (or root if no
// form), drop the shadow from the candidate set so the visible split
// group wins detection naturally. The check is gated on the same
// suppression cues used by visual-target-resolver and only fires when
// a coherent visible split group with all-visible members exists.

/** Returns true if the input has at least one CSS suppression cue. Cheap early-out. */
function isPotentiallyShadowed(input: HTMLInputElement): boolean {
  const rect = input.getBoundingClientRect()
  // Fast-pass: a normal-sized input is never a shadow.
  if (rect.width >= 30 && rect.height >= 10) {
    // Still check opacity for fully-covered shadow inputs that have layout box.
    try {
      const op = parseFloat(window.getComputedStyle(input).opacity || '1')
      if (Number.isFinite(op) && op < 0.05) return true
    } catch { /* ignore */ }
    return false
  }
  return true
}

/**
 * Returns true if `input` is a visually-suppressed shadow OTP input
 * AND a coexisting visible split-input group exists in the same form
 * (or document root if no form). When true, `input` should be filtered
 * out of detection so the visible split group can win.
 *
 * Predicate (all must hold):
 * - At least 2 of: small rect (w<30 or h<10), opacity<0.05, caretColor
 *   transparent, |letterSpacing|>=10, |textIndent|>=10. (Reuses the
 *   visual-target-resolver thresholds.)
 * - Some other input `c` in the same form (or root if no form) yields
 *   `detectSplitInputGroup(c)` with `inputs.length >= 4` AND every group
 *   member is in `allInputs` (already-visibility-filtered).
 */
export function isShadowedByVisibleSplitGroup(
  input: HTMLInputElement,
  allInputs: HTMLInputElement[]
): boolean {
  const rect = input.getBoundingClientRect()
  let cues = 0
  if (rect.width < 30 || rect.height < 10) cues++
  try {
    const style = window.getComputedStyle(input)
    const op = parseFloat(style.opacity || '1')
    if (Number.isFinite(op) && op < 0.05) cues++
    const cc = (style.caretColor || '').toLowerCase()
    if (cc === 'transparent' || cc === 'rgba(0, 0, 0, 0)') cues++
    const ls = parseFloat(style.letterSpacing || '0')
    if (Number.isFinite(ls) && ls >= 10) cues++
    const ti = Math.abs(parseFloat(style.textIndent || '0'))
    if (Number.isFinite(ti) && ti >= 10) cues++
  } catch { /* test env */ }
  if (cues < 2) return false

  const form = (input as HTMLInputElement).form
  const inScope = (c: HTMLInputElement): boolean => {
    if (form) return form.contains(c)
    const root = input.getRootNode()
    if (root instanceof Document || root instanceof ShadowRoot) {
      return root.contains(c)
    }
    return document.contains(c)
  }

  const allInputsSet = new Set(allInputs)
  for (const c of allInputs) {
    if (c === input) continue
    if (!inScope(c)) continue
    const group = detectSplitInputGroup(c)
    if (!group) continue
    if (group.inputs.length < 4) continue
    if (group.inputs.some(i => !allInputsSet.has(i))) continue
    return true
  }
  return false
}

// ═══════════════════════════════════════════════════════════════
// Cooldown Registry Singleton
// ═══════════════════════════════════════════════════════════════

/**
 * Singleton cooldown registry instance for the page
 *
 * Initialized on first use and reused across all detection calls.
 * This ensures fields are not re-checked within cooldown period.
 */
let _cooldownRegistry: CooldownRegistry | null = null

/**
 * Get or create the cooldown registry singleton
 *
 * @returns Shared cooldown registry instance
 */
function getCooldownRegistry(): CooldownRegistry {
  if (!_cooldownRegistry) {
    _cooldownRegistry = createCooldownRegistry()

    // Periodic cleanup every 5 minutes to prevent memory growth
    setInterval(() => {
      _cooldownRegistry?.cleanup()
    }, 5 * 60 * 1000)
  }
  return _cooldownRegistry
}

/**
 * Reset the cooldown registry singleton (test-only)
 *
 * Forces creation of a new cooldown registry instance on next detection call.
 * This is necessary in test environments where multiple test cases run with
 * different DOM documents but the cooldown registry persists across tests.
 *
 * IMPORTANT: Only use this in test code, never in production.
 */
export function resetCooldownRegistry(): void {
  _cooldownRegistry = null
}

// ═══════════════════════════════════════════════════════════════
// Result Format Conversion (New → Legacy)
// ═══════════════════════════════════════════════════════════════

/**
 * Convert Tier1Result to legacy DetectionResult format
 *
 * Maps new result format (Tier1Result) to old format (DetectionResult)
 * for backward compatibility with existing call sites.
 *
 * @param input - The input field that was detected
 * @param result - Tier 1 detection result
 * @param executionTime - Time taken for detection (ms)
 * @returns Legacy DetectionResult format
 */
function tier1ToDetectionResult(
  input: HTMLInputElement,
  result: Tier1Result,
  executionTime: number
): DetectionResult {
  return {
    field: input,
    confidence: Math.round(result.confidence * 100), // 0.0-1.0 → 0-100
    tier: 1,
    signals: [result.reason],
    executionTime,
    detectedChannels: result.detectedChannels,
    channelEvidence: result.channelEvidence,
  }
}

/**
 * Convert Tier2Result to legacy DetectionResult format
 *
 * Maps new result format (Tier2Result) to old format (DetectionResult)
 * for backward compatibility with existing call sites.
 *
 * @param input - The input field that was detected
 * @param result - Tier 2 detection result
 * @param executionTime - Time taken for detection (ms)
 * @returns Legacy DetectionResult format
 */
function tier2ToDetectionResult(
  input: HTMLInputElement,
  result: Tier2Result,
  executionTime: number
): DetectionResult {
  return {
    field: input,
    confidence: Math.round(result.confidence * 100), // 0.0-1.0 → 0-100
    tier: 2,
    signals: [result.reason],
    executionTime,
    detectedChannels: result.detectedChannels,
    channelEvidence: result.channelEvidence,
  }
}

// ═══════════════════════════════════════════════════════════════
// Input Field Collection
// ═══════════════════════════════════════════════════════════════

/**
 * Inline `width` / `height` of exactly zero. Anchored to the start of a
 * declaration so `border-width:0`, `min-height:0` and `line-height:0.9`
 * do not count as a collapsed field.
 */
const ZERO_SIZE_INLINE_STYLE =
  /(?:^|;)\s*(?:width|height)\s*:\s*0(?:\.0+)?(?:px|em|rem|%|pt|vw|vh)?\s*(?:!important\s*)?(?:;|$)/i

function hasZeroSizeInlineStyle(inlineStyle: string): boolean {
  return ZERO_SIZE_INLINE_STYLE.test(inlineStyle)
}

/**
 * Get all potentially relevant input fields
 *
 * Filters out hidden, disabled, and zero-size fields.
 *
 * @param strictVisibility - Visibility checking mode
 *   - TRUE (production): Full visibility checks via getComputedStyle() + getBoundingClientRect()
 *   - FALSE (test mode): Basic checks only (disabled, type="hidden", inline styles)
 *                        Skips DOM APIs that may not work in test environments
 * @returns Array of visible input fields
 */
function getInputFields(strictVisibility = true): HTMLInputElement[] {
  const visibleCandidates = Array.from(
    document.querySelectorAll<HTMLInputElement>('input')
  ).filter(input => {
    // Must not be disabled
    if (input.disabled) {
      return false
    }

    if (input.readOnly || input.hidden) {
      return false
    }

    // Must be a text-entry type. Rejects radio/checkbox/button/submit/
    // file/etc. up front so a single radio with name="otp" or a
    // checkbox with autocomplete="one-time-code" can't reach Tier 1.
    if (!isRelevantInputType(input)) {
      return false
    }

    // Must not be hidden type
    if (input.type === 'hidden') {
      return false
    }

    // Check for zero-size via inline styles (works in test env)
    const inlineStyle = input.getAttribute('style') || ''
    if (hasZeroSizeInlineStyle(inlineStyle)) {
      return false
    }

    // Check for explicit hiding via inline styles (works in test env)
    // Must check before strictVisibility guard to catch display:none/visibility:hidden
    if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(inlineStyle)) {
      return false
    }

    // Visibility checks (skip in test environment where DOM APIs may not work)
    if (strictVisibility) {
      // Check computed styles (browser-only)
      const style = window.getComputedStyle(input)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false
      }

      // Check dimensions (browser-only)
      const rect = input.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return false
      }
    }

    return true
  })

  // Test mode (strictVisibility=false) bypasses the shadow-vs-split-group
  // pass: the cue check relies on getComputedStyle/rect which happy-dom
  // reports as defaults, leading to false positives in tests.
  if (!strictVisibility) return visibleCandidates

  // Cheap early-out: if no candidate looks even potentially shadowed,
  // skip the O(n*m) split-group probe entirely. Common case on most pages.
  const earlyOut = !visibleCandidates.some(i => isPotentiallyShadowed(i))
  if (earlyOut) return visibleCandidates
  return visibleCandidates.filter(
    i => !isShadowedByVisibleSplitGroup(i, visibleCandidates)
  )
}

/**
 * Find input fields within shadow DOM recursively
 *
 * @param root - Where to start
 * @param onShadowRoot - Called for every open shadow root met on the way,
 *   so a caller that walks the tree anyway can also learn where they are
 */
function findInputsInShadowDOM(
  root: Document | ShadowRoot | Element,
  onShadowRoot?: (shadowRoot: ShadowRoot) => void
): HTMLInputElement[] {
  const inputs: HTMLInputElement[] = []

  // Get regular input fields
  const regularInputs = root.querySelectorAll<HTMLInputElement>('input')
  inputs.push(...Array.from(regularInputs))

  if (root instanceof Element && root.shadowRoot) {
    onShadowRoot?.(root.shadowRoot)
    inputs.push(...findInputsInShadowDOM(root.shadowRoot, onShadowRoot))
  }

  // Traverse shadow roots recursively
  const allElements = root.querySelectorAll('*')
  for (const element of allElements) {
    // Check if element has shadow root (open shadow DOM)
    if (element.shadowRoot) {
      onShadowRoot?.(element.shadowRoot)
      const shadowInputs = findInputsInShadowDOM(element.shadowRoot, onShadowRoot)
      inputs.push(...shadowInputs)
    }
  }

  return inputs
}

/**
 * Get all input fields including shadow DOM
 */
function getAllInputFields(
  strictVisibility = true,
  onShadowRoot?: (shadowRoot: ShadowRoot) => void
): HTMLInputElement[] {
  const inputs = findInputsInShadowDOM(document, onShadowRoot)

  const visibleCandidates = inputs.filter(input => {
    // Must not be disabled
    if (input.disabled) {
      return false
    }

    if (input.readOnly || input.hidden) {
      return false
    }

    // Must be a text-entry type (see getInputFields for rationale)
    if (!isRelevantInputType(input)) {
      return false
    }

    // Must not be hidden type
    if (input.type === 'hidden') {
      return false
    }

    // Visibility checks - only when strictVisibility is enabled
    if (strictVisibility) {
      // Check computed styles
      const style = window.getComputedStyle(input)
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false
      }

      // Check for zero-size via inline styles
      const inlineStyle = input.getAttribute('style') || ''
      if (hasZeroSizeInlineStyle(inlineStyle)) {
        return false
      }

      // Check dimensions
      const rect = input.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return false
      }
    }

    return true
  })

  // Test mode bypass — see getInputFields for rationale.
  if (!strictVisibility) return visibleCandidates

  const earlyOut = !visibleCandidates.some(i => isPotentiallyShadowed(i))
  if (earlyOut) return visibleCandidates
  return visibleCandidates.filter(
    i => !isShadowedByVisibleSplitGroup(i, visibleCandidates)
  )
}

// ═══════════════════════════════════════════════════════════════
// Input Field Collection (Public)
// ═══════════════════════════════════════════════════════════════

/**
 * Get all visible relevant input fields on the page (including shadow DOM)
 *
 * Returns text-entry fields that are:
 * - Not disabled, hidden, or read-only
 * - Text-entry type (text, tel, number) — rejects radio/checkbox/button/etc
 * - Visible (not display:none, visibility:hidden, zero-size)
 *
 * Useful for detecting "is there ANY relevant input field on this page?"
 * (e.g., passwordless page detection).
 *
 * @param strictVisibility - Visibility checking mode (default: true for production)
 *   - TRUE (production): Full visibility checks via getComputedStyle() + getBoundingClientRect()
 *   - FALSE (test mode): Basic checks only, skips DOM APIs
 * @returns Array of visible relevant input fields
 */
export function getVisibleRelevantInputFields(strictVisibility = true): HTMLInputElement[] {
  return getAllInputFields(strictVisibility)
}

// ═══════════════════════════════════════════════════════════════
// Main Detection API (Public - Backward Compatible)
// ═══════════════════════════════════════════════════════════════

/**
 * Main detection function - tries Tier 1 first, falls back to Tier 2
 *
 * NEW IMPLEMENTATION (Phase 3, Task 6):
 * - Uses 4-layer defense (cooldown → password → attribute/autocomplete → context)
 * - Delegates to tier1-fast.ts and tier2-deep.ts
 * - Converts new result format to legacy DetectionResult
 *
 * BACKWARD COMPATIBLE:
 * - Same signature as old implementation
 * - Same return type (DetectionResult | null)
 * - All existing call sites continue to work
 *
 * @param options - Detection options
 * @returns Detection result or null if no verification field found
 */
export function detectVerificationField(options?: {
  strictVisibility?: boolean
}): DetectionResult | null {
  const startTime = performance.now()
  const strictVisibility = options?.strictVisibility ?? true
  const cooldown = getCooldownRegistry()

  // Get all visible input fields
  const inputs = getInputFields(strictVisibility)

  if (inputs.length === 0) {
    return null
  }

  // Try Tier 1 first (fast) on each input, remembering which inputs
  // Tier 1 definitively rejected so Tier 2 can skip them.
  const tier1Rejected = new Set<HTMLInputElement>()

  for (const input of inputs) {
    const tier1Result = detectTier1(input, cooldown)

    if (tier1Result.detected) {
      const executionTime = performance.now() - startTime
      return tier1ToDetectionResult(input, tier1Result, executionTime)
    }

    if (tier1Result.metadata?.layer && TIER1_DEFINITIVE_REJECTIONS.has(tier1Result.metadata.layer)) {
      tier1Rejected.add(input)
    }
  }

  // Fall back to Tier 2 (deep scan) on inputs Tier 1 couldn't classify.
  for (const input of inputs) {
    if (tier1Rejected.has(input)) continue
    const tier2Result = detectTier2(input, cooldown)

    if (tier2Result.detected) {
      const executionTime = performance.now() - startTime
      return tier2ToDetectionResult(input, tier2Result, executionTime)
    }
  }

  return null
}

/**
 * Detect all potential verification fields and return ranked list
 *
 * NEW IMPLEMENTATION (Phase 3, Task 6):
 * - Uses new tier1-fast and tier2-deep modules
 * - Converts results to legacy DetectionResult format
 *
 * BACKWARD COMPATIBLE:
 * - Same signature as old implementation
 * - Same return type (DetectionResult[])
 *
 * Useful for debugging and testing.
 *
 * @param options - Detection options
 * @returns Array of detection results sorted by confidence (highest first)
 */
export function detectAllFields(options?: {
  strictVisibility?: boolean
}): DetectionResult[] {
  const results: DetectionResult[] = []
  const strictVisibility = options?.strictVisibility ?? true
  const cooldown = getCooldownRegistry()

  // Get all visible input fields
  const inputs = getInputFields(strictVisibility)

  // Tier 1 + record definitive rejections so Tier 2 doesn't reconsider
  // them. Layers: password attribute, context negative keywords, signal
  // classifier (SMS/authenticator), URL setup-page match.
  const tier1Rejected = new Set<HTMLInputElement>()
  for (const input of inputs) {
    const startTime = performance.now()
    const tier1Result = detectTier1(input, cooldown)

    if (tier1Result.detected) {
      const executionTime = performance.now() - startTime
      results.push(tier1ToDetectionResult(input, tier1Result, executionTime))
      continue
    }

    if (
      tier1Result.metadata?.layer &&
      TIER1_DEFINITIVE_REJECTIONS.has(tier1Result.metadata.layer)
    ) {
      tier1Rejected.add(input)
    }
  }

  // Try Tier 2 on remaining inputs (not yet detected, not definitively rejected)
  const detectedFields = new Set(results.map(r => r.field))
  const tier2Inputs = inputs.filter(
    input => !detectedFields.has(input) && !tier1Rejected.has(input)
  )

  for (const input of tier2Inputs) {
    const startTime = performance.now()
    const tier2Result = detectTier2(input, cooldown)

    if (tier2Result.detected) {
      const executionTime = performance.now() - startTime
      results.push(tier2ToDetectionResult(input, tier2Result, executionTime))
    }
  }

  // Sort by confidence first, then tier. A broad Tier 1 heuristic should
  // not beat a stronger Tier 2 split-input/code-context candidate.
  results.sort((a, b) => b.confidence - a.confidence || a.tier - b.tier)

  return results
}

/**
 * Layers returned by Tier-1 detection that indicate a DEFINITIVE
 * rejection - these inputs must not be reconsidered by Tier 2. Shared
 * across detectVerificationField, detectAllFields, and
 * FieldDetector.detectExisting so a Tier-2-only false positive cannot
 * slip through a production entry point.
 */
const TIER1_DEFINITIVE_REJECTIONS = new Set<string>([
  'attribute',
  'context',
  'signal-classifier-tier1',
  'url-pattern',
])

// ═══════════════════════════════════════════════════════════════
// Production-Ready Field Detector Class (Public - Backward Compatible)
// ═══════════════════════════════════════════════════════════════

/**
 * Attributes whose change can turn an input, or a container around it,
 * into a code field: Tier 1 / Tier 2 inputs (type, autocomplete, name,
 * id, maxlength, inputmode, placeholder, pattern), visibility toggles
 * (class, style, hidden, disabled, readonly) and accessible labelling.
 * SPAs commonly reveal or relabel an existing input through class
 * swaps or a late-applied placeholder.
 */
const OBSERVED_ATTRIBUTES = [
  'type',
  'autocomplete',
  'name',
  'id',
  'maxlength',
  'inputmode',
  'placeholder',
  'pattern',
  'class',
  'style',
  'disabled',
  'readonly',
  'hidden',
  'aria-label',
  'aria-labelledby',
  'aria-describedby',
]

const OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: OBSERVED_ATTRIBUTES,
}

/** Trailing debounce: wait for a burst of mutations to settle. */
const MUTATION_DEBOUNCE_MS = 100

/**
 * Upper bound for the debounce. A page that mutates continuously
 * (tickers, animations, typing indicators) would otherwise postpone
 * the scan forever.
 */
const MUTATION_MAX_WAIT_MS = 500

/**
 * Cap on separately observed shadow roots. Component-heavy pages can
 * hold thousands; a code field lives in one of the first few.
 */
const MAX_OBSERVED_SHADOW_ROOTS = 200

/**
 * Production-ready field detector with dynamic detection
 *
 * NEW IMPLEMENTATION (Phase 3, Task 6):
 * - Uses new tier1-fast and tier2-deep modules
 * - Maintains same public API for backward compatibility
 *
 * Features:
 * - Detect existing fields on page load
 * - Observe DOM mutations for dynamically injected fields
 * - Debounced mutation processing for performance
 * - Shadow DOM support
 */
export class FieldDetector {
  private observer: MutationObserver | null = null
  private detectedFields: WeakSet<HTMLInputElement> = new WeakSet()
  private debounceTimer: number | null = null
  /** When the current debounce run started (for the maximum wait). */
  private debounceStartedAt: number | null = null
  private pendingMutations: Set<HTMLInputElement> = new Set()
  /**
   * Non-input elements whose attributes changed since the last flush.
   * A Set, so a container mutated many times is resolved once.
   */
  private pendingContainers: Set<HTMLElement> = new Set()
  /** Open shadow roots found so far; each needs its own observation. */
  private shadowRoots: Set<ShadowRoot> = new Set()
  /** True once a full-document walk has reported the existing shadow roots. */
  private shadowRootsDiscovered = false
  private callback: ((field: HTMLInputElement, result: DetectionResult) => void) | null = null
  private cooldown: CooldownRegistry
  private readonly handleRescanEvent = (): void => {
    this.queueAllInputsForRescan()
  }
  private readonly trackShadowRoot = (shadowRoot: ShadowRoot): void => {
    if (this.shadowRoots.has(shadowRoot)) return
    if (this.shadowRoots.size >= MAX_OBSERVED_SHADOW_ROOTS) {
      // Make room by dropping roots whose host has left the document.
      for (const known of this.shadowRoots) {
        if (!known.host.isConnected) this.shadowRoots.delete(known)
      }
      if (this.shadowRoots.size >= MAX_OBSERVED_SHADOW_ROOTS) return
    }
    this.shadowRoots.add(shadowRoot)
    // Mutations inside a shadow tree are not reported to an observer
    // on the document; the root has to be observed itself.
    this.observer?.observe(shadowRoot, OBSERVER_OPTIONS)
  }

  constructor() {
    // Create a new cooldown registry instance for this detector
    // This ensures isolation between different detector instances (e.g., in tests)
    this.cooldown = createCooldownRegistry()
  }

  /**
   * Forget a previously-detected field so it can be re-evaluated.
   *
   * detectedFields gates the mutation/focus/pageshow rescan paths so
   * we don't re-fire callbacks on inputs already handled. The cooldown
   * registry also blocks re-detection (Tier 1's first check is
   * `cooldown.isInCooldown`). Both gates are correct during the
   * lifetime of a watch session but become a trap once the session
   * ends: same DOM input + resend / retry / SPA route change can't
   * trigger a fresh detection because neither gate expires on its own
   * within the typical resend window.
   *
   * Session cleanup (in contents/index.ts) calls this so the next
   * resend or context change re-enters the detection pipeline as if
   * the field were brand new.
   */
  forgetField(field: HTMLInputElement): void {
    this.detectedFields.delete(field)
    this.cooldown.forget(field)
  }

  /**
   * Detect existing fields on page
   *
   * NOTE: This method intentionally does NOT use cooldown to allow
   * repeated detection of the same fields. This is needed for:
   * - Debugging and testing (detectExisting can be called multiple times)
   * - Manual re-scans by developer tools
   *
   * The cooldown registry is only used in the MutationObserver path
   * to prevent duplicate callbacks for dynamically added fields.
   *
   * Only the top result is remembered as handled, together with the
   * other cells when it belongs to a split-input group: callers act on
   * the first result only, so the remaining results must stay
   * detectable through the observer and rescan paths.
   *
   * @param options - Detection options
   * @returns Array of detection results
   */
  detectExisting(options?: { strictVisibility?: boolean }): DetectionResult[] {
    const strictVisibility = options?.strictVisibility ?? true
    const inputs = getAllInputFields(strictVisibility, this.trackShadowRoot)
    this.shadowRootsDiscovered = true

    if (inputs.length === 0) {
      return []
    }

    const results: DetectionResult[] = []

    // Create a temporary cooldown registry for this scan
    // This prevents detecting the same field multiple times within ONE scan,
    // but allows re-detection across multiple detectExisting() calls
    const scanCooldown = createCooldownRegistry()

    // Track Tier-1 DEFINITIVE rejections (password attr, context neg,
    // signal classifier, url-pattern) so Tier 2 doesn't reconsider
    // them - matches the guarantee in detectVerificationField and
    // detectAllFields. Without this, the production page-load path
    // could still Tier-2 re-evaluate a field a stricter Tier-1 check
    // already ruled out.
    const tier1Rejected = new Set<HTMLInputElement>()

    // Fields whose detection threw. One unexpected DOM state must not
    // abort the scan of every other field on the page.
    const failed = new Set<HTMLInputElement>()

    // Try Tier 1 first
    for (const input of inputs) {
      try {
        const startTime = performance.now()
        const tier1Result = detectTier1(input, scanCooldown)

        if (tier1Result.detected) {
          const executionTime = performance.now() - startTime
          results.push(tier1ToDetectionResult(input, tier1Result, executionTime))
          continue
        }

        if (
          tier1Result.metadata?.layer &&
          TIER1_DEFINITIVE_REJECTIONS.has(tier1Result.metadata.layer)
        ) {
          tier1Rejected.add(input)
        }
      } catch {
        failed.add(input)
      }
    }

    // Run Tier 2 on inputs NOT matched by Tier 1 and NOT definitively rejected
    const tier1MatchedFields = new Set(results.map(r => r.field))
    for (const input of inputs) {
      if (tier1MatchedFields.has(input)) continue
      if (tier1Rejected.has(input)) continue
      if (failed.has(input)) continue

      try {
        const startTime = performance.now()
        const tier2Result = detectTier2(input, scanCooldown)

        if (tier2Result.detected) {
          const executionTime = performance.now() - startTime
          results.push(tier2ToDetectionResult(input, tier2Result, executionTime))
        }
      } catch {
        // Skip this field, keep scanning the rest.
      }
    }

    // Sort by confidence first, then tier.
    results.sort((a, b) => b.confidence - a.confidence || a.tier - b.tier)

    const top = results[0]
    if (top) {
      let handled: HTMLInputElement[] = [top.field]
      try {
        handled = detectSplitInputGroup(top.field)?.inputs ?? handled
      } catch {
        // Keep the single field.
      }
      for (const field of handled) {
        this.detectedFields.add(field)
      }
    }

    return results
  }

  /**
   * Start observing for dynamically injected fields
   *
   * May be called again after stopObserving(), any number of times
   * (a page restored from the back/forward cache does exactly that).
   *
   * @param callback - Called when a new verification field is detected
   */
  startObserving(callback: (field: HTMLInputElement, result: DetectionResult) => void): void {
    if (this.observer) {
      console.warn('[FieldDetector] Already observing, stopping previous observer')
      this.stopObserving()
    }

    this.callback = callback

    this.observer = new MutationObserver((mutations) => {
      this.handleMutations(mutations)
    })

    // Observe the root element rather than <body>: a page that swaps
    // its whole <body> (full-page navigation libraries) would leave an
    // observer on the old, detached body watching nothing.
    this.observer.observe(document.documentElement ?? document, OBSERVER_OPTIONS)

    // Shadow roots already on the page. detectExisting() reports them
    // while it walks the document; walk once here only if it has not run.
    if (!this.shadowRootsDiscovered) {
      findInputsInShadowDOM(document, this.trackShadowRoot)
      this.shadowRootsDiscovered = true
    }
    for (const shadowRoot of this.shadowRoots) {
      this.observer.observe(shadowRoot, OBSERVER_OPTIONS)
    }

    window.addEventListener('focus', this.handleRescanEvent)
    window.addEventListener('pageshow', this.handleRescanEvent)
    document.addEventListener('visibilitychange', this.handleRescanEvent)
  }

  /**
   * Stop observing for dynamic fields
   */
  stopObserving(): void {
    if (this.observer) {
      this.observer.disconnect()
      this.observer = null
    }

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.debounceStartedAt = null

    window.removeEventListener('focus', this.handleRescanEvent)
    window.removeEventListener('pageshow', this.handleRescanEvent)
    document.removeEventListener('visibilitychange', this.handleRescanEvent)

    this.pendingMutations.clear()
    this.pendingContainers.clear()
    // disconnect() dropped every shadow root observation; the next
    // startObserving() has to find the roots again.
    this.shadowRoots.clear()
    this.shadowRootsDiscovered = false
    this.callback = null
  }

  /**
   * Handle mutation events (debounced)
   */
  private handleMutations(mutations: MutationRecord[]): void {
    // Skip if page is navigating away
    if (document.readyState === 'complete' && !document.hasFocus()) {
      return
    }

    // Collect new and newly-revealed input fields. This runs for every
    // mutation record on every page, so it only queues: no layout reads
    // and, for attribute changes, no subtree walk.
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        this.collectAttributeTarget(mutation.target)
        continue
      }

      for (const node of mutation.addedNodes) {
        this.collectInputFromNode(node)
      }
    }

    this.scheduleFlush()
  }

  /**
   * Queue the target of an attribute change. An input is queued itself.
   * Any other element is only remembered; whether it contains inputs is
   * looked up once per flush in resolvePendingContainers().
   */
  private collectAttributeTarget(target: Node): void {
    if (target instanceof HTMLInputElement) {
      if (!this.detectedFields.has(target)) {
        this.pendingMutations.add(target)
      }
      return
    }

    if (target instanceof HTMLElement) {
      this.pendingContainers.add(target)
    }
  }

  private collectInputFromNode(node: Node): void {
    if (node instanceof HTMLInputElement) {
      if (!this.detectedFields.has(node)) {
        this.pendingMutations.add(node)
      }
      return
    }

    if (!(node instanceof HTMLElement)) {
      return
    }

    const inputs = findInputsInShadowDOM(node, this.trackShadowRoot)
    for (const input of inputs) {
      if (!this.detectedFields.has(input)) {
        this.pendingMutations.add(input)
      }
    }
  }

  /**
   * Turn the containers whose attributes changed into queued inputs.
   *
   * A class / style / hidden change on a container can reveal the
   * inputs inside it, so those need a fresh look. Most such changes
   * happen on elements without any input (animations, hover states);
   * `querySelector` stops at the first input or reports there is none,
   * and only then is the subtree listed.
   */
  private resolvePendingContainers(): void {
    if (this.pendingContainers.size === 0) {
      return
    }

    const containers = Array.from(this.pendingContainers)
    this.pendingContainers.clear()

    for (const container of containers) {
      if (!container.isConnected) continue

      // A component that got its shadow root after it was inserted
      // (late upgrade) announces itself through a host attribute such
      // as class="hydrated". Walk it once; from then on the root is
      // observed directly.
      const ownShadowRoot = container.shadowRoot
      if (ownShadowRoot && !this.shadowRoots.has(ownShadowRoot)) {
        for (const input of findInputsInShadowDOM(container, this.trackShadowRoot)) {
          if (!this.detectedFields.has(input)) {
            this.pendingMutations.add(input)
          }
        }
      }

      if (container.querySelector('input') !== null) {
        for (const input of container.querySelectorAll<HTMLInputElement>('input')) {
          if (!this.detectedFields.has(input)) {
            this.pendingMutations.add(input)
          }
        }
      }

      // Inputs inside known shadow roots below this container (or in
      // the container's own shadow root).
      for (const shadowRoot of this.shadowRoots) {
        if (!container.contains(shadowRoot.host)) continue
        for (const input of shadowRoot.querySelectorAll<HTMLInputElement>('input')) {
          if (!this.detectedFields.has(input)) {
            this.pendingMutations.add(input)
          }
        }
      }
    }
  }

  /**
   * (Re)arm the trailing debounce, never pushing the flush further than
   * MUTATION_MAX_WAIT_MS past the first queued change.
   */
  private scheduleFlush(): void {
    if (this.pendingMutations.size === 0 && this.pendingContainers.size === 0) {
      return
    }

    const now = Date.now()
    if (this.debounceStartedAt === null) {
      this.debounceStartedAt = now
    }
    const remaining = MUTATION_MAX_WAIT_MS - (now - this.debounceStartedAt)
    const delay = Math.max(0, Math.min(MUTATION_DEBOUNCE_MS, remaining))

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null
      this.debounceStartedAt = null
      this.processPendingMutations()
    }, delay)
  }

  private queueAllInputsForRescan(): void {
    if (!this.callback) {
      return
    }

    const inputs = getAllInputFields(false, this.trackShadowRoot)
    this.shadowRootsDiscovered = true
    for (const input of inputs) {
      if (!this.detectedFields.has(input)) {
        this.pendingMutations.add(input)
      }
    }

    this.scheduleFlush()
  }

  /**
   * Process accumulated mutations
   */
  private processPendingMutations(): void {
    this.resolvePendingContainers()

    if (this.pendingMutations.size === 0) {
      return
    }

    const inputs = Array.from(this.pendingMutations)
    this.pendingMutations.clear()

    // Filter visible inputs - and require a text-entry type so dynamic
    // <input type="radio">/<input type="checkbox"> nodes can't slip
    // into Tier 1 via the mutation path (see getInputFields).
    //
    // Order matters for cost: the property checks and the cooldown
    // lookup come first, so a field that was already handled or was
    // rejected moments ago never reaches getComputedStyle() or
    // getBoundingClientRect(). Both tiers start with the same cooldown
    // check, so skipping here changes no outcome.
    //
    // The rect check mirrors getInputFields' strict visibility filter.
    // Without it, an input with display:block on itself but display:none
    // on an ancestor (parent/grandparent/modal-hide pattern) reports
    // computed display:block on itself yet renders as 0x0. IKEA's
    // hidden shadow `<input id="otp-input">` lives inside
    // `<div class="progress-modal hide">` and slipped through here
    // before this check was added, winning Tier 1 against the visible
    // split cells.
    const visibleInputs = inputs.filter(input => {
      try {
        if (this.detectedFields.has(input)) return false
        if (input.type === 'hidden') return false
        if (input.disabled || input.readOnly || input.hidden) return false
        if (!isRelevantInputType(input)) return false
        if (!input.isConnected) return false
        if (this.cooldown.isInCooldown(input)) return false
        const style = window.getComputedStyle(input)
        if (style.display === 'none' || style.visibility === 'hidden') return false
        const rect = input.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return false
        return true
      } catch {
        return false
      }
    })

    if (visibleInputs.length === 0) {
      return
    }

    // Shadow-vs-split-group filter (mirrors getInputFields/getAllInputFields).
    // Without this, the dynamic mutation path can still hand a shadow
    // input (e.g. IKEA's id="otp-input") to Tier 1 even if the visible
    // split group is already in the DOM. We use the full visible
    // document set as the scope so cells outside `pendingMutations`
    // count as "visible group members."
    //
    // Collecting that set measures every input on the page, so it is
    // only built when a candidate actually looks suppressed.
    let filtered = visibleInputs
    if (visibleInputs.some(i => isPotentiallyShadowed(i))) {
      const fullVisible = getAllInputFields(true, this.trackShadowRoot)
      filtered = visibleInputs.filter(
        i => !isShadowedByVisibleSplitGroup(i, fullVisible)
      )
    }

    if (filtered.length === 0) {
      return
    }

    // Try to detect verification fields. A field that throws, or a
    // listener that throws, must not stop the fields queued after it.
    for (const input of filtered) {
      try {
        this.detectPendingInput(input)
      } catch {
        // Skip this field, keep going.
      }
    }
  }

  /**
   * Run one queued input through Tier 1 -> Tier 2 and report a match.
   */
  private detectPendingInput(input: HTMLInputElement): void {
    const startTime = performance.now()

    // Try Tier 1 first
    const tier1Result = detectTier1(input, this.cooldown)

    if (tier1Result.detected) {
      const result = tier1ToDetectionResult(input, tier1Result, performance.now() - startTime)
      this.detectedFields.add(input)
      this.callback?.(input, result)
      return
    }

    // Try Tier 2 if Tier 1 didn't reject definitively
    if (tier1Result.metadata?.layer && TIER1_DEFINITIVE_REJECTIONS.has(tier1Result.metadata.layer)) {
      return
    }

    const tier2Result = detectTier2(input, this.cooldown)

    if (tier2Result.detected) {
      const result = tier2ToDetectionResult(input, tier2Result, performance.now() - startTime)
      this.detectedFields.add(input)
      this.callback?.(input, result)
    }
  }

  /**
   * Evaluate a single field through the Tier 1 -> Tier 2 pipeline
   *
   * Unlike detectExisting() which scans all inputs, this evaluates
   * one specific field. Used by the dynamic detection path to avoid
   * rescanning the entire page on mutation.
   *
   * @param field - The specific input field to evaluate
   * @param options - Detection options
   * @returns Detection result or null if not a verification field
   */
  evaluateField(
    field: HTMLInputElement,
    _options?: { strictVisibility?: boolean }
  ): DetectionResult | null {
    // Reject non-text-entry types up front. Single-field callers (e.g.
    // shouldBypassFocusGate, manual re-evaluation) bypass the
    // collection filters in getInputFields/getAllInputFields, so the
    // gate has to be repeated here.
    if (!isRelevantInputType(field)) {
      return null
    }

    const startTime = performance.now()

    // Try Tier 1
    const tier1Result = detectTier1(field, this.cooldown)

    if (tier1Result.detected) {
      const executionTime = performance.now() - startTime
      this.detectedFields.add(field)
      return tier1ToDetectionResult(field, tier1Result, executionTime)
    }

    // Skip Tier 2 if Tier 1 made a definitive rejection
    if (
      tier1Result.metadata?.layer === 'attribute' ||
      tier1Result.metadata?.layer === 'context' ||
      tier1Result.metadata?.layer === 'signal-classifier-tier1' ||
      tier1Result.metadata?.layer === 'url-pattern'
    ) {
      return null
    }

    // Try Tier 2
    const tier2Result = detectTier2(field, this.cooldown)

    if (tier2Result.detected) {
      const executionTime = performance.now() - startTime
      this.detectedFields.add(field)
      return tier2ToDetectionResult(field, tier2Result, executionTime)
    }

    return null
  }

  /**
   * Check if observing is active
   */
  isObserving(): boolean {
    return this.observer !== null
  }
}
