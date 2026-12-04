/**
 * Identifier matching and attribute-level rejection.
 *
 * Covers both failure directions of the name/id heuristics:
 * - false positives: everyday fields whose name merely contains a short
 *   keyword as a substring (author, shipping_city, pincode, barcode)
 * - false negatives: one-time-password style identifiers that used to be
 *   rejected as password fields
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { detectTier1 } from '../tier1-fast'
import { createCooldownRegistry } from '../cooldown-registry'
import { detectVerificationField, resetCooldownRegistry } from '../field-detector'
import { _resetSmsCacheForTest } from '../sms-feature-cache'
import { isExcluded, matchesCodeIdentifier, tokenizeIdentifier } from '../patterns'

function createInput(attrs: Record<string, string> = {}): HTMLInputElement {
  const input = document.createElement('input')
  input.type = attrs.type || 'text'
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'type') continue
    input.setAttribute(key, value)
  }
  document.body.appendChild(input)
  return input
}

function tier1(attrs: Record<string, string>) {
  return detectTier1(createInput(attrs), createCooldownRegistry())
}

/** Runs the full Tier 1 -> Tier 2 pipeline over the given markup. */
function detectIn(html: string) {
  document.body.innerHTML = html
  resetCooldownRegistry()
  return detectVerificationField({ strictVisibility: false })
}

describe('identifier matching', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    _resetSmsCacheForTest()
  })

  describe('tokenizeIdentifier', () => {
    it('splits on separators and camelCase boundaries', () => {
      expect(tokenizeIdentifier('verificationCode')).toEqual(['verification', 'code'])
      expect(tokenizeIdentifier('otp_code')).toEqual(['otp', 'code'])
      expect(tokenizeIdentifier('sms-code')).toEqual(['sms', 'code'])
      expect(tokenizeIdentifier('OTPCode')).toEqual(['otp', 'code'])
      expect(tokenizeIdentifier('user[otp]')).toEqual(['user', 'otp'])
      expect(tokenizeIdentifier('2faCode')).toEqual(['2fa', 'code'])
    })
  })

  describe('matchesCodeIdentifier', () => {
    it.each([
      'verificationCode',
      'authCode',
      'otp_code',
      'sms-code',
      'mfaToken',
      'OTPCode',
      'otp1',
      'code_1',
      'seccode',
      'authcode',
      'otpcode',
      'passcode',
      'auth-mfa-otpcode',
      'email_code',
      'twofa_code',
      '2fa_code',
      'oneTimePassword',
      'one_time_password',
      'one-time-password',
      'passwordless-code',
      'hpOtpInputIdtjqfum4c5',
      'emailVerification',
    ])('matches %s', (identifier) => {
      expect(matchesCodeIdentifier(identifier)).toBe(true)
    })

    it.each([
      'author',
      'shipping_city',
      'shopping_qty',
      'pincode',
      'pin_code',
      'pinCode',
      'oauth_state',
      'barcode',
      'authority',
      'smsmarketing',
      'spinner',
      'decode',
      'encoder',
      'hotprice',
      'tracking_number',
      'comment',
      'field3',
    ])('does not match %s', (identifier) => {
      expect(matchesCodeIdentifier(identifier)).toBe(false)
    })
  })

  describe('Tier 1 name/id detection', () => {
    it.each(['verificationCode', 'authCode', 'otp_code', 'sms-code', 'mfaToken'])(
      'still detects name="%s"',
      (name) => {
        const result = tier1({ name })
        expect(result.detected).toBe(true)
        expect(result.confidence).toBe(0.9)
        expect(result.reason).toContain('contains match')
      }
    )

    it('keeps the legacy name="seccode" Tier 1 match', () => {
      const result = tier1({ name: 'seccode', maxlength: '8' })
      expect(result.detected).toBe(true)
      expect(result.confidence).toBe(0.9)
    })

    it('still detects autocomplete="one-time-code" with name="passcode"', () => {
      const result = tier1({
        type: 'tel',
        name: 'passcode',
        id: 'passcode',
        autocomplete: 'one-time-code',
        inputmode: 'numeric',
        maxlength: '6',
      })
      expect(result.detected).toBe(true)
      expect(result.confidence).toBe(1.0)
    })

    it.each(['author', 'shipping_city', 'shopping_qty', 'pincode', 'barcode', 'tracking_number'])(
      'does not match name="%s"',
      (name) => {
        const result = tier1({ name })
        expect(result.detected).toBe(false)
      }
    )

    it('uses the id when the name is generic', () => {
      const result = tier1({ name: 'field3', id: 'verification-code' })
      expect(result.detected).toBe(true)
      expect(result.confidence).toBe(0.9)
      expect(result.metadata?.matchedAttribute).toBe('id')
    })

    it('uses an exact id match when the name is generic', () => {
      const result = tier1({ name: 'input_1', id: 'otp' })
      expect(result.detected).toBe(true)
      expect(result.confidence).toBe(0.95)
      expect(result.metadata?.matchedAttribute).toBe('id')
    })

    it('does not fall back to the id when the name is specific', () => {
      const result = tier1({ name: 'comment', id: 'comment-code' })
      expect(result.detected).toBe(false)
    })

    it('rejects an excluded id when the name is generic', () => {
      const result = tier1({ name: 'field7', id: 'coupon_code' })
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('attribute')
    })
  })

  describe('exclusions', () => {
    it.each([
      'country_code',
      'countryCode',
      'dial_code',
      'dialing-code',
      'area_code',
      'zip_code',
      'postal_code',
      'promo_code',
      'coupon_code',
      'discount_code',
      'voucher_code',
      'gift_code',
      'giftCardCode',
      'referral_code',
      'invite_code',
      'tracking_code',
      'recovery_code',
      'backup_code',
      'cvc',
      'card_cvc',
      'cvv',
      'captcha_code',
      'expiry',
      'cardExpiry',
      'exp_date',
    ])('excludes name="%s"', (name) => {
      expect(isExcluded(name.toLowerCase())).toBe(true)
      const result = tier1({ name, inputmode: 'numeric', maxlength: '6' })
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('attribute')
    })

    it.each([
      'cc-number',
      'cc-csc',
      'cc-exp',
      'cc-exp-month',
      'postal-code',
      'bday',
      'bday-year',
      'new-password',
      'current-password',
      'tel',
      'tel-national',
      'street-address',
      'shipping postal-code',
    ])('rejects autocomplete="%s" before shape matching', (autocomplete) => {
      const result = tier1({ autocomplete, inputmode: 'numeric', maxlength: '6' })
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('attribute')
      expect(result.reason).toContain('autocomplete')
    })

    it('keeps an explicit code identifier when a password autocomplete token only disables autofill', () => {
      const result = tier1({ name: 'otp', autocomplete: 'new-password' })
      expect(result.detected).toBe(true)
    })

    it('rejects a date-mask placeholder on a numeric short field', () => {
      const result = tier1({ name: 'field1', inputmode: 'numeric', maxlength: '5', placeholder: 'MM/YY' })
      expect(result.detected).toBe(false)
    })
  })

  describe('one-time-password identifiers are not password fields', () => {
    it.each(['oneTimePassword', 'one_time_password', 'one-time-password', 'passwordless-code'])(
      'detects name="%s"',
      (name) => {
        const result = tier1({ name })
        expect(result.detected).toBe(true)
        expect(result.reason).not.toContain('Password')
      }
    )

    it.each(['oneTimePassword', 'one_time_password', 'one-time-password', 'passwordless-code'])(
      'does not treat data-field="%s" as a password attribute',
      (value) => {
        const result = tier1({ autocomplete: 'one-time-code', 'data-field': value })
        expect(result.detected).toBe(true)
      }
    )

    it('does not exclude one-time-password identifiers', () => {
      expect(isExcluded('onetimepassword')).toBe(false)
      expect(isExcluded('one_time_password')).toBe(false)
      expect(isExcluded('one-time-password')).toBe(false)
      expect(isExcluded('passwordless-code')).toBe(false)
    })

    it.each([
      'password',
      'new_password',
      'passwd',
      'pwd',
      'password-reset',
      'confirmPassword',
      'contraseña',
      'passwort',
      'şifre',
      'parola',
      'senha',
      'пароль',
      'パスワード',
      '密码',
    ])('still rejects name="%s" as a password field', (name) => {
      const result = tier1({ name, autocomplete: 'one-time-code' })
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('attribute')
    })

    it('still excludes real password identifiers', () => {
      expect(isExcluded('password')).toBe(true)
      expect(isExcluded('new_password')).toBe(true)
      expect(isExcluded('one_time_password_new_password')).toBe(true)
    })
  })

  describe('pipeline: fields that must not be detected', () => {
    it('WordPress comment form', () => {
      const result = detectIn(`
        <form id="commentform" class="comment-form">
          <p><label for="comment">Comment</label><textarea id="comment" name="comment"></textarea></p>
          <p><label for="author">Name</label><input id="author" name="author" type="text" maxlength="245"></p>
          <p><label for="email">Email</label><input id="email" name="email" type="text" maxlength="100"></p>
          <p><label for="url">Website</label><input id="url" name="url" type="text" maxlength="200"></p>
          <p><input name="submit" type="submit" value="Post Comment"></p>
        </form>
      `)
      expect(result).toBeNull()
    })

    it('shipping city and country code', () => {
      const result = detectIn(`
        <form>
          <label for="shipping_city">City</label>
          <input type="text" id="shipping_city" name="shipping_city">
          <label for="country_code">Country code</label>
          <input type="text" id="country_code" name="country_code" maxlength="4">
        </form>
      `)
      expect(result).toBeNull()
    })

    it('pincode', () => {
      const result = detectIn(`
        <form>
          <label for="pincode">Pincode</label>
          <input type="text" id="pincode" name="pincode" maxlength="6">
        </form>
      `)
      expect(result).toBeNull()
    })

    it('card expiry', () => {
      const result = detectIn(`
        <form>
          <label for="expiry">Expiry date</label>
          <input type="text" id="expiry" name="expiry" inputmode="numeric" maxlength="5" placeholder="MM/YY">
        </form>
      `)
      expect(result).toBeNull()
    })

    it('card security code with autocomplete="cc-csc"', () => {
      const result = detectIn(`
        <form>
          <label for="security">Security code</label>
          <input type="text" id="security" autocomplete="cc-csc" inputmode="numeric" maxlength="4">
        </form>
      `)
      expect(result).toBeNull()
    })

    it.each([
      ['coupon_code', 'Coupon code'],
      ['recovery_code', 'Recovery code'],
      ['tracking_number', 'Tracking number'],
    ])('name="%s"', (name, label) => {
      const result = detectIn(`
        <form>
          <label for="${name}">${label}</label>
          <input type="text" id="${name}" name="${name}" maxlength="8">
        </form>
      `)
      expect(result).toBeNull()
    })
  })

  describe('pipeline: fields that must still be detected', () => {
    it('label "Verification code" next to an input with a framework-generated id', () => {
      const result = detectIn(
        `<label>Verification code</label><input id=":r1:" type="text" maxlength="6">`
      )
      expect(result).not.toBeNull()
      expect(result!.field.id).toBe(':r1:')
    })

    it.each(['verificationCode', 'authCode'])('name="%s"', (name) => {
      const result = detectIn(`<input type="text" name="${name}">`)
      expect(result).not.toBeNull()
      expect(result!.tier).toBe(1)
    })

    it('id="verification-code" with name="field3"', () => {
      const result = detectIn(`<input type="text" id="verification-code" name="field3">`)
      expect(result).not.toBeNull()
      expect(result!.tier).toBe(1)
    })

    it('autocomplete="one-time-code"', () => {
      const result = detectIn(`<input type="text" autocomplete="one-time-code">`)
      expect(result).not.toBeNull()
      expect(result!.confidence).toBe(100)
    })
  })
})
