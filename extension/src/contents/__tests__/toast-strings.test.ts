/**
 * The toasts raised by the watch session take their text from the
 * locale files. These tests keep the keys, their placeholders and the
 * pseudo-locale mirror in step with the code that uses them.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

interface LocaleMessage {
  message: string
  description?: string
  placeholders?: Record<string, { content: string; example?: string }>
}

const EXTENSION_ROOT = join(__dirname, '../../..')

function loadLocale(locale: string): Record<string, LocaleMessage> {
  return JSON.parse(
    readFileSync(join(EXTENSION_ROOT, '_locales', locale, 'messages.json'), 'utf-8')
  )
}

const en = loadLocale('en')
const pseudo = loadLocale('pseudo')
const watchSessionSource = readFileSync(join(EXTENSION_ROOT, 'src/contents/watch-session.ts'), 'utf-8')

const SESSION_TOAST_KEYS = [
  'toast_code_copied_with_code',
  'toast_code_copied_paste_hint',
  'toast_code_manual_copy_title',
  'toast_code_manual_copy_hint',
  'toast_extension_updated_title',
  'toast_extension_updated_message',
]

describe('watch session toast strings', () => {
  it.each(SESSION_TOAST_KEYS)('%s exists in the English and pseudo locales', (key) => {
    expect(en[key]?.message).toBeTruthy()
    expect(pseudo[key]?.message).toBeTruthy()
  })

  it.each(SESSION_TOAST_KEYS)('%s is referenced by the watch session', (key) => {
    expect(watchSessionSource).toContain(`t('${key}'`)
  })

  it.each(SESSION_TOAST_KEYS)('%s keeps the same placeholders in both locales', (key) => {
    const placeholderNames = Object.keys(en[key].placeholders ?? {})
    expect(Object.keys(pseudo[key].placeholders ?? {})).toEqual(placeholderNames)

    for (const name of placeholderNames) {
      const token = `$${name.toUpperCase()}$`
      expect(en[key].message).toContain(token)
      expect(pseudo[key].message).toContain(token)
    }
  })

  it('shows the code in the manual-copy title', () => {
    expect(en.toast_code_manual_copy_title.message).toBe('Verification code: $CODE$')
    expect(en.toast_code_manual_copy_title.placeholders?.code.content).toBe('$1')
  })

  it('passes every toast title and message through t()', () => {
    // A `title:` or `message:` property followed by a quoted literal is
    // a string that bypassed the locale files.
    expect(watchSessionSource).not.toMatch(/^\s*(?:title|message):\s*["'`]/m)
    expect(watchSessionSource).toMatch(/^\s*title:\s*t\('toast_/m)
  })
})
