/**
 * Tier 2 reachability: labelled code fields without Tier 1 attributes.
 *
 * A field with a clear label ("Verification code") but no telling name,
 * autocomplete or inputmode used to top out at 55 points. The shape
 * bonuses below lift it over the threshold; the negative tests pin the
 * look-alike fields that must stay under it.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { analyzeFormContext, detectTier2 } from '../tier2-deep'
import { createCooldownRegistry } from '../cooldown-registry'
import { detectVerificationField, resetCooldownRegistry } from '../field-detector'
import { getLabelMatchStrength } from '../patterns'
import { _resetSmsCacheForTest } from '../sms-feature-cache'

function tier2(html: string, selector = '#f') {
  document.body.innerHTML = html
  const input = document.querySelector<HTMLInputElement>(selector)!
  return detectTier2(input, createCooldownRegistry())
}

function detectIn(html: string) {
  document.body.innerHTML = html
  resetCooldownRegistry()
  return detectVerificationField({ strictVisibility: false })
}

const SIX_CELLS = Array.from({ length: 6 }, () => '<input type="text" maxlength="1">').join('')

describe('Tier 2 reachability', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    _resetSmsCacheForTest()
  })

  describe('field shape bonuses', () => {
    it('adds 15 points for a maxlength of 4 to 8', () => {
      const result = tier2(`
        <div><label for="f">Verification code</label><input type="text" id="f" maxlength="6"></div>
      `)
      // label 35 + nearby 20 + maxlength 15
      expect(result.score).toBe(70)
      expect(result.detected).toBe(true)
      expect(result.reason).toContain('maxlength:15')
    })

    it.each(['3', '9', '20'])('adds nothing for maxlength %s', (maxlength) => {
      const result = tier2(`
        <div><label for="f">Verification code</label><input type="text" id="f" maxlength="${maxlength}"></div>
      `)
      expect(result.score).toBe(55)
      expect(result.detected).toBe(false)
    })

    it.each([
      ['type="tel"', ''],
      ['type="number"', ''],
      ['type="text"', 'inputmode="decimal"'],
    ])('adds 10 points for a numeric field (%s %s)', (type, extra) => {
      const result = tier2(`
        <div><label for="f">Enter code</label><input ${type} ${extra} id="f"></div>
      `)
      // label 30 + nearby 20 + numeric 10
      expect(result.score).toBe(60)
      expect(result.reason).toContain('numeric:10')
      expect(result.detected).toBe(false)
    })

    it('combines both bonuses', () => {
      const result = tier2(`
        <div><label for="f">Enter code</label><input type="tel" id="f" maxlength="6"></div>
      `)
      expect(result.score).toBe(75)
      expect(result.detected).toBe(true)
    })

    it('treats an unassociated label directly before the field as its label', () => {
      const result = tier2(`<label>Verification code</label><input id="f" type="text" maxlength="6">`)
      expect(result.score).toBe(70)
      expect(result.detected).toBe(true)
      expect(result.metadata?.labelMatch).toContain('Verification code')
    })

    it('does not borrow a label that wraps another control', () => {
      const result = tier2(`
        <div><label>Verification code <input type="text" id="other"></label><input id="f" type="text" maxlength="6"></div>
      `)
      expect(result.metadata?.labelMatch).toBeUndefined()
      expect(result.detected).toBe(false)
    })
  })

  describe('label patterns', () => {
    it.each([
      ['One-time code', 35],
      ['Enter your one time code', 35],
      ['Login code', 30],
      ['Log-in code', 30],
      ['Sign-in code', 30],
      ['Sign in code', 30],
      ['Security code', 25],
      ['Confirmation code', 25],
      ['Passcode', 25],
    ])('scores "%s" at %i', (label, strength) => {
      expect(getLabelMatchStrength(label)).toBe(strength)
    })

    it('detects a "One-time code" field with a code-length maxlength', () => {
      const result = tier2(`
        <div><label for="f">One-time code</label><input type="text" id="f" maxlength="6"></div>
      `)
      expect(result.detected).toBe(true)
    })

    it('detects a numeric "Sign-in code" field', () => {
      const result = tier2(`
        <div><label for="f">Sign-in code</label><input type="tel" id="f" maxlength="8"></div>
      `)
      expect(result.detected).toBe(true)
    })

    it('needs a numeric field for the ambiguous "Confirmation code"', () => {
      const text = tier2(`
        <div><label for="f">Confirmation code</label><input type="text" id="f" maxlength="6"></div>
      `)
      expect(text.score).toBe(60)
      expect(text.detected).toBe(false)

      const numeric = tier2(`
        <div><label for="f">Confirmation code</label><input type="tel" id="f" maxlength="6"></div>
      `)
      expect(numeric.detected).toBe(true)
    })
  })

  describe('nearby text', () => {
    it('does not treat "email address" as a negative signal', () => {
      const result = tier2(`
        <div>
          <p>We sent a code to your email address</p>
          <label for="f">Verification code</label>
          <input type="text" id="f" maxlength="6">
        </div>
      `)
      expect(result.reason).toContain('nearby:20')
      expect(result.detected).toBe(true)
    })

    it('still blocks nearby scoring next to password, username and phone number wording', () => {
      for (const text of ['Enter your password', 'Your username', 'Your phone number']) {
        const result = tier2(`
          <div><p>${text}</p><label for="f">Verification code</label><input type="text" id="f"></div>
        `)
        expect(result.reason).toContain('negative-signal-blocked')
      }
    })

    it('truncates a long instruction paragraph next to the field instead of dropping it', () => {
      const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(5)
      const result = tier2(`
        <div>
          <p>Enter the verification code we sent you to continue. ${filler}</p>
          <input type="text" id="f" placeholder="123456">
        </div>
      `)
      expect(result.reason).toContain('nearby:20')
    })

    it('still drops long text blocks further up the tree', () => {
      const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(5)
      const result = tier2(`
        <div>
          <section>Enter the verification code we sent you to continue. ${filler}</section>
          <div><div><div><div><input type="text" id="f" placeholder="123456"></div></div></div></div>
        </div>
      `)
      expect(result.reason).not.toContain('nearby')
    })
  })

  describe('split-input groups and ambient login wording', () => {
    it('detects a split group under a "Sign in" heading', () => {
      const result = tier2(
        `<div><h2>Sign in</h2><p>Enter the code</p><div>${SIX_CELLS}</div></div>`,
        'input'
      )
      expect(result.detected).toBe(true)
    })

    it('still rejects a split group whose own label is login wording', () => {
      const result = tier2(
        `<div role="group" aria-label="Sign in">${SIX_CELLS}</div>`,
        'input'
      )
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('context')
    })

    it('still rejects a single field next to login wording', () => {
      const result = tier2(`
        <div>
          <h2>Sign in</h2>
          <label for="f">Enter code</label>
          <input type="tel" id="f" maxlength="6">
        </div>
      `)
      expect(result.detected).toBe(false)
      expect(result.metadata?.layer).toBe('context')
    })
  })

  describe('look-alike fields stay below the threshold', () => {
    it('postal code', () => {
      const result = tier2(`
        <div><label for="f">Postal code</label><input type="tel" id="f" maxlength="6"></div>
      `)
      expect(result.detected).toBe(false)
    })

    it('airline booking confirmation code', () => {
      const result = detectIn(`
        <form>
          <label for="c">Confirmation code</label><input type="text" id="c" maxlength="6">
          <label for="l">Last name</label><input type="text" id="l">
        </form>
      `)
      expect(result).toBeNull()
    })

    it('payment card form with a "Security code" field', () => {
      const result = detectIn(`
        <form>
          <label for="n">Card number</label><input type="tel" id="n" maxlength="19">
          <label for="e">Expiry date</label><input type="tel" id="e" maxlength="5" placeholder="MM/YY">
          <label for="s">Security code</label><input type="tel" id="s" maxlength="4">
        </form>
      `)
      expect(result).toBeNull()
    })

    it('search box with a short maxlength', () => {
      const result = detectIn(`
        <form role="search"><label for="q">Search</label><input type="text" id="q" maxlength="8"></form>
      `)
      expect(result).toBeNull()
    })

    it('quantity field', () => {
      const result = detectIn(`
        <form><label for="qty">Quantity</label><input type="number" id="qty" maxlength="4"></form>
      `)
      expect(result).toBeNull()
    })
  })

  describe('analyzeFormContext', () => {
    it('survives a form control named "action"', () => {
      document.body.innerHTML = `
        <form action="/Verify"><input type="hidden" name="action" value="go"><input type="text" id="f"></form>
      `
      const form = document.querySelector('form')!
      // Browsers expose named controls as properties of the form, which
      // shadows `form.action` with the element itself.
      Object.defineProperty(form, 'action', {
        configurable: true,
        value: form.querySelector('[name="action"]'),
      })
      const input = document.querySelector<HTMLInputElement>('#f')!

      expect(() => analyzeFormContext(input)).not.toThrow()
      expect(analyzeFormContext(input).formAction).toBe('/verify')
    })
  })
})
