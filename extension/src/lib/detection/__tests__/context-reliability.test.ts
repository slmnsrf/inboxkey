/**
 * Context classification reliability.
 *
 * Keyword lists are matched against free page text, so a short entry
 * that is also part of an everyday word blocks real code fields
 * ("bon" in "Bonjour", "EIN" in "Geben Sie den Code ein"). These tests
 * pin both directions: the everyday sentence passes, the genuine
 * commercial / non-email context still blocks.
 */

import { describe, it, expect } from 'vitest'
import { validateContext } from '../context-validator'
import { classifyNonEmailIntent } from '../non-email-contexts'
import { classifyDeliveryChannel } from '../signal-classifier'
import { isSetupPage } from '../url-pattern-validator'
import { getFilteredText } from '../dom-text-scanner'

const context = (nearbyText: string) =>
  validateContext({ label: '', placeholder: '', nearbyText })

const channel = (nearbyText: string) =>
  classifyDeliveryChannel({ label: '', placeholder: '', nearbyText })

describe('commercial context keywords', () => {
  it.each([
    'Bonjour, saisissez le code reçu par e-mail',
    'In order to continue, enter the code we emailed you',
    'Capital One: enter your code',
    'Verifique sua caixa de entrada e digite o código',
    'Vale, introduce el código que te enviamos',
    'Um diese Aktion zu bestätigen, geben Sie den Code ein',
    'Die Transaktion wurde gestartet. Code eingeben',
    'Escribe el código en la caja de texto',
    'Rapid entry: type the 6 characters',
    'Our therapists will contact you. Enter the code',
  ])('does not treat "%s" as commercial', (text) => {
    const result = context(text)
    expect(result.matchedNegatives).not.toContain('commercial-context-detected')
    expect(result.pass).toBe(true)
  })

  it.each([
    'Enter coupon code',
    'Gutscheincode eingeben',
    'Apply coupons at checkout',
    'Discounts are applied to your cart',
    'Rabattcode eingeben',
    'Kupon kodunuzu girin',
    'Скидка: введите промокод',
    'Saisissez votre bon de réduction',
    'Your order number and promo code',
    'Paste your API key',
    'Use the API to create a code',
    'Código de descuento',
    '输入优惠券代码',
    'كود الخصم',
  ])('still treats "%s" as commercial', (text) => {
    const result = context(text)
    expect(result.pass).toBe(false)
    expect(result.matchedNegatives).toContain('commercial-context-detected')
  })
})

describe('non-email intent acronyms', () => {
  it.each([
    'Geben Sie den Code ein',
    'Nie otrzymałeś kodu?',
    'cep telefonu',
    'Cep telefonunuza gelen kodu girin',
    'Bitte tragen Sie den Code ein, den wir Ihnen gesendet haben',
    'Use the tin opener, then enter the code',
    'Plz enter the code',
    'Introduce el código, sin dni',
  ])('does not block "%s"', (text) => {
    expect(classifyNonEmailIntent(text).blocked).toBe(false)
  })

  it.each([
    ['Enter your SSN', 'government'],
    ['Employer EIN', 'government'],
    ['Enter your TIN', 'government'],
    ['Introduce tu NIF', 'government'],
    ['Ingresa tu CURP', 'government'],
    ['Número de DNI', 'government'],
    ['Número de NIE', 'government'],
    ['PLZ und Ort', 'address'],
    ['Informe o CEP', 'address'],
    ['Enter your zip code', 'address'],
    ['Social Security number', 'government'],
  ])('still blocks "%s" as %s', (text, category) => {
    const result = classifyNonEmailIntent(text)
    expect(result.blocked).toBe(true)
    expect(result.category).toBe(category)
  })
})

describe('setup page wording', () => {
  it.each([
    '追加認証のコードを入力してください',
    '追加の認証が必要です。コードを入力してください',
    '추가 인증 코드를 입력하세요',
    '추가 인증이 필요합니다',
  ])('does not treat step-up wording "%s" as a setup page', (text) => {
    const result = context(text)
    expect(result.matchedNegatives).not.toContain('setup-page-detected')
    expect(result.pass).toBe(true)
  })

  it.each([
    '二要素認証を設定',
    '認証アプリをセットアップ',
    '이중 인증 설정',
    '2FA 활성화 인증 앱',
    'Setup authenticator app',
  ])('still treats "%s" as a setup page', (text) => {
    expect(context(text).matchedNegatives).toContain('setup-page-detected')
  })
})

describe('delivery channel classifier', () => {
  it('normalises typographic apostrophes before matching', () => {
    const curly = channel('Ouvrez l’app d’authentification')
    const straight = channel("Ouvrez l'app d'authentification")
    expect(curly.channel).toBe('authenticator')
    expect(curly.channel).toBe(straight.channel)

    expect(channel('Inserisci il codice dall’app').channel).toBe('authenticator')
  })

  it.each([
    ['Un code a été envoyé par courriel', 'courriel'],
    ['验证码已发送至您的邮箱', '邮箱'],
    ['驗證碼已寄至您的信箱', '信箱'],
  ])('recognises email wording in "%s"', (text) => {
    const result = channel(text)
    expect(result.channel).toBe('email')
  })

  it.each([
    'Because you asked, we will authenticate you',
    'Complete checkout to authenticate your purchase',
    'Reopen the page to authenticate again',
  ])('does not read an authenticator app into "%s"', (text) => {
    expect(channel(text).channel).toBe('unknown')
  })

  it.each([
    'Open your authenticator app',
    'Use your authentication app to get a code',
    'Check the auth app for your code',
  ])('still recognises "%s" as authenticator', (text) => {
    expect(channel(text).channel).toBe('authenticator')
  })
})

describe('setup URL patterns', () => {
  it.each([
    'https://example.com/code?next=/setup',
    'https://example.com/code?return_to=%2Fsettings&from=/enroll',
    'https://example.com/code#setup',
    'https://example.com/account/code?step=/configure/',
  ])('ignores setup wording outside the path in %s', (url) => {
    expect(isSetupPage(url).isSetupPage).toBe(false)
  })

  it.each([
    'https://example.com/setup',
    'https://example.com/account/setup/',
    'https://example.com/enroll?next=/home',
    'https://example.com/2fa/setup#step-2',
    'https://example.com/settings/authenticator',
    'https://app.example.com/#/mfa/setup',
  ])('still flags %s', (url) => {
    expect(isSetupPage(url).isSetupPage).toBe(true)
  })

  it('falls back to the raw string for a value that is not a URL', () => {
    expect(isSetupPage('/mfa/setup').isSetupPage).toBe(true)
    expect(isSetupPage('not a url').isSetupPage).toBe(false)
  })
})

describe('filtered text scan', () => {
  it('skips subtrees hidden with the hidden attribute or aria-hidden="true"', () => {
    document.body.innerHTML = `
      <div id="c">
        <p>Visible</p>
        <p hidden>hidden@example.com</p>
        <div aria-hidden="true"><span>decorative</span></div>
        <p aria-hidden="false">Announced</p>
      </div>
    `
    const text = getFilteredText(document.getElementById('c') as HTMLElement)
    expect(text).toBe('Visible Announced')
  })

  it('still scans the container it was asked to scan', () => {
    document.body.innerHTML = `<div id="c" aria-hidden="true"><p>Inside</p><p hidden>gone</p></div>`
    expect(getFilteredText(document.getElementById('c') as HTMLElement)).toBe('Inside')
  })
})
