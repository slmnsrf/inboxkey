/**
 * OTP extraction regressions fixed in extractor version 6.
 *
 * Each block pins one rule: inputs that must now yield a code, and
 * look-alike inputs that must stay rejected.
 */
import { describe, it, expect } from 'vitest'
import { extractOTPs, type OTPExtractOptions } from '../extraction/otp-extractor.js'

const NL = String.fromCharCode(10)

const codes = (text: string, opts: OTPExtractOptions = {}): string[] =>
  extractOTPs(text, opts).map(c => c.code)

describe('letter-only tokens', () => {
  it('are not admitted by an alphanumeric charset expectation alone', () => {
    const text = 'Your verification code is ABCDEF'
    expect(codes(text, { expectedCharset: 'alnum' })).toEqual([])
    expect(codes(text, { expectedShape: { charset: 'alnum' } })).toEqual([])
  })

  describe('with an alphanumeric field of known length', () => {
    const six: OTPExtractOptions = { expectedShape: { len: 6, charset: 'alnum' } }

    it('accepts a capitalised token stated right after the keyword', () => {
      expect(codes('Your verification code is RJKWMW', six)).toEqual(['RJKWMW'])
      expect(codes('Verification code: RJKWMW', six)).toEqual(['RJKWMW'])
      expect(codes('Your code is RJKWMW', { expectedLength: 6, expectedCharset: 'alnum' })).toEqual(['RJKWMW'])
    })

    it('rejects capitalised prose near a keyword', () => {
      expect(codes('VERIFY YOUR EMAIL. Enter the code we sent you.', six)).toEqual([])
      expect(codes('PLEASE enter the verification code below.', six)).toEqual([])
      expect(codes('Your verification code: please check the app. THANKS', six)).toEqual([])
    })

    it('rejects a token of another length or in lower case', () => {
      expect(codes('Your verification code is RJKWMWX', six)).toEqual([])
      expect(codes('Your verification code is RJKW', six)).toEqual([])
      expect(codes('Your verification code is listed below', six)).toEqual([])
      expect(codes('Your verification code is hidden', six)).toEqual([])
    })

    it('rejects a capitalised word that the sentence reads on from', () => {
      expect(codes('YOUR LOGIN CODE IS LISTED BELOW' + NL + '482913', six)).toEqual(['482913'])
      expect(codes('Your login code is LISTED below: 482913', six)).toEqual(['482913'])
      expect(codes('VERIFICATION CODE: PLEASE DO NOT SHARE THIS WITH ANYONE', six)).toEqual([])
      expect(codes('Verification code: PLEASE do not share it', six)).toEqual([])
    })

    it('rejects a capitalised word that opens a line without stating a code', () => {
      expect(codes('PLEASE enter the verification code below.', six)).toEqual([])
      expect(codes('VERIFY is the button to press after the code.', six)).toEqual([])
      expect(codes('Hello ROBERT, your verification code is 482913', six)).toEqual(['482913'])
      expect(codes('Your GITHUB verification code: 482913', six)).toEqual(['482913'])
    })

    it('prefers the code with digits when both stand in one sentence', () => {
      expect(codes('Security code: PLEASE, enter 482913 to sign in.', six)).toEqual(['482913'])
      expect(
        codes('You selected MOBILE as your OTP delivery method. Enter 482913 to sign in.', six)
      ).toEqual(['482913'])
      // A number in another sentence does not displace a stated letter code.
      expect(codes('YOUR VERIFICATION CODE: RJKWMW' + NL + 'Customer ID: 482913.', six)[0]).toBe('RJKWMW')
      expect(codes('認証コード：RJKWMW' + NL + 'Customer ID: 482913.', six)[0]).toBe('RJKWMW')
    })

    it('rejects a button label under the code', () => {
      expect(codes('Your verification code is 482913' + NL + 'VERIFY', six)).toEqual(['482913'])
      expect(codes('Your verification code: 482913' + NL + NL + 'SUBMIT' + NL + 'CANCEL', six)).toEqual(['482913'])
      expect(codes('Enter the code we sent you.' + NL + 'VERIFY', six)).toEqual([])
    })

    it('accepts the wordings services use to state a letter code', () => {
      const stated = [
        'Ihr Code lautet: RJKWMW',
        'Ihr Bestätigungscode lautet: RJKWMW',
        'Votre code est : RJKWMW',
        'Votre code de vérification est : RJKWMW',
        'Su código de verificación es: RJKWMW',
        'Il tuo codice di verifica è: RJKWMW',
        'Doğrulama kodunuz: RJKWMW',
        'Váš ověřovací kód je: RJKWMW',
        'Vahvistuskoodi on: RJKWMW',
        'Twój kod weryfikacyjny to: RJKWMW',
        'Hasło jednorazowe to: RJKWMW.',
        'Enter this code to sign in: RJKWMW',
        'Your one-time password is RJKWMW.',
        'Use the code RJKWMW to verify your email.',
        'RJKWMW is your Acme verification code',
        'Enter RJKWMW as your verification code.',
        'OTP: RJKWMW',
        'VERIFICATION CODE: RJKWMW',
        'Your verification code is <b>RJKWMW</b>.',
        'Your verification code is RJKWMW, valid for 10 minutes.',
        'Your verification code is "RJKWMW".',
        'Your verification code (RJKWMW) expires in 10 minutes.',
        'Verification code - RJKWMW',
        'RJKWMW' + NL + 'is your verification code',
        'YOUR VERIFICATION CODE: RJKWMW',
        'Your verification code is [RJKWMW].',
        '認証コード：RJKWMW',
      ]
      for (const text of stated) {
        expect(codes(text, six), text).toEqual(['RJKWMW'])
      }
    })

    it('keeps a stated letter code first when other numbers follow it', () => {
      expect(codes('Your verification code is RJKWMW. Customer ID: 482913.', six)[0]).toBe('RJKWMW')
      expect(codes('Your verification code is RJKWMW. ZIP code: 560001.', six)[0]).toBe('RJKWMW')
      expect(
        codes('Your verification code is RJKWMW, valid for 10 minutes. Customer ID: 482913.', six)[0]
      ).toBe('RJKWMW')
      expect(codes('Your verification code is RJKWMW. It expires in 10 minutes.', six)).toEqual(['RJKWMW'])
    })

    it('rejects a capitalised word on a line written entirely in capitals', () => {
      expect(codes('YOUR VERIFICATION CODE IS LISTED.' + NL + 'It is 482913', six)).toEqual(['482913'])
    })

    it('accepts a code standing alone on the line after its keyword', () => {
      expect(codes('Your verification code:' + NL + 'RJKWMW' + NL + 'This code expires in 10 minutes.', six)).toEqual(['RJKWMW'])
      expect(codes('Your verification code is:' + NL + NL + 'RJKWMW', six)).toEqual(['RJKWMW'])
    })

    it('accepts the token at the end of a sentence or line', () => {
      expect(codes('Your verification code is RJKWMW. It expires in 10 minutes.', six)).toEqual(['RJKWMW'])
      expect(codes('Your verification code is RJKWMW' + NL + 'It expires in 10 minutes.', six)).toEqual(['RJKWMW'])
    })

    it('rejects a promotional word even when its sentence states it as a code', () => {
      expect(codes('Your code is SUMMER. Save 20% on your next purchase.', six)).toEqual([])
    })

    it('keeps the numeric code when words surround it', () => {
      expect(codes('PLEASE VERIFY. Your verification code is 482913', six)).toEqual(['482913'])
    })

    it('needs a digits-or-letters field: a numeric field never takes letters', () => {
      expect(codes('Your verification code is RJKWMW', { expectedShape: { len: 6, charset: 'digits' } })).toEqual([])
    })
  })

  it('are admitted only by the explicit allowAlphaOnly option', () => {
    expect(codes('Your verification code is ABCDEF', { allowAlphaOnly: true })).toEqual(['ABCDEF'])
  })
})

describe('commercial context veto', () => {
  const mustExtract: Array<[string, string]> = [
    [
      'Ihr Bestätigungscode lautet 123456. Wenn Sie diese Aktion nicht angefordert haben, können Sie diese E-Mail ignorieren.',
      '123456',
    ],
    ['Tu código de verificación es 482913. Esta oferta de acceso caduca en 10 minutos.', '482913'],
    ['Il tuo codice di verifica è 482913. Buono a sapersi: scade tra 10 minuti.', '482913'],
    ['Use this code to accept the invite: 123456', '123456'],
    ['Here is your verification code: 482913. Deal with it within 10 minutes.', '482913'],
    ['Your one-time code is 482913. For sale inquiries reply to this email.', '482913'],
  ]

  for (const [text, code] of mustExtract) {
    it(`extracts ${code} from: ${text.slice(0, 60)}`, () => {
      expect(codes(text)[0]).toBe(code)
    })
  }

  const mustReject = [
    'Use code 482913 to save 20% at checkout',
    'Ihr Gutscheincode: 482913',
    'Rabattaktion: mit Code 482913 sparen Sie 20%',
    'Your promo code is 482913',
    'Cupón de descuento: 482913',
    'Ihr Code 482913: jetzt 20% sparen',
    'Tu código 482913 te permite ahorrar un 15% hoy',
    'Votre code de réduction : 482913',
    'Your discount code is 482913',
    'Voucher code: 482913',
    'Indirim kodu: 482913',
    'Kupon kodunuz 482913',
  ]

  for (const text of mustReject) {
    it(`rejects: ${text}`, () => {
      expect(codes(text)).toEqual([])
    })
  }
})

describe('commercial wording in a neighbouring sentence', () => {
  it('keeps a code that its own sentence states outright', () => {
    expect(codes('Your verification code is 482913. Save 20% on your next purchase.')).toEqual(['482913'])
    expect(codes('Get 15% off your next order!\nYour login code is 482913')).toEqual(['482913'])
  })

  it('does not keep a bare "your code is" next to an offer', () => {
    expect(codes('Save 20% on your next purchase. Your code is 482913.')).toEqual([])
  })

  it('still drops a code offered in the commercial sentence itself', () => {
    expect(codes('Use code 482913 to save 20% on your next purchase.')).toEqual([])
    expect(codes('Your discount code is 482913. Save 20% today.')).toEqual([])
  })
})

describe('phone number veto', () => {
  it('keeps a code that follows the words "phone number"', () => {
    expect(codes('Use this code to verify your phone number: 123456')).toEqual(['123456'])
  })

  it('keeps a code when the message mentions calling', () => {
    expect(
      codes('Your verification code is 123456. We will never call you to ask for this code.')
    ).toEqual(['123456'])
  })

  // Each message carries a verification keyword close to the number, so
  // the phone veto is the only rule standing between it and extraction.
  const phoneOnly = [
    'Your verification code could not be sent. Call us at 0850 222 3344.',
    'Verification code not received? Tel: +90 555 123 4567',
    'Verification code not received? Phone: 4829 1375',
    'Bestätigungscode nicht erhalten? Tel.: 030 1234567',
    'Your verification code is delayed. Fax 482913 for a manual check.',
    'Verification code issues: reach us on 0212-555-1234 today.',
  ]

  for (const text of phoneOnly) {
    it(`rejects phone digits: ${text}`, () => {
      expect(codes(text)).toEqual([])
    })
  }

  it('still returns the real code when a phone number follows it', () => {
    expect(
      codes('Your verification code is 482913. Questions? Call us at 0850 222 3344.')
    ).toEqual(['482913'])
    expect(codes('Dogrulama kodunuz 482913 0850 222 33 44')).toEqual(['482913'])
  })

  it('keeps a code that is followed by a date and time', () => {
    expect(codes('Dogrulama kodunuz: 482913 05.12.2024 14:30')).toEqual(['482913'])
  })
})

describe('footer penalty', () => {
  it('is skipped when the code sits next to its keyword', () => {
    const result = extractOTPs(
      'Your verification code for Acme is: 12345\n\nIf you need help, contact support.'
    )
    expect(result.map(c => c.code)).toEqual(['12345'])
    expect(result[0].context?.footerPenalty).toBe(false)
  })

  it('still applies when the code is far from any keyword', () => {
    const text =
      'The verification code you asked for is on its way and it should arrive in a separate ' +
      'message soon. 4829 Unsubscribe from these emails'
    const result = extractOTPs(text, { threshold: 0 })
    const candidate = result.find(c => c.code === '4829')
    expect(candidate?.context?.footerPenalty).toBe(true)
    expect(codes(text)).toEqual([])
  })
})

describe('one digit per cell', () => {
  it('joins single digits separated by single spaces', () => {
    expect(codes('Your verification code is 1 2 3 4 5 6')).toEqual(['123456'])
    expect(codes('Verification code: 4 8 2 9')).toEqual(['4829'])
    expect(codes('Verification code: 1 2 3 4 5 6 7 8')).toEqual(['12345678'])
  })

  it('does not join digits on different lines', () => {
    expect(codes('Your verification code is 1 2 3\n4 5 6')).toEqual([])
  })

  it('does not join digits that belong to longer numbers', () => {
    expect(codes('Your verification code is 1 2 3 4 5 6 7 8 9')).toEqual([])
    expect(codes('Your verification code is 12 3 4 5 6')).toEqual([])
    expect(codes('Your verification code is 1 2 3 4 56')).toEqual([])
    expect(codes('Your verification code is 1 2 3 4 5 6A')).toEqual([])
  })

  it('joins table cells of one row in HTML input', () => {
    const html =
      '<p>Your verification code is</p><table><tr><td>4</td><td>8</td><td>2</td>' +
      '<td>9</td><td>1</td><td>3</td></tr></table>'
    expect(codes(html)).toEqual(['482913'])
  })

  it('does not join table cells of different rows in HTML input', () => {
    const html =
      '<p>Your verification code is</p><table><tr><td>4</td><td>8</td><td>2</td></tr>' +
      '<tr><td>9</td><td>1</td><td>3</td></tr></table>'
    expect(codes(html)).toEqual([])
  })
})

describe('dash-grouped alphanumeric codes', () => {
  it('joins a 3-3 group', () => {
    expect(codes('Your confirmation code is K7P-2MX. It expires in 10 minutes.')).toEqual(['K7P2MX'])
  })

  it('ranks a joined 4-4 group first', () => {
    expect(codes('Your login code is AB12-CD34')[0]).toBe('AB12CD34')
  })

  it('does not fire on COVID-19', () => {
    expect(codes('Your verification code keeps you safe. COVID-19 rules apply on site.')).toEqual([])
  })

  it('does not fire on ISO dates', () => {
    const result = extractOTPs('Your security code settings changed on 2024-05-12.', { threshold: 0 })
    expect(result.some(c => (c.raw ?? '').includes('-'))).toBe(false)
  })

  it('does not fire on order references', () => {
    const text = 'Your verification code was requested. Order #AB12-3456 has shipped.'
    expect(codes(text, { threshold: 0 })).not.toContain('AB123456')
    expect(codes('Verification code pending. Ref: TXN20260505-1234')).toEqual([])
  })

  it('does not fire on lowercase or letters-then-digits tokens', () => {
    expect(codes('Your confirmation code is k7p-2mx.')).toEqual([])
    for (const token of ['AES-256', 'SHA-256', 'RSA-2048', 'ISO-8859', 'UTC-0500']) {
      const result = codes(`Your security code is protected. ${token} applies.`, { threshold: 0 })
      expect(result).not.toContain(token.replace('-', ''))
    }
  })
})

describe('subject boost', () => {
  // The keyword is far enough from the code that confidence is not clamped.
  const body =
    'Bitte verwenden Sie den Code, den wir Ihnen für die Anmeldung in Ihrem Konto gesendet haben: 48291'
  const confidence = (subject?: string): number =>
    extractOTPs(body, { subject, threshold: 0 }).find(c => c.code === '48291')!.confidence

  it('applies for keywords in any supported language', () => {
    const base = confidence()
    expect(confidence('Ihr Bestätigungscode')).toBeCloseTo(base + 0.08, 5)
    expect(confidence('Doğrulama kodu')).toBeCloseTo(base + 0.08, 5)
    expect(confidence('Your verification code')).toBeCloseTo(base + 0.08, 5)
  })

  it('does not apply for substrings of unrelated words', () => {
    const base = confidence()
    expect(confidence('Decoded: your weekly hotpot digest')).toBeCloseTo(base, 5)
    expect(confidence('Your promo code inside')).toBeCloseTo(base, 5)
  })
})
