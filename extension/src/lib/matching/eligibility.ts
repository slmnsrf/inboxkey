/**
 * Phase 2 — Positive-Signal Channel Eligibility Gate
 *
 * Decides whether a matched code may surface as an autofill chip on
 * pages where the field-level signal classifier returned no positive
 * email channel evidence. The gate enforces a strict domain match:
 * sender eTLD+1 must equal page eTLD+1 OR be in the audited alias map.
 * Token-overlap matches (domainAffinity 0.6) are explicitly rejected —
 * they are useful as ranking signals inside the matcher but not as
 * eligibility evidence.
 *
 * Pages on shared-hosting suffixes (github.io, vercel.app, etc.)
 * cannot satisfy this gate because tldts returns the shared suffix
 * as the registrable domain — see SHARED_HOST_BLOCKLIST in constants.
 */

import { getDomain } from "tldts"
import { domainAffinity, extractETLD } from "@/lib/matching/domain-affinity"
import { SITE_ONLY_ALIAS_DOMAINS } from "@/lib/matching/scoring-config"
import { SHARED_HOST_BLOCKLIST, USER_CONTENT_HOSTS } from "@/lib/constants"

type SessionChannel = 'email' | 'sms'

export interface NewArrivalCandidateEligibilityInput {
  siteETLD: string
  /**
   * Full hostname of the page. Needed to recognise pages on shared
   * hosting, which the registrable domain alone cannot show. Falls back
   * to `siteETLD` when absent.
   */
  pageHost?: string
  detectedChannels: ReadonlyArray<SessionChannel>
  provider?: string
  source?: string
  siteMatch?: string
  senderETLD?: string
  googleMessagesSessionExpired?: boolean
}

function hasSmsChannel(channels: ReadonlyArray<SessionChannel>): boolean {
  return channels.includes('sms')
}

function isLegacySmsOnlyCandidate(
  channels: ReadonlyArray<SessionChannel>,
  source: string | undefined,
  siteMatch: string | undefined,
  provider: string | undefined,
): boolean {
  return (
    provider === undefined &&
    channels.length === 1 &&
    channels[0] === 'sms' &&
    !siteMatch &&
    !!source &&
    !source.includes('@')
  )
}

function looksLikeLegacyGoogleMessagesCode(
  source: string | undefined,
  siteMatch: string | undefined,
  provider: string | undefined,
): boolean {
  return provider === undefined && !siteMatch && !!source && !source.includes('@')
}

/**
 * Decides whether a post-session-arrival candidate is eligible to enter
 * the matcher. Google Messages candidates use SMS-session provenance
 * because branded SMS senders are often short codes or labels, not
 * domains.
 *
 * Email candidates are eligible only on a strict sender match: the
 * sender's registrable domain equals the page's, or the two are an
 * audited alias pair. Token overlap with the sender domain or the
 * subject is a ranking signal for the popup; it is never enough to send
 * a code to the page, because a look-alike page (evil-github.com) or a
 * generic subject ("Your login code") would satisfy it. A candidate
 * without a sender domain is not eligible, and the domain of a link in
 * the same email (`siteMatch`) is not accepted as a substitute.
 */
export function isNewArrivalCandidateEligibleForAutofill(
  input: NewArrivalCandidateEligibilityInput,
): boolean {
  const isGoogleMessagesCandidate = input.provider === 'google-messages'
  const isLegacySmsCandidate = isLegacySmsOnlyCandidate(
    input.detectedChannels,
    input.source,
    input.siteMatch,
    input.provider,
  )

  if (
    input.googleMessagesSessionExpired &&
    (isGoogleMessagesCandidate ||
      looksLikeLegacyGoogleMessagesCode(
        input.source,
        input.siteMatch,
        input.provider,
      ))
  ) {
    return false
  }

  if (isGoogleMessagesCandidate) {
    return hasSmsChannel(input.detectedChannels)
  }

  if (isLegacySmsCandidate) {
    return true
  }

  return isStrictDomainMatch(input.pageHost ?? input.siteETLD, input.senderETLD)
}

/**
 * True when the page sits on a hosting suffix that hands out subdomains
 * to unrelated owners (tenant.workers.dev, app.herokuapp.com). The
 * public suffix list marks these as private suffixes: with them taken
 * into account the registrable domain is the tenant's own subdomain,
 * without them it is the shared suffix. The two differing is the sign.
 *
 * On such a page the registrable domain says nothing about who owns the
 * page, so a sender match against it is no evidence.
 */
export function isSharedHostingPage(pageHost: string): boolean {
  const host = pageHost.toLowerCase().trim().replace(/\.+$/, '')
  return getDomain(host) !== getDomain(host, { allowPrivateDomains: true })
}

/**
 * Returns true when the matched code's sender domain strictly matches
 * the page domain.
 *
 * Strict =
 *   - exact eTLD+1 match (domainAffinity 1.0), OR
 *   - audited alias match (domainAffinity 0.9)
 *
 * Anything else (token-overlap 0.6, no relation 0.0, missing sender,
 * shared-host page) returns false.
 */
export function isStrictDomainMatch(
  pageHost: string,
  senderETLD: string | undefined,
): boolean {
  if (!senderETLD || senderETLD.length === 0) return false
  if (!pageHost || pageHost.length === 0) return false

  // "docs.google.com." with the trailing root dot is the same host as
  // "docs.google.com". Every check below works on the plain form.
  const host = pageHost.toLowerCase().trim().replace(/\.+$/, '')
  const siteETLD = extractETLD(host)
  if (!siteETLD) return false

  // Shared-host pages can't use the domain-match path: the registrable
  // domain is the shared suffix for every tenant (attacker.github.io and
  // victim.github.io both reduce to github.io). The public suffix list
  // covers most hosting suffixes; the blocklist holds the ones it lacks.
  if (SHARED_HOST_BLOCKLIST.has(siteETLD)) return false
  if (isSharedHostingPage(host)) return false
  if (USER_CONTENT_HOSTS.has(host)) return false

  // A public mailbox domain says nothing about who sent the mail, not
  // even on that provider's own sign-in page: anyone can hold an address
  // under it. The provider's real codes come from its company domain.
  if (SITE_ONLY_ALIAS_DOMAINS.has(senderETLD.toLowerCase())) return false

  // Pass `senderETLD` as both senderETLD and (no subject) so token-
  // overlap via subject does not contribute. We deliberately do NOT
  // forward subject text — the gate is about explicit domain evidence,
  // not subject heuristics.
  const affinity = domainAffinity(siteETLD, senderETLD)
  return affinity >= 0.9
}

/**
 * Decision helper: should the session-controller suppress a matched
 * code from being surfaced to the content script?
 *
 * Returns true when ALL of:
 *   - feature flag is on
 *   - session has 'unknown' channel evidence
 *   - session is email-only (preserves SMS / hybrid / GM-bypass)
 *   - the matched code's sender does NOT strictly match the page domain
 *
 * Returns false in any other case (gate doesn't apply, or it does and
 * the code passes).
 */
export function shouldSuppressMatch(
  gateEnabled: boolean,
  evidence: 'positive' | 'unknown' | undefined,
  detectedChannels: ReadonlyArray<'email' | 'sms'>,
  pageHost: string,
  senderETLD: string | undefined,
): boolean {
  if (!gateEnabled) return false
  if (evidence !== 'unknown') return false

  const isEmailOnly =
    detectedChannels.length === 1 && detectedChannels[0] === 'email'
  if (!isEmailOnly) return false

  return !isStrictDomainMatch(pageHost, senderETLD)
}
