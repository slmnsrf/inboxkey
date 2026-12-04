
// otp-extractor.ts
// InboxKey — Robust OTP extraction (v2.3)
// Purpose: Parse plaintext or HTML email bodies and return high-confidence OTP candidates only.
// Design goals:
//  - Precision-first (prefer false-negatives over false-positives)
//  - Fast (linear scans; no heavy DOM parsing)
//  - Internationalized keyword support (delegated via CODE_KEYWORDS)
//  - Configurable (expected length/charset; thresholds; windows)
//  - Compatible with existing extractor wrapper (`extractor.ts`) and types in `extraction-types.ts`
//
// External contracts (do not change):
//  - Imports constants from `extraction-types.ts`
//  - Exports `extractOTPs(input, opts?)` as named and default export
//  - Returns an array of candidates sorted by confidence (desc).
//  - Returns [] when no trustworthy OTP is present; upstream will then ignore the mail.
//
// No new runtime dependencies. Pure TS/JS only.

import {
  // Regex preset set; each item is a RegExp meant for global matching
  COMMON_OTP_PATTERNS,
  // Keyword dictionary (array of strings or regex sources) in multiple locales
  CODE_KEYWORDS,
  CODE_WEAK_KEYWORDS,
} from './extraction-types.js'

import { shapeScore, type ExpectedShape } from '../matching/shape-matcher.js'

/** Character set for OTP */
export type OtpCharset = 'digits' | 'alnum'

/** Candidate returned by the extractor */
export interface OTPCandidate {
  code: string            // normalized code (no spaces/hyphens; uppercased for alnum)
  raw?: string            // raw matched text exactly as it appeared
  charset: OtpCharset
  length: number
  confidence: number      // 0..1
  keyword?: string        // keyword that influenced the score the most
  context?: {
    // Start/end indices in the *normalized plain text* buffer
    start: number
    end: number
    // A 40–80 char snippet around the match for debugging/logging
    snippet?: string
    // Distance to the nearest keyword occurrence in characters
    keywordDistance?: number
    // Whether we penalized due to footer/signature
    footerPenalty?: boolean
  }
}

/** Options to steer extraction on a per-message basis */
export interface OTPExtractOptions {
  // Form expectations collected by page detector (optional, but improves accuracy)
  expectedLength?: number
  expectedCharset?: OtpCharset

  // Expected shape for shape bias scoring (alternative to individual expectedLength/expectedCharset)
  expectedShape?: ExpectedShape

  // If provided, increases score when keywords found in subject
  subject?: string

  // Tuning
  threshold?: number               // default 0.58 (precision-oriented)
  windowRadius?: number            // default 120 (±120 chars around keywords)
  maxResults?: number              // default 3

  // Allow alphanumeric codes in addition to digits (default true)
  allowAlnum?: boolean

  // Allow all-letter codes only when explicitly expected. Default false:
  // ordinary prose words near "code" are otherwise indistinguishable from
  // alphabetic OTPs.
  allowAlphaOnly?: boolean

  // Experimental: further restrict numeric code lengths (e.g., [4,6,8])
  allowedNumericLengths?: number[] // default from COMMON_OTP_PATTERNS
}

/** Public API (named & default) */
export function extractOTPs(input: string, opts: OTPExtractOptions = {}): OTPCandidate[] {
  const threshold = clamp(opts.threshold ?? 0.58, 0, 1)
  const windowRadius = Math.max(40, Math.min(400, opts.windowRadius ?? 120))
  const allowAlnum = opts.allowAlnum ?? true
  const allowAlphaOnly = shouldAllowAlphaOnly(opts)
  const maxResults = Math.max(1, Math.min(10, opts.maxResults ?? 3))

  // Normalize to plain text; remove HTML noise early to reduce spurious matches.
  // NFC-normalize so `keywordText` (which decomposes Latin diacritics and
  // strips combining marks) preserves byte offsets relative to `text` —
  // any Latin character precomposed in NFC stays single-code-unit through
  // `normalizeKeywordText`, keeping window/candidate offsets aligned.
  const { text: rawText } = toPlainText(input)
  const text = joinSpacedDigits(rawText).normalize('NFC')
  const keywordText = normalizeKeywordText(text)

  // If there are no strong keywords at all in the whole message,
  // optionally admit weak password/code tokens behind stricter gates.
  const strongKwRegex = CODE_KEYWORDS_MATCHER
  strongKwRegex.lastIndex = 0
  const hasStrongKeywords = strongKwRegex.test(keywordText)

  const weakKwRegex = CODE_WEAK_KEYWORDS_MATCHER
  weakKwRegex.lastIndex = 0
  const hasWeakKeywords = !hasStrongKeywords && weakKwRegex.test(keywordText)
  const usesWeakKeywords = !hasStrongKeywords && hasWeakKeywords

  if (!hasStrongKeywords && !hasWeakKeywords) {
    // Edge allowance: brands routinely send keyword-free SMS in the form
    // "Brand: 123456 ..." (Amazon, Telegram, Discord). Admit only when the
    // caller signaled an expected shape AND the body opens with that
    // brand-prefix-code shape. Without the shape gate, plumbing
    // expectedLength alone causes false-positive autofills on prose digit
    // runs ("Your shipment of Item 123456", "Get 100000 points",
    // "ZIP 100234"). The shape requirement is structural, not lingual:
    // it gates on `Word:Code` form and works equally across the 21
    // supported languages.
    //
    // Defense-in-depth: CJK reset/management copy ("重置密码: 123456",
    // "비밀번호 재설정: 123456") can pass `hasBrandPrefixCodeShape` because
    // its leading non-Latin verb-noun cluster reads as a "brand" token.
    // Reject the entire body when password-reset/management context is
    // present so the brand-prefix path can't sneak past.
    if (isPasswordResetManagementContext(text.toLowerCase())) return []
    if (!opts.expectedLength && !opts.expectedShape) return []
    if (!hasBrandPrefixCodeShape(text)) return []
  }
  if (usesWeakKeywords && !hasExpectedShapeForWeakOtp(opts)) return []

  const kwRegex = usesWeakKeywords ? weakKwRegex : strongKwRegex
  // Reset lastIndex after tests
  kwRegex.lastIndex = 0

  // Build search windows around keywords to avoid scanning footers/long IDs
  const windows = collectWindows(keywordText, kwRegex, windowRadius)

  // If we had no keyword windows but do have expectedLength, scan the whole text but with strict scoring
  if (windows.length === 0 && !opts.expectedLength && !opts.expectedShape) {
    return []
  }
  const ranges = windows.length > 0 ? windows : [{ start: 0, end: text.length, reason: 'fallback-whole' }]

  // Extract raw matches in ranges, normalize, and score
  const rawCandidates = findCandidatesInRanges(text, ranges, {
    allowAlnum,
    allowAlphaOnly,
    anchoredAlphaLength: anchoredAlphaLength(opts, allowAlnum),
    expectedLength: opts.expectedLength,
    allowedNumericLengths: opts.allowedNumericLengths,
  })

  const plausibleCandidates = rawCandidates
    .filter(c => isPlausibleOtpCandidate(text, c))
    .filter(c => !usesWeakKeywords || hasWeakOtpCandidateSupport(text, c, opts))

  // "Security code: PLEASE, enter 482913 to sign in." A capitalised word
  // and a code with digits of the same length in one sentence: the one
  // with digits is the code. A number in another sentence ("Customer ID:
  // 482913.") says nothing about the word.
  const viableCandidates = allowAlphaOnly
    ? plausibleCandidates
    : plausibleCandidates.filter(
        c =>
          /\d/.test(c.code) ||
          !plausibleCandidates.some(
            other =>
              /\d/.test(other.code) &&
              other.code.length === c.code.length &&
              inSameSentence(text, c, other)
          )
      )
  if (viableCandidates.length === 0) return []

  // Score each candidate with context signals. The subject counts when
  // it carries a real OTP keyword in any supported language; substring
  // hits inside unrelated words ("decoded", "hotpot") do not.
  const subjectBoost = hasOtpKeyword(opts.subject || '') ? 0.08 : 0
  const scored: OTPCandidate[] = viableCandidates.map(c => {
    const base = baseScore(c, opts)
    const near = nearestKeywordSignal(keywordText, c, kwRegex)
    // A code that sits right next to its keyword is the message's
    // payload even when a help/support line follows it.
    const footer = near.distance <= FOOTER_PENALTY_MIN_KEYWORD_DISTANCE
      ? { applies: false }
      : footerPenalty(text, c)

    let confidence = base + near.score + subjectBoost
    if (usesWeakKeywords) confidence -= 0.14
    if (footer.applies) confidence -= 0.2

    // Clamp and attach context
    confidence = clamp(confidence, 0, 1)

    // Store raw shape bias for tiebreaking (before clamping)
    const shapeBias = getShapeBias(c, opts)

    return {
      code: c.code,
      raw: c.raw,
      charset: c.charset,
      length: c.length,
      confidence,
      keyword: near.keyword,
      context: {
        start: c.start,
        end: c.end,
        snippet: snippetAround(text, c.start, c.end),
        keywordDistance: near.distance,
        footerPenalty: footer.applies,
      },
      _shapeBias: shapeBias,
    }
  })

  // Filter: high precision; drop anything below threshold or looking like a phone/order
  const precise = scored
    .filter(c => isNotPhoneLike(c, text))
    .filter(isNotContactMetadata)
    .filter(c => isNotTransactionReference(c, text))
    .filter(s => s.confidence >= threshold)

  if (precise.length === 0) return []

  // Dedupe by code (keep highest confidence & shortest distance to keyword)
  const deduped = dedupeByCode(precise)

  // Sort by confidence desc, then by shape bias (if expectedShape provided),
  // then by closeness to keyword, then by shorter length
  const hasExpectedShape = !!(opts.expectedShape || opts.expectedLength || opts.expectedCharset)
  const sorted = deduped.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence

    // When confidences are equal and we have shape expectations, prefer better shape match
    if (hasExpectedShape) {
      const aShape = (a as any)._shapeBias ?? 0
      const bShape = (b as any)._shapeBias ?? 0
      if (bShape !== aShape) return bShape - aShape
    }

    // Then sort by keyword proximity
    const ad = a.context?.keywordDistance ?? Number.MAX_SAFE_INTEGER
    const bd = b.context?.keywordDistance ?? Number.MAX_SAFE_INTEGER
    if (ad !== bd) return ad - bd

    return a.length - b.length
  })

  // Clean up internal field before returning
  return sorted.slice(0, maxResults).map(c => {
    const clean = { ...c }
    delete (clean as any)._shapeBias
    return clean
  })
}

export default extractOTPs

// --------------------------- Implementation details ---------------------------

type InternalCandidate = {
  code: string
  raw: string
  start: number
  end: number
  length: number
  charset: OtpCharset
}

/** Convert HTML/multipart-ish text to a robust plaintext for scanning */
function toPlainText(input: string): { text: string; isHtml: boolean } {
  const looksHtml = /<\/?[a-z][\s\S]*>/i.test(input) || /&[a-z]+;|&#\d+;/.test(input)

  if (!looksHtml) {
    // Normalize whitespace, collapse runs, unify NBSP
    const text = normalizeWhitespace(input)
    return { text, isHtml: false }
  }

  // Very small HTML-to-text pass: strip tags, decode a subset of entities
  let text = input
    // Remove script/style blocks
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    // Replace line breaks and block/row ends with newlines so content
    // of different blocks or table rows never reads as one line
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/table)\s*\/?>/gi, '\n')
    // Strip all remaining tags
    .replace(/<\/?[^>]+>/g, ' ')
  // Decode HTML entities (basic set + numeric)
  text = decodeEntities(text)
  text = normalizeWhitespace(text)
  return { text, isHtml: true }
}

function normalizeWhitespace(s: string): string {
  return s
    .replace(/\u00A0/g, ' ')   // NBSP
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[ \u2000-\u200B]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n') // limit newlines
    .trim()
}

/**
 * Join codes rendered one digit per cell ("4 8 2 9 1 3") into a single
 * token. Only a run of 4 to 8 single digits separated by exactly one
 * space on the same line is joined; a run that touches further digits
 * or letters is left alone so parts of longer numbers are never merged.
 */
const SPACED_DIGITS = /(?<![\p{L}\p{N}])(?<!\d )\d(?: \d){3,7}(?![\p{L}\p{N}])(?! \d)/gu

function joinSpacedDigits(text: string): string {
  return text.replace(SPACED_DIGITS, run => run.replace(/ /g, ''))
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
    nbsp: ' ', ensp: ' ', emsp: ' ', ndash: '–', mdash: '—',
  }
  s = s.replace(/&([a-z]{2,6});/gi, (_, name) => named[name.toLowerCase()] ?? _)
  s = s.replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)))
  s = s.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  return s
}

/**
 * Normalize Latin diacritics only for keyword matching. Positions are
 * intentionally preserved for normal composed Unicode text, so keyword
 * windows still map back to the original plaintext used for candidate
 * extraction. This catches carrier/SMS transliterations like Turkish
 * "tek kullanimlik sifreniz" for "tek kullanımlık şifre" and also
 * helps Spanish/Portuguese/Czech/Polish/Nordic unaccented SMS copy.
 */
function normalizeKeywordText(s: string): string {
  const specialLatinMap: Record<string, string> = {
    'ı': 'i',
    'İ': 'I',
    'ł': 'l',
    'Ł': 'L',
    'đ': 'd',
    'Đ': 'D',
    'ø': 'o',
    'Ø': 'O',
    'ß': 's',
    'æ': 'a',
    'Æ': 'A',
    'œ': 'o',
    'Œ': 'O',
  }

  return s
    .replace(/[ıİłŁđĐøØßæÆœŒ]/g, ch => specialLatinMap[ch] ?? ch)
    .replace(/\p{Script=Latin}\p{M}*/gu, segment =>
      segment.normalize('NFD').replace(/\p{M}/gu, '')
    )
}

function keywordVariants(keyword: string): string[] {
  const germanicTransliteration = keyword.replace(/[äÄöÖüÜßæÆøØåÅ]/g, ch => {
    const map: Record<string, string> = {
      'ä': 'ae',
      'Ä': 'Ae',
      'ö': 'oe',
      'Ö': 'Oe',
      'ü': 'ue',
      'Ü': 'Ue',
      'ß': 'ss',
      'æ': 'ae',
      'Æ': 'Ae',
      'ø': 'oe',
      'Ø': 'Oe',
      'å': 'aa',
      'Å': 'Aa',
    }
    return map[ch] ?? ch
  })

  return Array.from(new Set([
    keyword,
    normalizeKeywordText(keyword),
    germanicTransliteration,
    normalizeKeywordText(germanicTransliteration),
  ]))
}

/**
 * Latin-script base-form keywords that admit suffix attachment in their
 * source language and therefore need loose trailing. These are the
 * agglutinative (Turkish, Finnish) and inflected (Polish, Czech, other
 * Slavic-Latin, Scandinavian) bare nouns where carrier/SMS copy
 * routinely glues a possessive/accusative ending onto the stem
 * ("kod" -> "kodu", "şifre" -> "şifreniz", "koodi" -> "koodin").
 *
 * Stored in lowercase, after diacritic-folding (`normalizeKeywordText`),
 * so both the original and the diacritic-stripped variants resolve to
 * the same key.
 *
 * Phrases like "doğrulama kodu" and "vahvistuskoodi" are NOT in this
 * set: they end on a fixed inflected form already and don't need to
 * tolerate further suffix attachment in real copy. Keeping them strict
 * preserves precision.
 */
const LOOSE_TRAILING_BASE_FORMS = new Set<string>([
  // Turkish (agglutinative; -u/-um/-un/-niz/-mla suffixes)
  'kod', 'sifre', 'parola',
  // Finnish (agglutinative; -n/-ssa/-lla)
  'koodi', 'salasana',
  // Polish (inflected; -u/-em/-ami)
  'haslo',
  // Czech / Slovak (inflected; -u/-em)
  'heslo',
  // Norwegian, Danish (inflected)
  'kode', 'passord', 'adgangskode',
  // Swedish (inflected)
  'losenord',
])

/** True if all letters in `keyword` belong to Latin script. */
function isLatinScriptKeyword(keyword: string): boolean {
  const letters = keyword.match(/\p{L}/gu)
  if (!letters || letters.length === 0) return false
  return letters.every(l => /\p{Script=Latin}/u.test(l))
}

/**
 * Choose loose vs. strict trailing for a keyword.
 *
 * Loose (no trailing constraint) catches morphological inflection in
 * agglutinative/inflected source languages. Strict (`(?![\p{L}\p{N}])`)
 * keeps generic English-like tokens (`code`, `passcode`, `password`)
 * from prefix-matching unrelated words ("Codex", "Codebase", "Codec",
 * "passwordless").
 *
 *   - explicit base-form opt-ins (LOOSE_TRAILING_BASE_FORMS) -> loose
 *   - non-Latin scripts (Cyrillic, Arabic, Devanagari, CJK)   -> loose
 *   - everything else (Latin phrases + generic English bases)  -> strict
 */
function shouldUseLooseTrailing(keyword: string): boolean {
  const lower = keyword.toLowerCase()
  if (LOOSE_TRAILING_BASE_FORMS.has(lower)) return true
  const normalizedLower = normalizeKeywordText(lower)
  if (LOOSE_TRAILING_BASE_FORMS.has(normalizedLower)) return true

  // Phrases that END with a known agglutinative/inflected base form
  // (e.g. "tek seferlik şifre" -> "şifreniz", "tek kullanımlık kod" ->
  // "kodu") inherit loose trailing so the suffix is allowed.
  const lastTok = lastToken(lower)
  if (lastTok && LOOSE_TRAILING_BASE_FORMS.has(lastTok)) return true
  const normalizedLastTok = lastToken(normalizedLower)
  if (normalizedLastTok && LOOSE_TRAILING_BASE_FORMS.has(normalizedLastTok)) return true

  if (!isLatinScriptKeyword(keyword)) return true
  return false
}

function lastToken(s: string): string | undefined {
  const tokens = s.split(/[-\s ‑–]+/u).filter(Boolean)
  return tokens[tokens.length - 1]
}

/** Build a case-insensitive word-boundary regex for an array of keywords/regex sources */
function buildKeywordRegex(words: readonly (string | RegExp)[]): RegExp {
  const strictParts: string[] = []
  const looseParts: string[] = []

  for (const w of words) {
    if (w instanceof RegExp) {
      // Conservatively bucket raw regex sources as loose so callers get
      // the same trailing semantics they had before this split.
      looseParts.push(w.source)
      continue
    }

    const variants = keywordVariants(w)
    const isLoose = shouldUseLooseTrailing(w)
    for (const variant of variants) {
      const esc = variant
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/[-\s]/g, '[-\\s\\u00A0\\u2011\\u2013]?')
      if (isLoose) {
        looseParts.push(esc)
      } else {
        strictParts.push(esc)
      }
    }
  }

  const branches: string[] = []
  // Strict-trailing alternatives reject prefix matches into longer
  // unrelated words ("code" must not match "Codex").
  if (strictParts.length > 0) {
    branches.push(`(?:${strictParts.join('|')})(?![\\p{L}\\p{N}])`)
  }
  // Loose alternatives allow morphological suffixes in agglutinative
  // and inflected source languages, plus all non-Latin scripts.
  if (looseParts.length > 0) {
    branches.push(`(?:${looseParts.join('|')})`)
  }

  // Leading boundary prevents false positives (e.g. "discount" won't
  // match the trailing "count" subset).
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${branches.join('|')})`, 'gimu')
}

const CODE_KEYWORDS_MATCHER = buildKeywordRegex(CODE_KEYWORDS)
const CODE_WEAK_KEYWORDS_MATCHER = buildKeywordRegex(CODE_WEAK_KEYWORDS)

/** True if `value` contains a strong OTP keyword that is not a metadata label. */
function hasOtpKeyword(value: string): boolean {
  if (!value) return false
  const keywordText = normalizeKeywordText(value.normalize('NFC'))
  const kw = CODE_KEYWORDS_MATCHER
  kw.lastIndex = 0
  let found = false
  let m: RegExpExecArray | null
  while (!found && (m = kw.exec(keywordText))) {
    found = !isNonOtpKeywordMatch(keywordText, m)
  }
  kw.lastIndex = 0
  return found
}

/** Collect windows around keywords for targeted scanning */
function collectWindows(text: string, kw: RegExp, radius: number): { start: number; end: number; reason: string }[] {
  const ranges: { start: number; end: number; reason: string }[] = []
  kw.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = kw.exec(text))) {
    if (isNonOtpKeywordMatch(text, m)) continue

    const center = m.index + m[0].length / 2
    const start = Math.max(0, Math.floor(center - radius))
    const end = Math.min(text.length, Math.ceil(center + radius))
    mergeRange(ranges, { start, end, reason: 'kw' })
  }
  // If we found none, return []
  return ranges
}

function mergeRange(ranges: { start: number; end: number; reason: string }[], r: { start: number; end: number; reason: string }) {
  const last = ranges[ranges.length - 1]
  if (last && r.start <= last.end + 20) {
    last.end = Math.max(last.end, r.end)
    return
  }
  ranges.push(r)
}

/** Find candidates (raw) inside ranges using COMMON_OTP_PATTERNS */
function findCandidatesInRanges(
  text: string,
  ranges: { start: number; end: number }[],
  cfg: {
    allowAlnum: boolean;
    allowAlphaOnly: boolean;
    /** Exact length at which an announced letter-only code is accepted. */
    anchoredAlphaLength?: number;
    expectedLength?: number;
    allowedNumericLengths?: number[];
  }
): InternalCandidate[] {
  // Construct working pattern set: clone to avoid mutating shared instances
  const patterns: RegExp[] = COMMON_OTP_PATTERNS
    .filter(re => {
      const src = re.source
      if (!cfg.allowAlnum && /[A-Z]\d|\d[A-Z]|[A-Z]{2,}/i.test(src)) {
        // Heuristic: skip patterns that obviously target alnum (best-effort; depends on how patterns are authored)
        return !/alnum/i.test((re as any).name ?? '')
      }
      return true
    })
    .map(re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))

  const out: InternalCandidate[] = []
  const dashGrouped: InternalCandidate[] = []

  for (const { start, end } of ranges) {
    const slice = text.slice(start, end)

    if (cfg.allowAlnum) {
      for (const m of slice.matchAll(DASH_GROUPED_ALNUM)) {
        const raw = m[1]
        if (!isDashGroupedCode(raw)) continue
        const code = raw.replace('-', '')
        const at = start + (m.index ?? 0)
        dashGrouped.push({
          code,
          raw,
          start: at,
          end: at + raw.length,
          length: code.length,
          charset: 'alnum',
        })
      }
    }

    for (const re of patterns) {
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(slice))) {
        const raw = m[1] ?? m[0]
        const norm =
          normalizeCode(raw, {
            allowAlnum: cfg.allowAlnum,
            allowAlphaOnly: cfg.allowAlphaOnly,
          }) ??
          (cfg.anchoredAlphaLength !== undefined &&
          isAnchoredAlphaCode(text, start + m.index + m[0].indexOf(raw), raw, cfg.anchoredAlphaLength)
            ? raw
            : null)
        if (!norm) continue
        const charset: OtpCharset = /^[0-9]+$/.test(norm) ? 'digits' : 'alnum'
        const len = norm.length

        // Fast structural filters
        if (charset === 'digits') {
          const allowed = cfg.allowedNumericLengths
          if (allowed && allowed.length > 0 && !allowed.includes(len)) continue
          if (len < 4 || len > 8) continue
        } else {
          if (!cfg.allowAlnum) continue
          if (len < 4 || len > 10) continue
          // Ensure at least one digit for alnum (relaxed: allow mixed case)
          if (!/[0-9]/.test(norm) && norm.length > 6) continue
        }

        // Ignore obviously embedded in larger number-ish tokens (order IDs, long tracking #)
        if (/^\d{9,}$/.test(norm)) continue

        // Push with absolute positions
        out.push({
          code: norm,
          raw,
          start: start + m.index,
          end: start + m.index + (m[0]?.length ?? raw.length),
          length: len,
          charset,
        })
      }
    }
  }

  if (dashGrouped.length === 0) return out

  // The halves of a dash-grouped code are not codes on their own.
  const insideDashGroup = (c: InternalCandidate) =>
    dashGrouped.some(d => c.start >= d.start && c.end <= d.end)
  return [...out.filter(c => !insideDashGroup(c)), ...dashGrouped]
}

/**
 * Dash-grouped alphanumeric codes such as "K7P-2MX" or "AB12-CD34":
 * two groups of 3 to 4 uppercase letters/digits, not part of a longer
 * token (so "TXN20260505-1234" and "CVE-2024-1234" never match).
 */
const DASH_GROUPED_ALNUM = /(?<![A-Za-z0-9-])([A-Z0-9]{3,4}-[A-Z0-9]{3,4})(?![A-Za-z0-9-])/g

/**
 * A dash-grouped token is a code only when at least one group mixes
 * letters and digits. Pure groups are how product names, standards and
 * time zones are written ("AES-256", "ISO-8859", "UTC-0500", "365-DAY").
 */
function isDashGroupedCode(raw: string): boolean {
  return raw.split('-').some(group => /\d/.test(group) && /[A-Z]/.test(group))
}

/**
 * Normalize a matched token: strip separators, uppercase letters, and
 * apply structural filters.
 *
 * When `allowAlnum` is false (numeric-only mode), any letter-containing
 * token is rejected. When `allowAlnum` is true, mixed letter+digit tokens
 * are accepted, but letter-only tokens require explicit opt-in because
 * normal prose near "code" produces convincing false positives.
 */
function normalizeCode(
  raw: string,
  opts: { allowAlnum: boolean; allowAlphaOnly: boolean } = {
    allowAlnum: false,
    allowAlphaOnly: false,
  }
): string | null {
  // Remove spaces/hyphens/underscores/non-breaking space and zero-width spaces
  const cleaned = raw
    .replace(/[\s\u00A0\u200B\u200C\u200D_-]+/g, '')
    .toUpperCase()

  // Reject if nothing meaningful remains
  if (!cleaned) return null

  const hasDigit = /\d/.test(cleaned)
  if (!hasDigit) {
    // Numeric-only mode: never allow letter-only tokens.
    if (!opts.allowAlnum) return null
    // Default alnum mode still rejects letter-only prose ("verify",
    // "access", names). Only explicit alpha-only expectation enables it.
    if (!opts.allowAlphaOnly) return null
    // Even explicit alpha-only codes need a length floor so short words
    // and button labels do not slip through.
    if (cleaned.length < 6) return null
  }

  return cleaned
}

/**
 * Letter-only tokens need the explicit option. An alphanumeric charset
 * expectation is not enough: page fields report "alnum" for ordinary
 * numeric codes too, and it would turn every nearby 6-letter word
 * ("PLEASE", "VERIFY") into a candidate that outranks the real code.
 */
function shouldAllowAlphaOnly(opts: OTPExtractOptions): boolean {
  return opts.allowAlphaOnly === true
}

/** Shortest letter-only code accepted, same floor as the explicit option. */
const ANCHORED_ALPHA_MIN_LENGTH = 6

/**
 * Length at which a letter-only code may be accepted without the
 * explicit option: the page field is known to take letters and to have
 * exactly this many characters.
 */
function anchoredAlphaLength(opts: OTPExtractOptions, allowAlnum: boolean): number | undefined {
  if (!allowAlnum) return undefined
  const charset = opts.expectedShape?.charset ?? opts.expectedCharset
  const length = opts.expectedShape?.len ?? opts.expectedLength
  if (charset !== 'alnum' || length === undefined) return undefined
  return length >= ANCHORED_ALPHA_MIN_LENGTH ? length : undefined
}

/** Own copies of the keyword matchers, so their state is not shared. */
const ANNOUNCING_KEYWORD_SCANS: ReadonlyArray<RegExp> = [CODE_KEYWORDS_MATCHER, CODE_WEAK_KEYWORDS_MATCHER].map(
  re => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
)

/**
 * What may stand between a code keyword and the value it announces.
 *
 * The value must be introduced directly: by a colon, equals sign or
 * spaced dash, or by a linking word ("is", "lautet", "est"), optionally
 * with a colon.
 * Up to three words may come before that, because the keyword is often
 * only the head of the phrase: "code de vérification est :", "code to
 * sign in:", "kod weryfikacyjny to:". The words are listed without
 * accents, as the text is compared after accents have been removed.
 *
 * A call-to-action on the line after a code ("482913" then "VERIFY") has
 * no such introduction and does not match.
 */
const ANNOUNCEMENT_GAP =
  /^(?:[\s,]*[\p{L}\p{N}'’-]+){0,3}?\s*(?:[:=：]|\s[-–—]|(?<![\p{L}\p{N}])(?:is|ist|lautet|est|es|e|er|ar|jest|je)\s*[:=：]?)\s*$/iu

/**
 * How the text before a token announces it as a code:
 * - 'adjacent': the keyword stands directly before it ("the code RJKWMW")
 * - 'stated': a keyword introduces it ("code is", "code:", "code est :")
 * - null: neither
 */
function codeAnnouncement(before: string): 'adjacent' | 'stated' | null {
  // An opening quote or bracket belongs to the value, not to the wording.
  const normalized = normalizeKeywordText(before.replace(/[(\["'“‘«「【]$/u, ''))
  let keywordEnd = -1
  for (const scan of ANNOUNCING_KEYWORD_SCANS) {
    for (const m of normalized.matchAll(scan)) {
      keywordEnd = Math.max(keywordEnd, (m.index ?? 0) + m[0].length)
    }
  }
  if (keywordEnd < 0) return null
  const gap = normalized.slice(keywordEnd)
  if (/^\s*$/.test(gap)) return 'adjacent'
  // The matcher may take one boundary character after the keyword.
  return ANNOUNCEMENT_GAP.test(gap) || ANNOUNCEMENT_GAP.test(normalized.slice(keywordEnd - 1))
    ? 'stated'
    : null
}

/**
 * The value closes its line, sentence or clause: punctuation or the end
 * of the line follows, not another word. A space before the punctuation
 * is allowed, as removing markup around a code leaves one ("RJKWMW .").
 */
const ENDS_STATEMENT = /^[ \t]*[)\]"'”’»」】]?(?:[.!,;](?:[ \t\n]|$)|[ \t]*(?:\n|$))/

/**
 * A letter-only token is a code only when the email presents it as one.
 * It has to be written in capitals and be exactly as long as the field
 * expects, and one of these must hold:
 *
 * - a code keyword introduces it and it closes the line or sentence
 *   ("Your verification code is RJKWMW.", "Votre code est : RJKWMW",
 *   a keyword line followed by the code on its own line), or
 * - the keyword stands directly before it ("Use the code RJKWMW to
 *   sign in"), or
 * - "is your" or "as your" and the keyword follow it ("RJKWMW is your
 *   Acme verification code", "Enter RJKWMW as your verification code").
 *
 * Capitalised prose does not follow these forms. "PLEASE enter the
 * code" has no keyword before the word; "CODE IS LISTED BELOW" and
 * "CODE: PLEASE DO NOT SHARE" read on after it; a button label such as
 * "VERIFY" under the code has no introduction. A sentence written
 * entirely in capitals is skipped as well, since a capitalised word
 * proves nothing there.
 */
function isAnchoredAlphaCode(text: string, at: number, raw: string, length: number): boolean {
  if (raw.length !== length || !/^[A-Z]+$/.test(raw)) return false
  const end = at + raw.length

  const lineStart = text.lastIndexOf('\n', at - 1) + 1
  const nextBreak = text.indexOf('\n', end)
  const line = text.slice(lineStart, nextBreak === -1 ? text.length : nextBreak)
  const lead = line.slice(0, at - lineStart)
  // A shouted sentence proves nothing about a capitalised word ("YOUR
  // VERIFICATION CODE IS LISTED."). A label in capitals that ends in a
  // colon is a different thing and common ("OTP: RJKWMW", "YOUR
  // VERIFICATION CODE: RJKWMW").
  const others = lead + line.slice(end - lineStart)
  const otherWords = others.match(/\p{L}{2,}/gu) ?? []
  const afterLabel = /[:=：]\s*[(\["'“‘«「【]?$/u.test(lead)
  if (otherWords.length >= 3 && !/\p{Ll}/u.test(others) && !afterLabel) return false

  const announcement = codeAnnouncement(text.slice(Math.max(0, at - 64), at))
  if (announcement === 'adjacent') return true
  // A value set in quotes or brackets is delimited by them.
  const wrapped =
    /[(\["'“‘«「【]$/u.test(text.slice(Math.max(0, at - 1), at)) &&
    /^[)\]"'”’»」】]/u.test(text.slice(end, end + 1))
  if (announcement === 'stated' && (wrapped || ENDS_STATEMENT.test(text.slice(end)))) return true

  // Code first. Opening the line: "RJKWMW is your Acme verification
  // code" (the wording may continue on the next line). After an
  // instruction: "Enter RJKWMW as your verification code". A sentence
  // such as "You selected MOBILE as your OTP delivery method" is neither.
  const after = text.slice(end, end + 64)
  const opensLine = !/\p{L}/u.test(lead)
  const afterInstruction = /(?:^|[^\p{L}])(?:enter|use|type|input)\s+$/iu.test(lead)
  const codeFirst = opensLine
    ? /^\s+(?:is|ist|est|es)\s+(?:your|ihr|dein|votre|ton|tu|su)\s/i
    : afterInstruction
      ? /^\s+as\s+your\s/i
      : null
  return (
    codeFirst !== null &&
    codeFirst.test(after) &&
    ANNOUNCING_KEYWORD_SCANS.some(scan => normalizeKeywordText(after).search(new RegExp(scan.source, 'iu')) >= 0)
  )
}

/**
 * Generic "code" is only useful when it means an OTP. Phrases like
 * "country code" and "phone country code" are metadata labels; using
 * them as keyword anchors turns addresses and phone records into OTP
 * windows.
 */
function isNonOtpKeywordMatch(text: string, match: RegExpExecArray): boolean {
  const rawKeyword = match[0]
    ?.trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+/u, '')
  if (!rawKeyword) return false

  const genericCodeTerms = new Set([
    'code',
    'codigo',
    'kod',
    'kode',
    'kód',
    'codice',
    'código',
  ])

  if (!genericCodeTerms.has(rawKeyword)) {
    return false
  }

  const start = Math.max(0, match.index - 36)
  const end = Math.min(text.length, match.index + match[0].length + 36)
  const around = text.slice(start, end).toLowerCase()

  return (
    /\b(?:country|phone|postal|zip|area|dial(?:ling|ing)?|calling)\s+code\b/i.test(around) ||
    /\b(?:coupon|promo(?:tional)?|discount|voucher|referral|affiliate|invite|gutschein|rabatt)\s*[- ]?\s*code\b/i.test(around) ||
    /\b(?:status|error|source|tracking|booking|reservation|order)\s+code\b/i.test(around) ||
    /\b(?:claude\s+code|codepen|source\s+code|inline-code|code\s+editor|code\s+review|low-code|no-code|coding)\b/i.test(around)
  )
}

/**
 * SMS-style brand-prefix-code shape at the very start of the body.
 *
 * Matches the standard worldwide convention used by carriers and
 * brand-name SMS senders across scripts: "Amazon: 383931", "Яндекс: 12345",
 * "微信: 987654", "Discord:777888". Required components:
 *
 *   - optional leading non-letter/non-digit chars (skips whitespace,
 *     punctuation, emoji, etc., but stops before the first brand letter
 *     in any script)
 *   - a 3-25 char Unicode-letter-led brand token. Inner chars allow
 *     letters, digits, underscore, and the common brand specials `&'-`.
 *   - mandatory colon, optionally surrounded by whitespace
 *   - a 4-10 digit run with a trailing word-boundary
 *
 * Unicode notes: uses the `u` flag with `\p{L}` / `\p{N}` so Cyrillic,
 * Greek, CJK, Devanagari, Arabic and Turkish dotted-İ brand names all
 * admit. JavaScript's `\w` / `\W` are explicitly NOT Unicode-aware even
 * with `u`, so the original `^\W*[A-Za-z]` regex silently rejected
 * every non-Latin brand name.
 *
 * Deliberate false-negatives (worth the precision):
 *   - bracket forms: "[Brand] 123456" (no colon)
 *   - dash forms:   "Brand - 123456"  (no colon)
 *   - prose mentions of code later in the body ("Hello, Amazon: 12345 is...")
 *   - sender names with leading digits or dots ("3M:", "AT&T:")
 *
 * Deliberate rejections (the regression vectors):
 *   - "Your shipment of Item 123456" (multiple tokens before digits)
 *   - "Get 100000 points" (3-char first word fails brand-length minimum)
 *   - "$123456.00" (no leading alphabetic brand token)
 */
const BRAND_PREFIX_OTP_SHAPE = /^[^\p{L}\p{N}]*\p{L}[\p{L}\p{N}_&'\-]{2,24}\s*:\s*\d{4,10}\b/u

function hasBrandPrefixCodeShape(text: string): boolean {
  return BRAND_PREFIX_OTP_SHAPE.test(text)
}

function hasExpectedShapeForWeakOtp(opts: OTPExtractOptions): boolean {
  return (
    opts.expectedLength !== undefined ||
    opts.expectedCharset !== undefined ||
    opts.expectedShape?.len !== undefined ||
    opts.expectedShape?.charset !== undefined
  )
}

function candidateMatchesExpectedShape(
  c: InternalCandidate,
  opts: OTPExtractOptions
): boolean {
  const expectedLength = opts.expectedShape?.len ?? opts.expectedLength
  const expectedCharset = opts.expectedShape?.charset ?? opts.expectedCharset

  if (expectedLength !== undefined && c.length !== expectedLength) {
    return false
  }

  if (expectedCharset === 'digits' && c.charset !== 'digits') {
    return false
  }

  return true
}

function hasWeakOtpCandidateSupport(
  text: string,
  c: InternalCandidate,
  opts: OTPExtractOptions
): boolean {
  if (!candidateMatchesExpectedShape(c, opts)) return false

  const around = candidateWindow(text, c, 112).toLowerCase()
  if (isPasswordResetManagementContext(around)) return false

  return (
    hasSmsAppHashShape(text) ||
    hasCompactSmsLikeBody(text) ||
    hasSecurityShareContext(around)
  )
}

function hasCompactSmsLikeBody(text: string): boolean {
  const lineCount = text.split(/\n+/).filter(Boolean).length
  return text.length <= 260 && lineCount <= 4
}

function hasSmsAppHashShape(text: string): boolean {
  return /(?:^|\s)@[A-Za-z0-9.-]{3,80}\s+#?[A-Za-z0-9]{4,10}\s+B\d{3}\b/i.test(text)
}

function hasSecurityShareContext(around: string): boolean {
  return (
    /\b(?:do\s+not|don't|never)\s+share\b/i.test(around) ||
    /\b(?:share|send|give)\s+(?:it|this|code|password)\s+to\s+(?:no\s+one|nobody|anyone)\b/i.test(around) ||
    /\b(?:kimseyle|kimse\s+ile)\s+payla[sş]/i.test(around) ||
    /\b(?:guvenlig|g[üu]venli[gğ])\b/i.test(around) ||
    /\b(?:ne\s+partagez|no\s+comparta|não\s+compartilhe|non\s+condividere|nicht\s+teilen|niet\s+delen)\b/i.test(around)
  )
}

function isPasswordResetManagementContext(around: string): boolean {
  // Use Unicode-aware lookarounds instead of `\b`. Native `\b` only counts
  // ASCII word characters, so a "ş" or "é" left-edge silently bypasses the
  // guard for localized phrases like "Réinitialiser votre mot de passe"
  // or "Şifrenizi sıfırlayın".
  return PASSWORD_RESET_PATTERNS.some(p => p.test(around))
}

const PASSWORD_RESET_PATTERNS: ReadonlyArray<RegExp> = [
  // English — `passcode` / `pass code` are treated the same as
  // `password` here because they are duplicated in both the strong and
  // weak keyword tables; the strong-path candidate filter still needs
  // to recognize their reset/management copy.
  /(?<![\p{L}\p{M}\p{N}])(?:reset|forgot|recover|change|update)\s+(?:your\s+)?(?:password|passcode|pass\s+code)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:password|passcode|pass\s+code)\s+(?:reset|recovery|change|update)(?![\p{L}\p{M}\p{N}])/iu,
  // Turkish — base words admit possessive/case suffixes ("Şifrenizi
  // sıfırlayın"), so allow Latin-letter morphology between/after the
  // root verbs.
  /(?<![\p{L}\p{M}\p{N}])(?:sifre|şifre|parola)[\p{L}\p{M}]*\s+(?:sifirla|sıfırla|yenile|degistir|değiştir)[\p{L}\p{M}]*(?![\p{L}\p{M}\p{N}])/iu,
  // French
  /(?<![\p{L}\p{M}\p{N}])(?:réinitialiser|reinitialiser|récupérer|recuperer|changer|modifier|mettre\s+à\s+jour)\s+(?:votre\s+|ton\s+|le\s+)?mot\s+de\s+passe(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])mot\s+de\s+passe\s+(?:oublié|perdu|réinitialisé|réinitialisation|récupération)(?![\p{L}\p{M}\p{N}])/iu,
  // Spanish — covers both infinitive ("restablecer") and imperative
  // ("restablece tu contraseña"), the more common CTA form.
  /(?<![\p{L}\p{M}\p{N}])(?:restablece|restablecer|recupera|recuperar|cambia|cambiar|actualiza|actualizar|olvidaste|olvidé)\s+(?:tu\s+|su\s+|la\s+|el\s+)?(?:contraseña|clave)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:contraseña|clave)\s+(?:olvidada|nueva|restablecida|recuperación)(?![\p{L}\p{M}\p{N}])/iu,
  // German
  /(?<![\p{L}\p{M}\p{N}])passwort\s+(?:zurücksetzen|zuruecksetzen|ändern|aendern|aktualisieren|erneuern|wiederherstellen|vergessen)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:neues|neu)\s+passwort(?![\p{L}\p{M}\p{N}])/iu,
  // Italian — allow up to two chained articles ("Reimposta la tua
  // password", "cambia la sua password").
  /(?<![\p{L}\p{M}\p{N}])(?:reimposta|reimpostare|recupera|recuperare|cambia|cambiare|aggiorna|aggiornare|dimenticato|dimenticata)\s+(?:(?:la|il|tua|sua|mia|tuo|suo|mio)\s+){0,2}password(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])password\s+(?:dimenticata|smarrita|nuova)(?![\p{L}\p{M}\p{N}])/iu,
  // Portuguese
  /(?<![\p{L}\p{M}\p{N}])(?:redefinir|recuperar|alterar|atualizar|esqueci|esqueceu)\s+(?:sua\s+|a\s+|o\s+)?(?:senha|palavra-passe)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:senha|palavra-passe)\s+(?:esquecida|nova|redefinida)(?![\p{L}\p{M}\p{N}])/iu,
  // Dutch
  /(?<![\p{L}\p{M}\p{N}])(?:reset|herstel|wijzig|verander|update|vernieuw)\s+(?:uw\s+|je\s+|jouw\s+|het\s+)?wachtwoord(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])wachtwoord\s+(?:resetten|herstellen|wijzigen|veranderen|vernieuwen|vergeten|opnieuw\s+instellen|nieuw)(?![\p{L}\p{M}\p{N}])/iu,
  // Swedish
  /(?<![\p{L}\p{M}\p{N}])(?:återställ|aterstall|ändra|andra|byt|byta|uppdatera|glömt|glomt)\s+(?:ditt\s+|ert\s+)?(?:lösenord|losenord)[\p{L}\p{M}]*(?![\p{L}\p{M}\p{N}])/iu,
  // Finnish
  /(?<![\p{L}\p{M}\p{N}])(?:palauta|palauttaa|vaihda|muuta|päivitä|paivita|unohditko|unohtunut)\s+salasana[\p{L}\p{M}]*(?![\p{L}\p{M}\p{N}])/iu,
  // Danish
  /(?<![\p{L}\p{M}\p{N}])(?:nulstil|gendan|skift|ændr|aendr|opdater|glemt)\s+(?:din\s+|dit\s+)?adgangskode(?![\p{L}\p{M}\p{N}])/iu,
  // Norwegian
  /(?<![\p{L}\p{M}\p{N}])(?:tilbakestill|gjenopprett|endre|bytt|oppdater|glemt)\s+passord[\p{L}\p{M}]*(?:\s+ditt)?(?![\p{L}\p{M}\p{N}])/iu,
  // Polish
  /(?<![\p{L}\p{M}\p{N}])(?:resetuj|zresetuj|odzyskaj|zmień|zmien|aktualizuj|przypomnij)\s+(?:swoje\s+)?has(?:ł|l)o(?![\p{L}\p{M}\p{N}])/iu,
  // Czech
  /(?<![\p{L}\p{M}\p{N}])(?:obnovit|resetovat|změnit|zmenit|aktualizovat|zapomenuté|zapomenute)\s+(?:svoje\s+)?heslo(?![\p{L}\p{M}\p{N}])/iu,
  // Russian
  /(?<![\p{L}\p{M}\p{N}])(?:сбросить|восстановить|изменить|обновить|забыли|забыл|новый)\s+(?:ваш\s+)?пароль(?![\p{L}\p{M}\p{N}])/iu,
  // Ukrainian
  /(?<![\p{L}\p{M}\p{N}])(?:скинути|відновити|змінити|оновити|забули|новий)\s+(?:ваш\s+)?пароль(?![\p{L}\p{M}\p{N}])/iu,
  // Hindi
  /(?<![\p{L}\p{M}\p{N}])(?:अपना\s+)?पासवर्ड\s+(?:रीसेट|बदलें|बदले|अपडेट|पुनर्प्राप्त|नया)(?:\s+करें)?(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:रीसेट|बदलें|बदले|अपडेट|पुनर्प्राप्त)\s+(?:अपना\s+)?पासवर्ड(?![\p{L}\p{M}\p{N}])/iu,
  // Arabic
  /(?<![\p{L}\p{M}\p{N}])(?:إعادة\s+تعيين|اعادة\s+تعيين|استعادة|تغيير|تحديث)\s+(?:كلمة\s+المرور|كلمة\s+سر)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:كلمة\s+المرور|كلمة\s+سر)\s+(?:الجديدة|جديدة|نسيت|إعادة\s+تعيين|اعادة\s+تعيين|استعادة)(?![\p{L}\p{M}\p{N}])/iu,
  // Japanese
  /(?<![\p{L}\p{M}\p{N}])パスワード(?:を)?(?:リセット|再設定|変更|更新|復元)(?:して(?:ください|下さい)?|する|します)?(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])(?:新しい|新規)パスワード(?![\p{L}\p{M}\p{N}])/iu,
  // Korean
  /(?<![\p{L}\p{M}\p{N}])비밀번호(?:를)?\s*(?:재설정|초기화|변경|복구|업데이트)(?:하세요|합니다)?(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])새\s*비밀번호(?![\p{L}\p{M}\p{N}])/iu,
  // Chinese
  /(?<![\p{L}\p{M}\p{N}])(?:重置|找回|修改|更改|更新|恢复)密码(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])密码(?:重置|找回|修改|更改|更新|恢复)(?![\p{L}\p{M}\p{N}])/iu,
  /(?<![\p{L}\p{M}\p{N}])新密码(?![\p{L}\p{M}\p{N}])/iu,
  // Wi-Fi / network passwords (any language)
  /(?<![\p{L}\p{M}\p{N}])(?:wi[-\s]?fi|wireless|network|router)\s+(?:password|passcode|passwort|senha|wachtwoord|şifre|sifre|contraseña|clave|mot\s+de\s+passe)(?![\p{L}\p{M}\p{N}])/iu,
]

function isPlausibleOtpCandidate(text: string, c: InternalCandidate): boolean {
  const around = candidateWindow(text, c, 96).toLowerCase()
  // Prefix-only window: text directly preceding the candidate. Reset
  // flows announce the verb first ("Reset your password: 123456");
  // legitimate OTP messages mention reset only as a trailing disclaimer
  // ("Your code is 123456. If you did not request this, reset your
  // password..."). Filtering on the prefix only catches the reset
  // flows without false-rejecting OTP-with-disclaimer messages.
  const beforeCandidate = text.slice(Math.max(0, c.start - 96), c.start).toLowerCase()

  if (isEmbeddedInUrl(text, c)) return false
  if (isCssToken(text, c)) return false
  if (isSmsAppHashToken(text, c)) return false
  if (isDateOrdinal(c.code)) return false
  // Only a code with digits can be told apart from a promotional word by
  // its own sentence ("Your code is SUMMER. Save 20%..."), so letter-only
  // candidates keep the plain veto.
  const ownSentence = /\d/.test(c.code) ? candidateSentence(text, c).toLowerCase() : undefined
  if (isCommercialCodeContext(around, ownSentence)) return false
  if (isSoftwareCodeContext(around)) return false
  if (isStandaloneYear(c.code) && !hasStrongOtpContext(around)) return false
  // Universal password-reset/management guard. Catches keyword-strong
  // matches that the weak-only `hasWeakOtpCandidateSupport` cannot see
  // (e.g. English `passcode` / `pass code` are duplicated in both
  // tables, and the strong path runs first).
  if (isPasswordResetManagementContext(beforeCandidate)) return false

  return true
}

function candidateWindow(text: string, c: InternalCandidate, radius: number): string {
  return text.slice(Math.max(0, c.start - radius), Math.min(text.length, c.end + radius))
}

function isSmsAppHashToken(text: string, c: InternalCandidate): boolean {
  return /^B\d{3}$/i.test(c.code) && hasSmsAppHashShape(text)
}

function isEmbeddedInUrl(text: string, c: InternalCandidate): boolean {
  const segment = surroundingSegment(text, c.start, c.end)
  if (!segmentIncludesCandidate(segment, c)) return false

  return (
    /(?:https?:\/\/|www\.)/i.test(segment) ||
    /[?&][A-Za-z0-9_.~-]{1,40}=/.test(segment) ||
    /\/[A-Za-z0-9._~%+-]{4,}/.test(segment) ||
    /[A-Za-z0-9._~%+-]{16,}/.test(segment) && /[/?#&=]/.test(segment)
  )
}

function surroundingSegment(text: string, start: number, end: number): string {
  let left = start
  let right = end

  while (left > 0 && !/[\s<>"'()]/.test(text[left - 1])) left -= 1
  while (right < text.length && !/[\s<>"'()]/.test(text[right])) right += 1

  return text.slice(left, right)
}

function segmentIncludesCandidate(segment: string, c: InternalCandidate): boolean {
  const upper = segment.toUpperCase()
  return upper.includes(c.raw.toUpperCase()) || upper.includes(c.code)
}

function isCssToken(text: string, c: InternalCandidate): boolean {
  if (/^\d{1,4}(?:PX|EM|REM|VH|VW|PT|%)$/i.test(c.code)) {
    return true
  }

  if (!/^[0-9A-F]{6}$/i.test(c.code)) {
    return false
  }

  const around = candidateWindow(text, c, 40).toLowerCase()
  const escapedRaw = escapeRegExp(c.raw)
  return (
    new RegExp(`#\\s*${escapedRaw}`, 'i').test(around) ||
    /\b(?:background-color|color|border-color|style|inline-code)\b/i.test(around)
  )
}

/**
 * Coupon / discount context around a candidate.
 *
 * Only wording that is commercial on its own counts: coupon and
 * discount nouns (including compounds such as "Gutscheincode" or
 * "Rabattaktion"), and savings phrases that carry a percentage.
 * Everyday words that also occur in verification mail ("Aktion",
 * "oferta", "buono", "deal", "sale", "invite", "sparen") are matched
 * only as part of such a compound or next to a percentage.
 *
 * Boundaries are Unicode-aware lookarounds; native `\b` treats accented
 * letters as non-word characters and misses "économisez" or "cupón".
 */
const WORD_START = '(?<![\\p{L}\\p{N}])'
const WORD_END = '(?![\\p{L}\\p{N}])'
const PERCENTAGE = '(?:\\d{1,3}\\s?%|%\\s?\\d{1,3})'
const SAVINGS_VERB =
  '(?:sav(?:e|ings?)|spar(?:en|e|t|st)|ahorr\\p{L}*|[ée]conomis\\p{L}*|risparmi\\p{L}*|economiz\\p{L}*|bespaar\\p{L}*|oszcz[eę]d\\p{L}*)'

const COMMERCIAL_NOUNS: ReadonlyArray<string> = [
  // English
  'coupons?', 'promo(?:tional)?', 'discounts?', 'vouchers?', 'referral', 'affiliate',
  'register\\s+now', '(?:invite|invitation|sale|deal|offer)[\\s-]?code',
  // German
  'gutschein\\p{L}*', '(?:aktions|angebots)code', 'schulungskatalog', 'firmenkonditionen',
  // German, Polish, Scandinavian: Rabatt, Rabattcode, Rabattaktion, rabat, rabatowy
  'rabat\\p{L}*',
  // Turkish
  'indirim\\p{L}*', 'kupon\\p{L}*', 'promosyon\\p{L}*', 'kampanya\\p{L}*', 'f[ıi]rsat',
  'tasarruf', 'y[üu]zde',
  // French
  'r[ée]duction', 'remise', 'code\\s+promo(?:tionnel)?', 'promotion', 'soldes',
  // Spanish, Portuguese
  'descuento', 'desconto', 'cup[oó]n(?:es)?', 'cup[oã]m', 'promoci[oó]n', 'promo[cç][aã]o',
  'c[oó]digo\\s+promocional',
  // Italian
  'scont[oi]', 'promozione', 'codice\\s+promo',
  // Dutch
  'korting\\p{L}*', 'actiecode', 'aanbieding',
  // Polish
  'promocj\\p{L}*', 'zni[zż]k\\p{L}*',
]

const COMMERCIAL_CONTEXT_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`${WORD_START}(?:${COMMERCIAL_NOUNS.join('|')})${WORD_END}`, 'iu'),
  new RegExp(`${WORD_START}${SAVINGS_VERB}${WORD_END}[^\\n]{0,30}?${PERCENTAGE}`, 'iu'),
  new RegExp(`${PERCENTAGE}[^\\n]{0,30}?${WORD_START}${SAVINGS_VERB}${WORD_END}`, 'iu'),
  /\buse\s+(?:the\s+)?code\b.{0,40}\b(?:save|off|discount|deal|sale|register)\b/i,
  /\b(?:save|get)\s+\d{1,3}%\b/i,
  /\d{1,3}%\s+(?:off|discount|rabatt)\b/i,
  /\blifetime\s+(?:license|deal|access)\b/i,
]

function isCommercialCodeContext(around: string, sentence?: string): boolean {
  if (!COMMERCIAL_CONTEXT_PATTERNS.some(p => p.test(around))) return false
  // A sentence that names the code for what it is ("Your verification
  // code is 482913.") keeps it when the commercial wording sits in a
  // neighbouring sentence, such as a promotional line in the footer. A
  // bare "Your code is 482913" next to an offer could be the coupon.
  if (
    sentence !== undefined &&
    hasExplicitOtpWording(sentence) &&
    !COMMERCIAL_CONTEXT_PATTERNS.some(p => p.test(sentence))
  ) {
    return false
  }
  return true
}

/** The sentence or line that contains the candidate. */
function candidateSentence(text: string, c: InternalCandidate): string {
  const before = text.slice(Math.max(0, c.start - 160), c.start)
  const after = text.slice(c.end, Math.min(text.length, c.end + 160))
  const head = before.split(/[.!?]\s|\n/).pop() ?? ''
  const tail = after.split(/[.!?](?:\s|$)|\n/)[0] ?? ''
  return head + text.slice(c.start, c.end) + tail
}

/** True when no sentence or line break lies between the two candidates. */
function inSameSentence(text: string, a: InternalCandidate, b: InternalCandidate): boolean {
  const [first, second] = a.start <= b.start ? [a, b] : [b, a]
  return !/[.!?]\s|\n/.test(text.slice(first.end, second.start))
}

function isSoftwareCodeContext(around: string): boolean {
  if (hasStrongOtpContext(around)) return false

  return /\b(?:claude\s+code|codepen|source\s+code|inline-code|code\s+editor|code\s+review|low-code|no-code|coding|api\s+code|tutorials?|exercises?|classroom|w3schools|github|pull\s+request|issue\s+#?\d+|refactor|usecallback|current\s+docs|repository|repo)\b/i.test(around)
}

function isDateOrdinal(code: string): boolean {
  return /^\d{1,2}(?:ST|ND|RD|TH)$/i.test(code)
}

function isStandaloneYear(code: string): boolean {
  return /^(?:19|20)\d{2}$/.test(code)
}

/** Wording that only a verification message uses: "verification code", "login code". */
function hasExplicitOtpWording(around: string): boolean {
  return /\b(?:single-use|one[-\s]?time|verification|security|login|sign[-\s]?in|auth(?:entication)?|passcode|otp)\s+code\b/i.test(around)
}

function hasStrongOtpContext(around: string): boolean {
  return hasExplicitOtpWording(around) ||
    /\b(?:your|enter|use)\s+(?:verification\s+|security\s+|login\s+|sign[-\s]?in\s+|auth(?:entication)?\s+)?code\s+(?:is|below|to)\b/i.test(around)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Extract raw shape bias score for tiebreaking in sort
 *
 * @param c - Internal candidate
 * @param opts - Extraction options
 * @returns Raw shape bias score (can be negative for penalties)
 */
function getShapeBias(c: InternalCandidate, opts: OTPExtractOptions): number {
  // Priority 1: Use expectedShape if provided
  if (opts.expectedShape) {
    return shapeScore(c.code, opts.expectedShape)
  }
  // Priority 2: Construct shape from individual fields
  else if (opts.expectedLength || opts.expectedCharset) {
    const expectedShape: ExpectedShape = {
      len: opts.expectedLength,
      charset: opts.expectedCharset
    }
    return shapeScore(c.code, expectedShape)
  }
  // No shape expectations
  return 0
}

/**
 * Compute base score from expectations (length/charset alignment)
 *
 * This function applies shape bias scoring when expected OTP characteristics
 * are provided. Shape bias uses the shapeScore function from shape-matcher
 * to evaluate how well a candidate matches the expected length and charset.
 *
 * When expectedShape is provided, the shape score is calculated and directly
 * added to the base score. Otherwise, falls back to individual expectedLength
 * and expectedCharset fields for backward compatibility.
 *
 * @param c - Internal candidate to score
 * @param opts - Extraction options containing expected shape characteristics
 * @returns Base confidence score (0..1 range after clamping)
 */
function baseScore(c: InternalCandidate, opts: OTPExtractOptions): number {
  let s = 0.5 // base prior

  // Priority 1: Use expectedShape if provided (preferred approach)
  if (opts.expectedShape) {
    const shapeBias = shapeScore(c.code, opts.expectedShape)
    s += shapeBias // Shape score is in 0..1 scale (e.g., 0.20 for exact length match)
  }
  // Priority 2: Construct shape from individual fields (backward compatibility)
  else if (opts.expectedLength || opts.expectedCharset) {
    const expectedShape: ExpectedShape = {
      len: opts.expectedLength,
      charset: opts.expectedCharset
    }
    const shapeBias = shapeScore(c.code, expectedShape)
    s += shapeBias
  }
  // Priority 3: Fallback heuristics when no expectations provided
  else {
    if (c.charset === 'digits') {
      if (c.length === 6 || c.length === 8) s += 0.08
      else if (c.length === 4) s += 0.0 // No bonus for 4-digit to keep confidence lower
    }
    if (c.charset === 'alnum' && (c.length >= 6 && c.length <= 8)) s += 0.05
  }

  return s
}

/** Keyword proximity signal: closer keyword → higher score */
function nearestKeywordSignal(text: string, c: InternalCandidate, kw: RegExp): { score: number; distance: number; keyword?: string } {
  kw.lastIndex = 0
  let bestDist = Number.MAX_SAFE_INTEGER
  let bestKw: string | undefined

  let m: RegExpExecArray | null
  while ((m = kw.exec(text))) {
    if (isNonOtpKeywordMatch(text, m)) continue

    const center = m.index + m[0].length / 2
    const dist = distancePointToRange(center, c.start, c.end)
    if (dist < bestDist) {
      bestDist = dist
      bestKw = m[0]
    }
  }

  if (bestDist === Number.MAX_SAFE_INTEGER) {
    // No keyword found at all (edge fallback); penalize slightly
    return { score: -0.05, distance: bestDist }
  }

  // Map distance to a 0..0.42 boost (inverse); within 20 chars ≈ 0.42, 120 chars ≈ 0.08
  // Increased from 0.3 max to make keyword proximity more impactful
  const boost = Math.max(0.08, 0.42 * Math.exp(-bestDist / 45))
  return { score: boost, distance: bestDist, keyword: sanitizeKw(bestKw) }
}

function sanitizeKw(s?: string): string | undefined {
  return s?.trim().slice(0, 40)
}

function distancePointToRange(p: number, a: number, b: number): number {
  if (p < a) return a - p
  if (p > b) return p - b
  return 0
}

/**
 * Keyword distance (characters) at or below which the footer penalty is
 * skipped: the code is adjacent to its keyword, so trailing help text is
 * a courtesy line rather than a footer the code belongs to.
 */
const FOOTER_PENALTY_MIN_KEYWORD_DISTANCE = 40

/** Penalize codes inside obvious footers/signatures/unsubscribe blocks */
function footerPenalty(text: string, c: InternalCandidate): { applies: boolean } {
  // Only scan text AFTER the code. Real footers sit below the content;
  // scanning before the code produced false penalties when a preamble
  // contained neutral terms like "support" or "help" in a sentence
  // like "Need help? Your code is 123456."
  const after = text.slice(c.end, Math.min(text.length, c.end + 160)).toLowerCase()
  const footerHints =
    /\b(?:unsubscribe|preferences|support|help|customer\s+service|do\s+not\s+reply|please\s+do\s+not\s+reply|sent\s+from|regards|kind\s+regards|signature)\b/i
  return { applies: footerHints.test(after) }
}

/**
 * Heuristic filter: is the candidate part of a phone number?
 *
 * The candidate itself has to be phone digits. A message that merely
 * mentions a phone or a call ("verify your phone number: 123456",
 * "we will never call you") keeps its code. Rejected are:
 *   - digits that directly follow a tel/phone/fax/call label
 *     ("Tel: +90 555 123 4567", "Call us at 0850 222 3344")
 *   - one group of a grouped number with 9 or more digits
 */
function isNotPhoneLike(c: OTPCandidate, text: string): boolean {
  if (c.charset !== 'digits') return true
  if (c.length >= 9) return false // long pure number → likely not OTP

  const start = c.context?.start
  const end = c.context?.end
  if (start === undefined || end === undefined) return true

  if (PHONE_LABEL_BEFORE.test(text.slice(Math.max(0, start - 40), start))) return false
  return !isGroupOfPhoneNumber(text, start, end)
}

/** A phone label, then nothing but phone-number characters up to the candidate. */
const PHONE_LABEL_BEFORE =
  /(?<![\p{L}\p{N}])(?:tel(?:e(?:ph|f)one?)?|phone|fax|call(?:\s+us)?(?:\s+(?:at|on))?)\s*[.:]{0,2}\s*\+?[\d ().\/-]*$/iu

/** Digit groups joined by single separators: "0850 222 3344", "+90 (555) 123-4567". */
const GROUPED_NUMBER = /\+?\(?\d+\)?(?:[ .\/-]\(?\d+\)?)+/g

/**
 * True if the candidate is one group of a grouped number with 9 or
 * more digits. The leading group counts only when it looks like a
 * dialling prefix ("+90", "(555)", "0850"): a code followed by a date,
 * an amount or a phone number is still the first group of such a run.
 */
function isGroupOfPhoneNumber(text: string, start: number, end: number): boolean {
  const from = Math.max(0, start - 24)
  const segment = text.slice(from, Math.min(text.length, end + 24))

  for (const m of segment.matchAll(GROUPED_NUMBER)) {
    const runStart = from + (m.index ?? 0)
    if (start < runStart || end > runStart + m[0].length) continue
    if (m[0].replace(/\D/g, '').length < 9) return false

    const leadingDigit = runStart + m[0].search(/\d/)
    if (start > leadingDigit) return true
    return /^(?:\+|\(|0\d{0,4}(?!\d))/.test(m[0])
  }
  return false
}

/**
 * Reject candidates that are the trailing digits of a transactional
 * reference number rather than a real OTP.
 *
 * Two grammars are detected, both anchored to the candidate's start
 * position so a real OTP appearing elsewhere in the same text is not
 * affected:
 *
 *   1. Reference label immediately preceding the candidate. A label
 *      token (`ref`, `reference`, `txn`, `tx`, `transaction`, `order`,
 *      `invoice`, `tracking`) followed only by ID-style noise
 *      (`:`, `.`, `#`, `-`, whitespace, alnum) up to the candidate.
 *      Catches "Ref: 1234", "txn ID 1234", "Order #1234".
 *
 *   2. Transactional grammar `[A-Z]{2,}\d{4,}-` immediately preceding
 *      the candidate. Catches the tail of compound IDs like
 *      `TXN20260505-1234` (the inner numeric `20260505` is excluded
 *      from candidacy by `RX_NUMERIC`'s look-behind, but the trailing
 *      `1234` is preceded only by `-` so it does match).
 *
 * Real OTP messages neighbor a verification keyword. When a message
 * carries both a real code and a reference tail, the OTP usually
 * outscores the tail and dedupe keeps the top entry; this filter is
 * mainly load-bearing for status-only messages ("OTP request pending,
 * Ref: TXN…") that contain no real code at all.
 */
function isNotTransactionReference(
  c: OTPCandidate,
  text: string
): boolean {
  // Dash-grouped alphanumerics ("AB12-3456") are shaped like order
  // references, so they go through the same label check as digits.
  if (c.charset !== 'digits' && !(c.raw ?? '').includes('-')) return true
  const start = c.context?.start
  if (start === undefined) return true

  // 30 chars is enough to capture "transaction id #" + a short ref ID;
  // cap at start to avoid scanning negative indices.
  const labelWindow = text.slice(Math.max(0, start - 30), start)
  const referenceLabel =
    /\b(?:ref(?:erence)?|txn|tx|transaction|order|invoice|tracking)\b[:.#\-\s]*[\w\-]*$/i
  if (referenceLabel.test(labelWindow)) return false

  const transactionalPrefix = /[A-Z]{2,}\d{4,}-$/
  const immediatePrefix = text.slice(Math.max(0, start - 25), start)
  if (transactionalPrefix.test(immediatePrefix)) return false

  return true
}

/** Reject candidates embedded in address/contact/domain metadata blocks. */
function isNotContactMetadata(c: OTPCandidate): boolean {
  const snip = (c.context?.snippet || '').toLowerCase()
  if (!snip) return true

  // "Address: 6295 ... City: ... State: ... Country code: ..."
  if (/\baddress\s*:\s*\d/.test(snip) && /\b(city|state|zip|postal|country)\b/.test(snip)) {
    return false
  }

  // Registrar/contact-review records often contain several metadata
  // fields in one compact block. These are not OTP contexts even when
  // a nearby label contains "country code" or "phone country code".
  const contactHints = [
    /\bcountry\s+code\b/,
    /\bphone\s+(?:country\s+)?code\b/,
    /\bphone\s+number\b/,
    /\bnameservers?\b/,
    /\bregistrant\b/,
    /\bicann\b/,
  ]
  const hitCount = contactHints.reduce((count, pattern) => (
    pattern.test(snip) ? count + 1 : count
  ), 0)

  if (hitCount >= 2 && /\b(address|city|state|zip|postal|country|phone)\b/.test(snip)) {
    return false
  }

  return true
}

/** Return a short snippet around a region */
function snippetAround(text: string, start: number, end: number, width = 40): string {
  const s = Math.max(0, start - width)
  const e = Math.min(text.length, end + width)
  const left = s > 0 ? '…' : ''
  const right = e < text.length ? '…' : ''
  return left + text.slice(s, e).replace(/\s+/g, ' ') + right
}

/** Dedupe candidates by code (keep max confidence; if tie, keep min distance to keyword) */
function dedupeByCode(cands: OTPCandidate[]): OTPCandidate[] {
  const map = new Map<string, OTPCandidate>()
  for (const c of cands) {
    const prev = map.get(c.code)
    if (!prev) {
      map.set(c.code, c)
    } else {
      if (
        c.confidence > prev.confidence ||
        (c.confidence === prev.confidence &&
          (c.context?.keywordDistance ?? Number.MAX_SAFE_INTEGER) <
            (prev.context?.keywordDistance ?? Number.MAX_SAFE_INTEGER))
      ) {
        map.set(c.code, c)
      }
    }
  }
  return Array.from(map.values())
}

/** Clamp helper */
function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}
