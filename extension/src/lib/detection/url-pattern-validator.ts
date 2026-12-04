/**
 * URL Pattern Validator
 *
 * Rejects authentication setup/configuration pages based on URL patterns.
 * Runs as Layer 3 in Tier 1 (after cooldown, password rejection, before attribute matching).
 *
 * Performance: ~0.01ms (single regex test per field detection)
 */

// Setup/configuration URL patterns.
//
// Bare `/enable`, `/add`, `/register` were removed because they match
// a huge swath of legitimate pages (e.g. `/user/add-payee`,
// `/account/register`, `/settings/enable-notifications`) and the body-
// level SETUP_PAGE_PATTERNS (which co-require an authenticator/MFA
// keyword) is the more reliable defense against real 2FA-setup flows.
export const SETUP_URL_PATTERNS = [
  /\/setup(?:\/|$)/i,
  /\/configure(?:\/|$)/i,
  /\/enroll(?:\/|$)/i,
  /\/2fa\/setup/i,
  /\/two.factor.*setup/i,
  /\/mfa\/setup/i,
  /\/authenticator\/setup/i,
  /\/security\/setup/i,
  /\/settings.*2fa.*setup/i,
  /\/settings.*authenticator/i,
]

// Allowlist: URLs that contain "setup" but are actually login pages
export const SETUP_URL_ALLOWLIST = [
  /\/login/i,
  /\/signin/i,
  /\/auth\/verify/i,
  /\/verify/i,
  /\/2fa\/verify/i,
  /\/checkpoint/i,
]

export interface URLValidationResult {
  isSetupPage: boolean
  matchedPattern?: RegExp
  url: string
}

/**
 * Route paths of a URL: the pathname, plus the hash when it is used as
 * a client-side route ("#/mfa/setup"). The query string is left out, so
 * "?next=/setup" on a sign-in page is not read as a setup route and
 * "/enroll?step=2" still ends at "/enroll". A value that does not parse
 * as a URL is returned unchanged.
 */
function getRoutePaths(url: string): string[] {
  try {
    const parsed = new URL(url)
    const paths = [parsed.pathname]
    const hashRoute = parsed.hash.match(/^#!?(\/[^?]*)/)
    if (hashRoute) paths.push(hashRoute[1])
    return paths
  } catch {
    return [url]
  }
}

/**
 * Check if current URL indicates a setup/configuration page
 */
export function isSetupPage(
  url: string = window.location.href
): URLValidationResult {
  // Check allowlist first (higher priority)
  if (SETUP_URL_ALLOWLIST.some((pattern) => pattern.test(url))) {
    return { isSetupPage: false, url }
  }

  // Check setup patterns against the route path only
  const paths = getRoutePaths(url)
  const matchedPattern = SETUP_URL_PATTERNS.find((pattern) =>
    paths.some((path) => pattern.test(path))
  )

  return {
    isSetupPage: !!matchedPattern,
    matchedPattern,
    url,
  }
}

/**
 * Validate that current page is NOT a setup page
 */
export function validateURL(): boolean {
  const result = isSetupPage()
  return !result.isSetupPage // true if NOT a setup page
}
