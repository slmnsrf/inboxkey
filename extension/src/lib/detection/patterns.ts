/**
 * Detection patterns and keywords for verification code field identification
 * Used by both Tier 1 and Tier 2 detection heuristics
 */

/**
 * Tier 1: Fast attribute patterns (name/id matching)
 * High confidence when found
 */
export const ATTRIBUTE_PATTERNS = {
  // Exact matches (highest priority)
  exact: /^(code|otp|token|pin|mfa|2fa|twofa|verify|verification)$/i,
} as const

/**
 * Split a name/id into lowercase word tokens.
 *
 * Splits on separators (anything that is not a letter or digit) and on
 * camelCase boundaries, so `verificationCode`, `otp_code`, `sms-code`
 * and `OTPCode` all yield a `code`/`otp` token. Must be given the
 * original-case value: lowercasing first erases the camelCase boundary.
 */
export function tokenizeIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

/**
 * Short keywords that only count as a whole token. Matching them as
 * substrings fired on everyday field names: `pin` in "shipping", `auth`
 * in "author", `code` in "barcode", `sms` in "smsmarketing".
 * "token" stays excluded - too broad.
 */
const CODE_TOKENS = new Set([
  'code', 'otp', 'totp', 'pin', 'mfa', 'tfa', '2fa', 'twofa', 'auth', 'sms',
  'verify', 'verification',
])

/**
 * Lowercase compounds written without a separator (`seccode`,
 * `authcode`, `otpcode`, `passcode`, `otpinput`). A known qualifier is
 * required on one side, so `pincode`, `barcode` and `zipcode` stay out.
 */
const CODE_COMPOUND_TOKEN = new RegExp(
  '^(?:' +
  '(?:auth|authentication|sec|security|otp|totp|sms|mfa|tfa|2fa|twofa|twofactor|' +
  'verify|verification|validation|confirm|confirmation|login|signin|email|mail|' +
  'pass|access|challenge)(?:code|otp|pin)' +
  '|' +
  '(?:otp|totp|code|pin|mfa|tfa|2fa|twofa|sms|auth|verify|verification)' +
  '(?:input|field|value|entry|box|token|number|digit|text)' +
  ')$'
)

/** Distinctive stems that are safe to match anywhere inside a token. */
const CODE_STEM = /verif|twofa|2fa/

/** "one time password / passcode / code / pin" written in any casing or separator style. */
const ONE_TIME_IDENTIFIER = /(?:^|_)one_?time_?(?:pass(?:word|code)?|code|pin)(?:_|$)/

/**
 * "pin code" is a postal code (India) far more often than a one-time
 * PIN, so the pair is not treated as a code identifier.
 */
const PIN_CODE_IDENTIFIER = /(?:^|_)pin_?codes?(?=_|$)/g

/**
 * True when a name/id identifies a verification code field
 * (contains match, 90% confidence in Tier 1).
 *
 * @param identifier - Original-case name or id attribute value
 */
export function matchesCodeIdentifier(identifier: string): boolean {
  const normalized = tokenizeIdentifier(identifier)
    .join('_')
    .replace(PIN_CODE_IDENTIFIER, '')

  if (ONE_TIME_IDENTIFIER.test(normalized)) return true

  for (const rawToken of normalized.split('_')) {
    // `otp1`, `code2`: a trailing index does not change the word.
    const token = rawToken.replace(/\d+$/, '') || rawToken
    if (!token) continue
    if (CODE_TOKENS.has(token) || CODE_TOKENS.has(rawToken)) return true
    if (CODE_COMPOUND_TOKEN.test(token)) return true
    if (CODE_STEM.test(token)) return true
  }

  return false
}

/** Tokens that say nothing about the purpose of a field (`field3`, `input_1`). */
const GENERIC_IDENTIFIER_TOKENS = new Set([
  'field', 'fld', 'input', 'inp', 'text', 'txt', 'textbox', 'textfield',
  'value', 'val', 'data', 'item', 'element', 'control', 'ctrl', 'form', 'entry', 'box',
])

/**
 * True when a name carries no meaning of its own, in which case the id
 * is the better identifier (`name="field3" id="verification-code"`).
 */
export function isGenericIdentifier(identifier: string): boolean {
  return tokenizeIdentifier(identifier).every(rawToken => {
    const token = rawToken.replace(/\d+$/, '')
    return token.length <= 1 || GENERIC_IDENTIFIER_TOKENS.has(token)
  })
}

/**
 * Tier 2: Label and nearby text patterns
 * Used for deep scanning when Tier 1 fails
 */
export const LABEL_PATTERNS = {
  // High confidence phrases
  verification: /verification\s*code/i,
  oneTimeCode: /\bone[-\s]time\s*code\b/i,
  enterCode: /enter\s*(?:the\s*)?code/i,
  digitCode: /\d+[-\s]digit\s*code/i,
  loginCode: /\b(?:log[-\s]?in|sign[-\s]?in)\s*code\b/i,
  smsCode: /sms\s*code/i,
  textCode: /text\s*(?:message\s*)?code/i,
  securityCode: /security\s*code/i,
  authCode: /auth(?:entication)?\s*code/i,
  // "Confirmation code" doubles as a booking reference and "passcode"
  // as a static PIN, so both score below the unambiguous phrases.
  confirmationCode: /\bconfirmation\s*code\b/i,
  passcode: /\bpasscode\b/i,

  // Medium confidence phrases
  otp: /\b(?:otp|one[-\s]time\s*pass(?:word|code)?)\b/i,
  twoFactor: /\b(?:2fa|two[-\s]factor|mfa|multi[-\s]factor)\b/i,
  verify: /verify\s*(?:your\s*)?(?:account|identity|email|phone)/i,

  // Lower confidence (generic)
  code: /\b(?:enter|input|provide)\s*(?:your\s*)?code\b/i,
} as const

/**
 * Placeholder text patterns
 */
export const PLACEHOLDER_PATTERNS = {
  codeFormat: /^\d{4,8}$|^[\d\s-]{4,12}$/,
  codeWords: /(?:code|otp|verify|token|pin)/i,
  examples: /(?:123456|000000|enter.*code)/i,
} as const

/**
 * Pattern attribute matching (HTML5 pattern attribute)
 */
export const HTML_PATTERN_DETECTION = {
  digits: /^(?:\\d|\[0-9\]|\[\\d\])\{\s*(\d+)\s*\}$/,  // [0-9]{6}, \d{6}
  range: /^(?:\\d|\[0-9\]|\[\\d\])\{\s*(\d+)\s*,\s*(\d+)\s*\}$/,  // [0-9]{4,8}
} as const

export function getCodeLengthRangeFromPattern(pattern: string): { min: number; max: number } | null {
  const normalized = pattern.trim().replace(/^\^/, '').replace(/\$$/, '')
  const exact = normalized.match(HTML_PATTERN_DETECTION.digits)
  if (exact) {
    const length = parseInt(exact[1], 10)
    return { min: length, max: length }
  }

  const range = normalized.match(HTML_PATTERN_DETECTION.range)
  if (range) {
    return {
      min: parseInt(range[1], 10),
      max: parseInt(range[2], 10),
    }
  }

  return null
}

/**
 * Autocomplete attribute values that indicate verification codes
 */
export const AUTOCOMPLETE_VALUES = [
  'one-time-code',
  'one-time-password',
  'otp',
] as const

/**
 * Autocomplete tokens that name a different kind of field outright:
 * payment card details, postal code, birthday, password, phone number,
 * street address. A field carrying one of them is never a code field,
 * whatever its shape (a card security code is numeric and 3-4 long).
 */
const NON_CODE_AUTOCOMPLETE_TOKEN =
  /^(?:cc-.+|postal-code|bday(?:-.+)?|new-password|current-password|tel(?:-.+)?|street-address)$/

/**
 * `new-password` / `current-password` are also widely used only to
 * switch browser autofill off, so Tier 1 lets an explicit code
 * identifier (name="otp") outweigh them.
 */
export const PASSWORD_AUTOCOMPLETE_TOKENS: readonly string[] = ['new-password', 'current-password']

/**
 * First autocomplete token that rules the field out, or null.
 *
 * @param tokens - Lowercase autocomplete tokens of the field
 */
export function getNonCodeAutocompleteToken(tokens: readonly string[]): string | null {
  return tokens.find(token => NON_CODE_AUTOCOMPLETE_TOKEN.test(token)) || null
}

/**
 * Placeholder that is a date mask (MM/YY, DD.MM.YYYY, MM-YYYY, also the
 * AA / JJ / TT year and day letters of other locales). Short numeric
 * fields with such a mask are card expiry or birthday fields.
 */
export const DATE_MASK_PLACEHOLDER =
  /^\s*(?:mm|dd|yy(?:yy)?|aa(?:aa)?|jj(?:jj)?|tt)\s*[\/.\-]\s*(?:mm|dd|yy(?:yy)?|aa(?:aa)?|jj(?:jj)?|tt)/i

/**
 * Input types that can plausibly hold a verification code.
 *
 * Anything outside this set (radio, checkbox, button, submit, reset,
 * file, image, color, date, time, range, hidden, password, email,
 * search, url) is rejected up front: a single radio named "otp" or a
 * checkbox with autocomplete="one-time-code" is still not a code field,
 * and 5+ same-type radios in distinct label parents otherwise sneak
 * through split-input grouping (Microsoft codeEntry maxLength=-1 path).
 *
 * Password is intentionally excluded - tier1 layer 2 already rejects
 * type=password before this check would matter.
 */
export const RELEVANT_INPUT_TYPES = [
  'text',
  'tel',
  'number',
] as const

const RELEVANT_INPUT_TYPE_SET: Set<string> = new Set(RELEVANT_INPUT_TYPES)

/**
 * True if the input's type can plausibly hold a verification code.
 * Use this at every entry point that collects candidate fields so a
 * radio/checkbox can never reach the scoring or split-grouping paths.
 */
export function isRelevantInputType(input: HTMLInputElement): boolean {
  return RELEVANT_INPUT_TYPE_SET.has(input.type)
}

/**
 * Inputmode values that suggest verification codes
 */
export const NUMERIC_INPUT_MODES = [
  'numeric',
  'tel',
  'decimal',
] as const

/**
 * Max length values typical for verification codes
 */
export const TYPICAL_CODE_LENGTHS = {
  min: 4,
  max: 8,
} as const

/**
 * Keywords to exclude (false positives)
 * These patterns suggest the field is NOT a verification code
 *
 * IMPORTANT: Use [\s\-_] for field identifier patterns to catch:
 * - snake_case (Python, Ruby, REST APIs, Salesforce)
 * - kebab-case (HTML attributes)
 * - space-separated (rare but valid)
 *
 * Examples:
 * - zip_code, zip-code, zip code → zip[\s\-_]?code
 * - user_name, user-name, username → user[\s\-_]?name
 * - first_name, first-name, firstname → ^(?:first|last|full)[\s\-_]?name$
 */
export const EXCLUSION_PATTERNS = {
  captcha: /captcha|re[\s\-_]?captcha|hcaptcha|turnstile/i,
  password: /password/i,
  email: /^e[\s\-_]?mail$/i,  // Exact match only - don't exclude "email_code"
  username: /user[\s\-_]?name/i,
  search: /search/i,
  name: /^(?:first|last|full)[\s\-_]?name$/i,
  address: /address/i,
  phone: /phone.*number/i,  // Full phone number, not just verification
  zip: /zip[\s\-_]?code/i,
  postcode: /post[\s\-_]?code/i,
  postal: /postal/i,
  card: /card.*number/i,
  card_security: /card[\s\-_]?security[\s\-_]?code/i,
  cvv: /cvv|cvc/i,
  card_expiry: /expir|\bexp\b|exp[\s\-_]?(?:date|month|year|mm|yy)|cc[\s\-_]?exp|valid[\s\-_]?thru/i,
  ssn: /ssn|social.*security/i,

  // Commercial & E-commerce
  discount: /discount[\s\-_]?code/i,
  promo: /promo(tional)?[\s\-_]?code/i,
  coupon: /coupon[\s\-_]?code/i,
  voucher: /voucher[\s\-_]?code/i,

  // Developer & API
  api_key: /api[\s\-_]?(key|secret)/i,
  auth_state: /(?:oauth|auth)[\s\-_]?state/i,
  access_token: /access[\s\-_]?token/i,
  refresh_token: /refresh[\s\-_]?token/i,

  // Token management (developer dashboards)
  token_name: /token[\s\-_]?name/i,
  token_label: /token[\s\-_]?label/i,
  token_description: /token[\s\-_]?(description|desc)/i,
  personal_token: /personal[\s\-_]?(access[\s\-_]?)?token/i,

  // Referral & Social
  referral: /referral[\s\-_]?(code|link)/i,
  affiliate: /affiliate[\s\-_]?(code|link)/i,
  invite: /invit(e|ation)[\s\-_]?code/i,
  gift: /gift[\s\-_]?(?:card|code|cert|voucher)/i,

  // Codes that are not one-time codes
  // "phone_code" is deliberately absent: sites use it for the SMS
  // verification code itself, and a dialling prefix is usually a select.
  dial_code: /(?:country|dial(?:ing)?|calling|area)[\s\-_]?code/i,
  tracking: /tracking[\s\-_]?(?:code|number|num|no|id)/i,
  recovery: /(?:recovery|backup)[\s\-_]?(?:code|key|phrase)/i,
} as const

/**
 * Technical CAPTCHA provider/name marker. Checked against the candidate
 * field's own attributes, not the whole page, so a separate hidden
 * reCAPTCHA token elsewhere in a form does not suppress a real OTP field.
 */
export const CAPTCHA_ATTRIBUTE_PATTERN = EXCLUSION_PATTERNS.captcha

/**
 * One-time-password wording that contains the word "password" without
 * naming a password field: `oneTimePassword`, `one_time_password`,
 * `one-time-passcode`, `otp_password`, `passwordless-code`.
 */
const OTP_PASSWORD_PHRASES =
  /one[\s\-_]?time[\s\-_]?pass(?:word|code)?|ot[pc][\s\-_]?password|passwordless/gi

/**
 * Remove one-time-password wording so that a password keyword check
 * only sees what is left (`one_time_password_new_password` still
 * contains a real password keyword afterwards).
 */
export function stripOtpPasswordPhrases(text: string): string {
  return text.replace(OTP_PASSWORD_PHRASES, ' ')
}

/**
 * Check if a string matches any exclusion pattern
 */
export function isExcluded(text: string): boolean {
  const withoutOtpPhrases = stripOtpPasswordPhrases(text)
  return Object.entries(EXCLUSION_PATTERNS).some(([key, pattern]) =>
    pattern.test(key === 'password' ? withoutOtpPhrases : text)
  )
}

/**
 * Get the strength of a label match (for scoring)
 */
export function getLabelMatchStrength(text: string): number {
  if (LABEL_PATTERNS.verification.test(text)) return 35
  if (LABEL_PATTERNS.oneTimeCode.test(text)) return 35
  if (LABEL_PATTERNS.enterCode.test(text)) return 30
  if (LABEL_PATTERNS.digitCode.test(text)) return 30
  if (LABEL_PATTERNS.loginCode.test(text)) return 30
  if (LABEL_PATTERNS.smsCode.test(text)) return 28
  if (LABEL_PATTERNS.textCode.test(text)) return 28
  if (LABEL_PATTERNS.securityCode.test(text)) return 25
  if (LABEL_PATTERNS.authCode.test(text)) return 25
  if (LABEL_PATTERNS.confirmationCode.test(text)) return 25
  if (LABEL_PATTERNS.passcode.test(text)) return 25
  if (LABEL_PATTERNS.otp.test(text)) return 20
  if (LABEL_PATTERNS.twoFactor.test(text)) return 20
  if (LABEL_PATTERNS.verify.test(text)) return 15
  if (LABEL_PATTERNS.code.test(text)) return 10
  return 0
}

/**
 * Get the strength of a placeholder match
 */
export function getPlaceholderMatchStrength(placeholder: string): number {
  if (PLACEHOLDER_PATTERNS.codeFormat.test(placeholder)) return 25
  if (PLACEHOLDER_PATTERNS.codeWords.test(placeholder)) return 20
  if (PLACEHOLDER_PATTERNS.examples.test(placeholder)) return 15
  return 0
}
