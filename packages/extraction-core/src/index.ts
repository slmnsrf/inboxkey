/**
 * @inboxkey/extraction-core
 *
 * Shared extraction logic for OTP codes and magic links.
 * Used by both the main InboxKey extension and the reviewer dev tool.
 */

// Main extraction functions
export { extractFromEmail, extractMagicLinks } from './extraction/extractor.js'
export { extractOTPs } from './extraction/otp-extractor.js'

// Types from extractor
export type {
  ExtractContext,
  ExtractionOptions,
  LinkCandidate,
  ExtractResult,
  Charset,
} from './extraction/extractor.js'

// Types from otp-extractor
export type {
  OTPCandidate,
  OTPExtractOptions,
  OtpCharset,
} from './extraction/otp-extractor.js'

// Constants from extraction-types
export {
  COMMON_OTP_PATTERNS,
  CODE_KEYWORDS,
  CODE_WEAK_KEYWORDS,
  MAGIC_LINK_KEYWORDS,
  CODE_KEYWORDS_BY_LANG,
  CODE_WEAK_KEYWORDS_BY_LANG,
  MAGIC_LINK_KEYWORDS_BY_LANG,
  MAGIC_LINK_URL_HINTS,
  DANGEROUS_LINK_KEYWORDS,
  RESET_LINK_PATH_PATTERNS,
  DESTRUCTIVE_ACTION_PATH_PATTERNS,
  OTP_PATTERNS,
  SCORE_WEIGHTS,
  THRESHOLDS,
  EXTRACTION_DEFAULTS,
  EXTRACTOR_VERSION,
} from './extraction/extraction-types.js'

// Page-level passwordless detection keywords
export { PASSWORDLESS_PAGE_KEYWORDS_BY_LANG } from './extraction/passwordless-page-keywords.js'

// Matching utilities (for advanced use)
export { shapeScore, type ExpectedShape } from './matching/shape-matcher.js'
export { domainAffinity, extractETLD, isAliasMatch, tokenOverlap } from './matching/domain-affinity.js'
export { recencyBoost, sessionBoost } from './matching/recency-scorer.js'
export { DOMAIN_ALIASES, SITE_ONLY_ALIAS_DOMAINS, WATCH_SESSION_SCORING } from './matching/scoring-config.js'
