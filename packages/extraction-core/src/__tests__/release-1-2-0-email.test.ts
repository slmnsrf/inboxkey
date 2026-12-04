/**
 * Whole-email extraction regressions fixed in extractor version 6:
 * charset expectations, body fallback order, anchor harvesting and
 * link-to-page proximity.
 */
import { describe, it, expect } from 'vitest'
import { extractFromEmail, extractMagicLinks } from '../extraction/extractor.js'
import { EXTRACTOR_VERSION } from '../extraction/extraction-types.js'

const otpCodes = (...args: Parameters<typeof extractFromEmail>): string[] =>
  extractFromEmail(...args).otps.map(c => c.code)

describe('extractor version', () => {
  it('is bumped so cached misses from older versions are retried', () => {
    expect(EXTRACTOR_VERSION).toBe('6')
  })
})

describe('alphanumeric charset expectation', () => {
  const expected = { length: 6, charset: 'alnum' as const }
  const bodies = [
    'Please enter this verification code: 482913',
    'Verify your device. Your verification code is 482913. Thanks for using Acme.',
    'Hallo, bitte geben Sie diesen Bestätigungscode ein: 482913.',
    'Merhaba, doğrulama kodunuz: 482913.',
  ]

  for (const text of bodies) {
    it(`returns the numeric code first and no words: ${text.slice(0, 40)}`, () => {
      const { otps } = extractFromEmail({ subject: 'Your verification code', text }, { expected })
      expect(otps[0]?.code).toBe('482913')
      expect(otps.every(c => /\d/.test(c.code))).toBe(true)
    })
  }
})

describe('keyword-free brand prefix body', () => {
  const email = { subject: '', text: 'Amazon: 123456' }

  it('extracts when an expected length is known', () => {
    expect(otpCodes(email, { expected: { length: 6 } })).toEqual(['123456'])
  })

  it('returns nothing with a charset-only expectation or no expectation', () => {
    expect(otpCodes(email, { expected: { charset: 'digits' } })).toEqual([])
    expect(otpCodes(email, { expected: { charset: 'alnum' } })).toEqual([])
    expect(otpCodes(email, {})).toEqual([])
  })
})

describe('Battlestate Games confirmation email', () => {
  const email = {
    subject: 'Battlestate Games: E-mail verification',
    text:
      'Your confirmation code\n\nConfirmation code:\nCLDQE9J9\n\n' +
      'If you have not performed this action, please change your password.',
  }

  it('extracts the code without an expectation', () => {
    expect(otpCodes(email)).toEqual(['CLDQE9J9'])
  })

  it('extracts the code with a length and charset expectation', () => {
    expect(otpCodes(email, { expected: { length: 8, charset: 'alnum' } })).toEqual(['CLDQE9J9'])
  })

  it('extracts the code with a charset-only expectation', () => {
    expect(otpCodes(email, { expected: { charset: 'alnum' } })).toEqual(['CLDQE9J9'])
  })
})

describe('body fallback order', () => {
  it('falls back to the HTML part when the text part has no code', () => {
    expect(
      otpCodes({
        subject: 'Your sign-in code',
        text: 'This email requires an HTML-capable mail client.',
        html: '<p>Your verification code is <b>482913</b></p>',
      })
    ).toEqual(['482913'])
  })

  it('falls back to the subject when no body part has a code', () => {
    expect(
      otpCodes({
        subject: '482913 is your Acme verification code',
        text: 'Hi, use the code above to finish signing in. Thanks, Acme',
      })
    ).toEqual(['482913'])
  })

  it('prefers the text part when it has a code', () => {
    expect(
      otpCodes({
        subject: '333333 is your verification code',
        text: 'Your verification code is 111111',
        html: '<p>Your verification code is 222222</p>',
      })
    ).toEqual(['111111'])
  })

  it('does not treat a promotional subject as a code', () => {
    expect(
      otpCodes({ subject: 'Use promo code 482913 today', text: 'Our spring collection is here.' })
    ).toEqual([])
  })
})

describe('one digit per cell in HTML emails', () => {
  const cells = (digits: string) => digits.split('').map(d => `<td>${d}</td>`).join('')

  it('joins the cells of one table row', () => {
    const html = `<p>Your verification code is</p><table><tr>${cells('482913')}</tr></table>`
    expect(otpCodes({ subject: 'Sign in', html })).toEqual(['482913'])
    expect(otpCodes({ subject: 'Sign in', text: 'See the HTML version.', html })).toEqual(['482913'])
  })

  it('never joins cells of different rows or block elements', () => {
    const rows =
      `<p>Your verification code is</p><table><tr>${cells('482')}</tr><tr>${cells('913')}</tr></table>`
    expect(otpCodes({ subject: 'Sign in', html: rows })).toEqual([])

    const blocks = '<p>Your verification code is</p><div>4</div><div>8</div><div>2</div><div>9</div>'
    expect(otpCodes({ subject: 'Sign in', html: blocks })).toEqual([])
  })
})

describe('anchor harvesting', () => {
  const hrefs = (html: string): string[] =>
    extractMagicLinks({ subject: 'Sign in to Acme', html }).map(l => l.href)

  it('decodes HTML entities in href values', () => {
    const html =
      '<a href="https://app.acme.com/auth/v1/verify?token=abc123&amp;type=magiclink&amp;' +
      'redirect_to=https://app.acme.com/home">Sign in</a>'
    expect(hrefs(html)).toEqual([
      'https://app.acme.com/auth/v1/verify?token=abc123&type=magiclink&redirect_to=https://app.acme.com/home',
    ])
  })

  it('decodes numeric and quote entities', () => {
    const html =
      '<a href="https://app.acme.com/login?token=abc123&#38;a=1&#x26;b=2&quot;&#39;&lt;&gt;">Sign in</a>'
    expect(hrefs(html)).toEqual(['https://app.acme.com/login?token=abc123&a=1&b=2"\'<>'])
  })

  it('accepts unquoted href values', () => {
    const html = '<a class=btn href=https://app.acme.com/login?token=abc123&amp;v=2>Sign in</a>'
    expect(hrefs(html)).toEqual(['https://app.acme.com/login?token=abc123&v=2'])
  })

  it('still accepts single-quoted href values', () => {
    const html = "<a href='https://app.acme.com/login?token=abc123'>Sign in</a>"
    expect(hrefs(html)).toEqual(['https://app.acme.com/login?token=abc123'])
  })
})

describe('link-to-page proximity', () => {
  const reasons = (linkHost: string, pageDomain: string): string[] => {
    const html = `<a href="https://${linkHost}/login?token=abc123">Sign in</a>`
    const [link] = extractMagicLinks({ subject: 'Sign in', html }, { pageDomain })
    return link?.reasons ?? []
  }

  it('treats sibling subdomains of one registrable domain as the same site', () => {
    expect(reasons('www.acme.so', 'app.acme.so')).toContain('domain≈page')
    expect(reasons('login.acme.co.uk', 'shop.acme.co.uk')).toContain('domain≈page')
  })

  it('keeps the existing exact and parent-domain matches', () => {
    expect(reasons('acme.so', 'acme.so')).toContain('domain≈page')
    expect(reasons('auth.acme.so', 'acme.so')).toContain('domain≈page')
  })

  it('does not match unrelated domains or tenants of a shared host', () => {
    expect(reasons('acme.so', 'other.so')).not.toContain('domain≈page')
    expect(reasons('acme.co.uk', 'other.co.uk')).not.toContain('domain≈page')
    expect(reasons('mallory.github.io', 'alice.github.io')).not.toContain('domain≈page')
  })
})

describe('subject fallback gate', () => {
  it('ignores a number next to a bare "code" word in an everyday subject', () => {
    const cases = [
      '(PROJ-4829) Fix code formatting',
      'Re: [acme/app] Fix code style (#4821)',
      'Refactor code paths 20260 times faster',
    ]
    for (const subject of cases) {
      const r = extractFromEmail({ subject, text: 'See the linked change for details.' }, {})
      expect(r.otps, subject).toEqual([])
    }
  })

  it('accepts a subject that states the value right after the keyword', () => {
    for (const subject of ['Your Acme code: 482913', 'Your Acme code is 482913', 'Acme code - 482913']) {
      const r = extractFromEmail({ subject, text: '' }, {})
      expect(r.otps[0]?.code, subject).toBe('482913')
    }
  })

  it('accepts a subject that opens with the code', () => {
    const r = extractFromEmail(
      { subject: '482913 is your Acme code', text: 'Thanks for signing in.' },
      {}
    )
    expect(r.otps[0]?.code).toBe('482913')
  })

  it('accepts a subject with a specific verification keyword', () => {
    const r = extractFromEmail(
      { subject: 'Your Acme verification code: 482913', text: 'Thanks for signing in.' },
      {}
    )
    expect(r.otps[0]?.code).toBe('482913')
  })
})
