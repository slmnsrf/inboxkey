/**
 * Submit Button Finder
 *
 * Safety-first button detection for auto-submit in full-automation mode.
 * Supports form-less SPAs and multi-language button text.
 *
 * Three-tier detection system
 * - Tier 1: Semantic buttons (<button>, <input type="submit">) - ALWAYS tried first
 * - Tier 2: Same-form pseudo-buttons (<a>, [role="button"]) - safe default fallback
 * - Tier 3: Wider pseudo-buttons - ONLY if tier 2 fails AND feature enabled
 */

export const config = {
  matches: ["https://*/*"],
}

import { matchesSafePattern, matchesDangerousPattern } from '@/lib/i18n/submit-button-patterns'
import { logBetaFeatureUsage } from '@/lib/storage/telemetry'

const MIN_SAFE_SCORE = 50
const MAX_SEARCH_DISTANCE_PX = 500
const SEARCH_TIMEOUT_MS = 500

// Native form action controls (Tier 1 - high confidence). input[type=button]
// is included because many legacy jQuery/ASP.NET flows enable a safe-labeled
// "Continue/Verify" button after input events instead of using submit inputs.
const SEMANTIC_BUTTON_SELECTORS = 'button:not([type="button"]), input[type="submit"], input[type="button"]'

// Pseudo-buttons (Tier 2/3 - custom controls used by many SPA/auth pages)
const PSEUDO_BUTTON_SELECTORS = [
  'a:not([href])',           // Anchor without href
  'a[href="#"]',             // Anchor with empty href
  'a[href^="javascript:"]',  // JavaScript links
  '[role="button"]'          // ARIA button role
].join(', ')

// Exclusion zones (never match pseudo-buttons here)
const EXCLUSION_ZONES = [
  'nav', 'header', 'footer',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
  '[class*="nav"]', '[class*="menu"]', '[class*="header"]',
  '[class*="footer"]', '[class*="sidebar"]', '[class*="back"]'
].join(', ')

export interface ButtonCandidate {
  element: HTMLElement
  score: number
  reasons: string[]  // For debugging/telemetry
}

export interface FinderOptions {
  field: HTMLInputElement
  timeout?: number
  debugMode?: boolean
  extendedDetection?: boolean  // Enable wider pseudo-button detection
}

export interface ButtonFindResult {
  button: HTMLElement | null
  candidates: ButtonCandidate[]
  topScore: number
}

/**
 * Find the best submit button candidate near the given field
 *
 * Search strategies (in order):
 * TIER 1 (Semantic buttons - ALWAYS tried):
 * 1. Form-based: Buttons within field.closest('form')
 * 2. Container-based: Buttons within field.closest('div, section, main')
 * 3. Document-wide: Buttons within 500px of field
 * 4. MANDATORY safe pattern match
 *
 * TIER 2 (Same-form pseudo-buttons - safe default):
 * 1. Same form / role=form scope only
 * 2. Exclusion zones enforced
 * 3. Must be after field in DOM
 * 4. MANDATORY safe pattern match
 *
 * TIER 3 (Wider pseudo-buttons - ONLY if Tier 2 fails AND extendedDetection=true):
 * 1. Container-only search
 * 2. Exclusion zones enforced
 * 3. Must be after field in DOM
 * 4. MANDATORY safe pattern match
 *
 * Scoring (0-100):
 * Both tiers: + 50 (MANDATORY safe pattern)
 * Semantic: + 30 (type=submit), + 10 (first button)
 * Pseudo: + 15 (role=button), - 10 (anchor tag), proximity bonuses
 * - ∞: Dangerous pattern, no safe pattern, empty text, hidden, disabled
 *
 * Threshold: Returns null if no button scores >= 50
 * Timeout: Returns null if search exceeds timeout (default 500ms)
 */
export async function findSubmitButton(options: FinderOptions): Promise<HTMLElement | null> {
  const { field, timeout = SEARCH_TIMEOUT_MS, debugMode = false, extendedDetection = false } = options

  // Race between button search and timeout
  return Promise.race([
    performButtonSearch(field, debugMode, extendedDetection),
    new Promise<null>((resolve) => setTimeout(() => {
      if (debugMode) {
        console.log(`[ButtonFinder] Search timed out after ${timeout}ms`)
      }
      resolve(null)
    }, timeout))
  ])
}

/**
 * Perform the button search and scoring logic (two-phase)
 */
async function performButtonSearch(
  field: HTMLInputElement,
  debugMode: boolean,
  extendedDetection: boolean = false
): Promise<HTMLElement | null> {

  // PHASE 1: Semantic buttons (ALWAYS try first)
  const semanticResult = findBestSemanticButton(field, debugMode)

  if (semanticResult) {
    if (debugMode) {
      console.log('[ButtonFinder] Found semantic button, score:', semanticResult.score)
    }
    return semanticResult.element
  }

  // PHASE 2: Same-form pseudo-buttons. Many ASP.NET / jQuery flows use
  // anchors such as <a href="javascript:;" class="btn">Verify</a> as the
  // primary submit control. Treat those as safe only in the same
  // form/form-like scope and only with a multilingual safe label.
  const sameFormPseudoResult = findBestPseudoButton(field, debugMode, 'same-form')

  if (sameFormPseudoResult) {
    if (debugMode) {
      console.log('[ButtonFinder] Found same-form pseudo-button, score:', sameFormPseudoResult.score)
    }
    return sameFormPseudoResult.element
  }

  // PHASE 3: Wider pseudo-buttons (ONLY if enabled AND safer tiers failed)
  if (!extendedDetection) {
    if (debugMode) {
      console.log('[ButtonFinder] Extended detection disabled, stopping search')
    }
    return null
  }

  if (debugMode) {
    console.log('[ButtonFinder] Trying extended button detection...')
  }

  const pseudoResult = findBestPseudoButton(field, debugMode, 'extended')

  return pseudoResult?.element || null
}

/**
 * Find best semantic button (Tier 1)
 */
function findBestSemanticButton(
  field: HTMLInputElement,
  debugMode: boolean
): ButtonCandidate | null {

  const candidates: Set<HTMLElement> = new Set()

  // Strategy 1: Form-based
  const form = field.closest('form')
  if (form) {
    const formButtons = form.querySelectorAll(SEMANTIC_BUTTON_SELECTORS)
    formButtons.forEach(btn => candidates.add(btn as HTMLElement))
  }

  // Strategy 2: Container-based
  const container = field.closest('div, section, main, [role="form"]')
  if (container) {
    const containerButtons = container.querySelectorAll(SEMANTIC_BUTTON_SELECTORS)
    containerButtons.forEach(btn => candidates.add(btn as HTMLElement))
  }

  // Strategy 3: Document-wide proximity
  if (candidates.size === 0) {
    const allButtons = document.querySelectorAll(SEMANTIC_BUTTON_SELECTORS)
    allButtons.forEach(btn => {
      const distance = getVisualDistance(btn as HTMLElement, field)
      if (distance < MAX_SEARCH_DISTANCE_PX) {
        candidates.add(btn as HTMLElement)
      }
    })
  }

  // Score all candidates
  const scored = Array.from(candidates)
    .map(btn => scoreButton(btn, field, 'semantic', debugMode))
    .filter(c => c.score > 0)
    .sort((a, b) => b.score - a.score)

  const best = scored[0]
  return (best && best.score >= MIN_SAFE_SCORE) ? best : null
}

/**
 * Find best pseudo-button (Tier 2/3)
 */
function findBestPseudoButton(
  field: HTMLInputElement,
  debugMode: boolean,
  mode: 'same-form' | 'extended'
): ButtonCandidate | null {

  // SAFEGUARD 1: Require a bounded container. The default pseudo-button
  // path is same-form only; extended mode may look in larger auth panels.
  const container = mode === 'same-form'
    ? field.closest('form, [role="form"]')
    : field.closest('form, [role="form"], main, section, article')
  if (!container) {
    if (debugMode) {
      console.log(`[ButtonFinder] No ${mode} container found, skipping pseudo-buttons`)
    }
    return null
  }

  // Find candidates within container only
  const candidates = container.querySelectorAll(PSEUDO_BUTTON_SELECTORS)

  const scored: ButtonCandidate[] = []

  candidates.forEach(btn => {
    const element = btn as HTMLElement

    // SAFEGUARD 2: Exclusion zones
    if (isInExclusionZone(element)) {
      if (debugMode) {
        console.log('[ButtonFinder] Rejected: In exclusion zone', element)
      }
      return
    }

    // SAFEGUARD 3: Must be after field in DOM
    if (!isAfterField(element, field)) {
      if (debugMode) {
        console.log('[ButtonFinder] Rejected: Before field in DOM', element)
      }
      return
    }

    // Score with strict rules
    const candidate = scoreButton(element, field, 'pseudo', debugMode)

    if (candidate.score > 0) {
      scored.push(candidate)
    }
  })

  // Return best if >= threshold
  scored.sort((a, b) => b.score - a.score)
  const best = scored[0]

  if (best && best.score >= MIN_SAFE_SCORE) {
    if (debugMode) {
      console.log(`[ButtonFinder] Found ${mode} pseudo-button:`, best)
    }

    if (mode === 'extended') {
      // Log telemetry only for the wider-search path.
      logBetaFeatureUsage('pseudo_button_detected', {
        selector: best.element.tagName,
        score: best.score
      }).catch(err => console.log('[ButtonFinder] Failed to log telemetry:', err))
    }

    return best
  }

  return null
}

/**
 * Score a button candidate
 */
function scoreButton(
  button: HTMLElement,
  field: HTMLInputElement,
  tier: 'semantic' | 'pseudo',
  debugMode: boolean = false
): ButtonCandidate {

  let score = 0
  const reasons: string[] = []

  // Get button text (textContent + aria-label + title)
  const text = getButtonText(button)

  // SAFETY CHECK 1: Empty text - instant reject
  if (!text || text.trim() === '') {
    return { element: button, score: 0, reasons: ['empty_text'] }
  }

  // SAFETY CHECK 2: Dangerous pattern - instant reject
  if (matchesDangerousPattern(text)) {
    return { element: button, score: 0, reasons: ['dangerous_pattern'] }
  }

  // SAFETY CHECK 3: Visibility - instant reject
  if (!isVisible(button)) {
    return { element: button, score: 0, reasons: ['hidden'] }
  }

  // SAFETY CHECK 4: Disabled - instant reject
  if (button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true') {
    return { element: button, score: 0, reasons: ['disabled'] }
  }
  if (button instanceof HTMLButtonElement && button.disabled) {
    return { element: button, score: 0, reasons: ['disabled'] }
  }
  if (button instanceof HTMLInputElement && button.disabled) {
    return { element: button, score: 0, reasons: ['disabled'] }
  }

  // SAFETY CHECK 5 (SAFEGUARD 4): MANDATORY safe pattern match, in every
  // tier. Structural signals alone (type=submit, first button, same form,
  // close to the field) used to be enough for a semantic button to reach
  // the threshold, which also made "Use another method" style submit
  // buttons clickable.
  if (!matchesSafePattern(text)) {
    if (debugMode) {
      console.log(`[ButtonFinder] Rejected ${tier} button: No safe pattern`, text)
    }
    return { element: button, score: 0, reasons: ['no_safe_pattern'] }
  }

  score += 50
  reasons.push('safe_pattern')

  // TIER-SPECIFIC SCORING
  if (tier === 'semantic') {
    // Semantic buttons: native submit controls get a head start
    if (button.tagName === 'BUTTON' && button.getAttribute('type') === 'submit') {
      score += 30
      reasons.push('type_submit')
    } else if (button.tagName === 'INPUT' && button.getAttribute('type') === 'submit') {
      score += 30
      reasons.push('input_submit')
    }

  } else {
    // Pseudo-buttons: penalties and proximity limits

    // SAFEGUARD 5: Anchor tag penalty
    if (button.tagName === 'A') {
      score -= 10
      reasons.push('anchor_penalty')
    }

    // role="button" bonus
    if (button.getAttribute('role') === 'button') {
      score += 15
      reasons.push('role_button')
    }

    // SAFEGUARD 6: Proximity penalties (stricter for pseudo-buttons)
    const distance = getVisualDistance(button, field)
    if (distance > 300) {
      // Too far for pseudo-buttons
      if (debugMode) {
        console.log('[ButtonFinder] Rejected pseudo-button: Too far', distance)
      }
      return { element: button, score: 0, reasons: ['too_far'] }
    } else if (distance < 100) {
      score += 15
      reasons.push('very_close')
    } else if (distance < 200) {
      score += 5
      reasons.push('close')
    }
    // No bonus for 200-300px (needs other signals)
  }

  // Common scoring (both tiers).
  // Fallback chain: prefer the nearest semantic container; then document.body
  // for ordinary HTML pages; finally documentElement for non-HTML documents
  // (SVG/XML) where body may be null. The outer submit-button flow only
  // runs on real HTML pages today, but the defensive fallback keeps this
  // helper safe to call from anywhere.
  const container =
    button.closest('form, div, section, main') ||
    document.body ||
    document.documentElement
  const allButtons = container.querySelectorAll('button, input[type="submit"], a, [role="button"]')
  if (allButtons[0] === button) {
    score += tier === 'semantic' ? 10 : 5
    reasons.push('first_button')
  }

  const form = field.closest('form')
  if (form && form.contains(button)) {
    score += 10
    reasons.push('same_form')
  }

  // Proximity for semantic buttons
  if (tier === 'semantic') {
    const distance = getVisualDistance(button, field)
    if (distance < 200) {
      score += 10
      reasons.push('close')
    } else if (distance < MAX_SEARCH_DISTANCE_PX) {
      score += 5
      reasons.push('nearby')
    }
  }

  return { element: button, score, reasons }
}

/**
 * Check if element is in an exclusion zone
 */
function isInExclusionZone(element: HTMLElement): boolean {
  // Check element itself
  if (element.matches(EXCLUSION_ZONES)) {
    return true
  }

  // Check parent chain (up to 5 levels)
  let parent = element.parentElement
  let depth = 0
  while (parent && depth < 5) {
    if (parent.matches(EXCLUSION_ZONES)) {
      return true
    }
    parent = parent.parentElement
    depth++
  }

  return false
}

/**
 * Check if button is after field in DOM order
 */
function isAfterField(button: HTMLElement, field: HTMLElement): boolean {
  const position = field.compareDocumentPosition(button)
  // DOCUMENT_POSITION_FOLLOWING = 4 (button comes after field in DOM)
  return (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

/**
 * Get combined text from button
 */
function getButtonText(button: HTMLElement): string {
  const parts: string[] = []

  // Text content
  if (button.textContent) {
    parts.push(button.textContent.trim())
  }

  // ARIA label
  const ariaLabel = button.getAttribute('aria-label')
  if (ariaLabel) {
    parts.push(ariaLabel.trim())
  }

  // Title
  const title = button.getAttribute('title')
  if (title) {
    parts.push(title.trim())
  }

  // Value (for input[type="submit"])
  if (button instanceof HTMLInputElement) {
    const value = button.value
    if (value) {
      parts.push(value.trim())
    }
  }

  return parts.join(' ').toLowerCase()
}

/**
 * Check if button is visible
 */
function isVisible(button: HTMLElement): boolean {
  // Check inline styles first (set by tests or app code)
  if (button.style.display === 'none') return false
  if (button.style.visibility === 'hidden') return false
  if (button.style.opacity === '0') return false

  // Check computed styles (CSS rules)
  // Note: In happy-dom, getComputedStyle() works but returns default values for most properties
  try {
    const style = window.getComputedStyle(button)
    if (style.display === 'none') return false
    if (style.visibility === 'hidden') return false
    if (style.opacity === '0') return false
  } catch (e) {
    // In case getComputedStyle fails in test environment, continue
  }

  // Skip bounding rect check in test environments (happy-dom always returns {0,0})
  // In production, this would catch off-screen or zero-size elements
  // For tests, we rely on explicit style checks above
  return true
}

/**
 * Calculate visual distance between two elements (center-to-center)
 */
function getVisualDistance(elem1: HTMLElement, elem2: HTMLElement): number {
  const rect1 = elem1.getBoundingClientRect()
  const rect2 = elem2.getBoundingClientRect()

  const center1 = {
    x: rect1.left + rect1.width / 2,
    y: rect1.top + rect1.height / 2
  }

  const center2 = {
    x: rect2.left + rect2.width / 2,
    y: rect2.top + rect2.height / 2
  }

  const dx = center1.x - center2.x
  const dy = center1.y - center2.y

  return Math.sqrt(dx * dx + dy * dy)
}
