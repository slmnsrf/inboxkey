/**
 * FieldDetector scan and mutation-observer behaviour.
 *
 * happy-dom reports a 0x0 box for every element, which the production
 * visibility filter treats as hidden. Each test therefore stubs
 * getBoundingClientRect to a normal size (and overrides it per element
 * where a hidden field is needed).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  FieldDetector,
  detectVerificationField,
  getVisibleRelevantInputFields,
  resetCooldownRegistry,
} from '../field-detector'
import { _resetSmsCacheForTest } from '../sms-feature-cache'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Past the 100 ms trailing debounce. */
const FLUSH = 180

function rect(width: number, height: number): DOMRect {
  return {
    width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0,
    toJSON: () => ({}),
  } as DOMRect
}

function stubRect(el: Element, width: number, height: number): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(width, height),
  })
}

function otpInput(): HTMLInputElement {
  const input = document.createElement('input')
  input.type = 'text'
  input.setAttribute('autocomplete', 'one-time-code')
  return input
}

function plainInput(name: string): HTMLInputElement {
  const input = document.createElement('input')
  input.type = 'text'
  input.name = name
  return input
}

describe('FieldDetector scan and observer', () => {
  let detector: FieldDetector
  let measured: Element[]
  let restoreFocus: () => void
  let originalBody: HTMLElement
  const originalGetRect = HTMLElement.prototype.getBoundingClientRect

  beforeEach(() => {
    originalBody = document.body
    document.body.innerHTML = ''
    _resetSmsCacheForTest()
    resetCooldownRegistry()

    measured = []
    HTMLElement.prototype.getBoundingClientRect = function (this: Element) {
      measured.push(this)
      return rect(120, 32)
    }

    const originalHasFocus = document.hasFocus.bind(document)
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true })
    restoreFocus = () => {
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: originalHasFocus })
    }

    detector = new FieldDetector()
  })

  afterEach(() => {
    detector.stopObserving()
    restoreFocus()
    HTMLElement.prototype.getBoundingClientRect = originalGetRect
    if (document.body !== originalBody) {
      document.documentElement.replaceChild(originalBody, document.body)
    }
    document.body.innerHTML = ''
  })

  describe('zero-size inline style', () => {
    it.each(['border-width:0', 'min-height:0', 'line-height:0.9', 'outline-width: 0; margin: 0'])(
      'keeps a field styled "%s"',
      (style) => {
        document.body.innerHTML = `<input type="text" name="otp" style="${style}">`

        expect(getVisibleRelevantInputFields(true)).toHaveLength(1)
        expect(detectVerificationField({ strictVisibility: false })).not.toBeNull()
      }
    )

    it.each(['width: 0; height: 0;', 'width:0px', 'height:0 !important', 'color:red;height:0'])(
      'still drops a field styled "%s"',
      (style) => {
        document.body.innerHTML = `<input type="text" name="otp" style="${style}">`

        expect(getVisibleRelevantInputFields(true)).toHaveLength(0)
        expect(detectVerificationField({ strictVisibility: false })).toBeNull()
      }
    )
  })

  describe('detectExisting', () => {
    it('marks only the top result as handled, the rest stay detectable', async () => {
      document.body.innerHTML = `
        <form><input type="text" id="first" autocomplete="one-time-code"></form>
        <form><input type="text" id="second" name="otp"></form>
      `
      const first = document.getElementById('first') as HTMLInputElement
      const second = document.getElementById('second') as HTMLInputElement

      const results = detector.detectExisting({ strictVisibility: false })
      expect(results.map(r => r.field)).toEqual([first, second])

      const callback = vi.fn()
      detector.startObserving(callback)
      first.setAttribute('class', 'touched')
      second.setAttribute('class', 'touched')
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback).toHaveBeenCalledWith(second, expect.objectContaining({ tier: 1 }))
    })

    it('marks every cell of the top split-input group as handled', async () => {
      const cells = Array.from({ length: 6 }, () => '<input type="text" maxlength="1">').join('')
      document.body.innerHTML = `<div><p>Enter your verification code</p><div>${cells}</div></div>`

      const results = detector.detectExisting({ strictVisibility: false })
      expect(results.length).toBeGreaterThan(0)

      const callback = vi.fn()
      detector.startObserving(callback)
      for (const cell of Array.from(document.querySelectorAll('input'))) {
        cell.setAttribute('class', 'focused')
      }
      await wait(FLUSH)

      expect(callback).not.toHaveBeenCalled()
    })

    it('keeps scanning when one field throws during detection', () => {
      const broken = plainInput('broken')
      Object.defineProperty(broken, 'maxLength', {
        configurable: true,
        get() {
          throw new Error('unexpected DOM state')
        },
      })
      const good = otpInput()
      document.body.append(broken, good)

      let results: ReturnType<FieldDetector['detectExisting']> = []
      expect(() => {
        results = detector.detectExisting({ strictVisibility: false })
      }).not.toThrow()
      expect(results.map(r => r.field)).toEqual([good])
    })
  })

  describe('observer', () => {
    it('keeps observing after <body> is replaced', async () => {
      const callback = vi.fn()
      detector.startObserving(callback)

      const newBody = document.createElement('body')
      const early = otpInput()
      newBody.appendChild(early)
      document.documentElement.replaceChild(newBody, document.body)
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledWith(early, expect.objectContaining({ tier: 1 }))

      const late = otpInput()
      newBody.appendChild(late)
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledWith(late, expect.objectContaining({ tier: 1 }))
    })

    it('observes a shadow root that existed before observation started', async () => {
      const host = document.createElement('div')
      const shadow = host.attachShadow({ mode: 'open' })
      document.body.appendChild(host)

      const callback = vi.fn()
      detector.startObserving(callback)

      const input = otpInput()
      shadow.appendChild(input)
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))
    })

    it('observes a shadow root that arrives with an added node', async () => {
      const callback = vi.fn()
      detector.startObserving(callback)

      const host = document.createElement('div')
      const shadow = host.attachShadow({ mode: 'open' })
      document.body.appendChild(host)
      await wait(FLUSH)
      expect(callback).not.toHaveBeenCalled()

      const input = otpInput()
      shadow.appendChild(input)
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))
    })

    it('finds a shadow root attached after insertion when its host changes', async () => {
      const host = document.createElement('div')
      document.body.appendChild(host)

      const callback = vi.fn()
      detector.startObserving(callback)

      // A component that upgrades late: the shadow root and its content
      // appear without any mutation on the document, then the host is
      // flagged as ready.
      const shadow = host.attachShadow({ mode: 'open' })
      const input = otpInput()
      shadow.appendChild(input)
      host.setAttribute('class', 'hydrated')
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))

      // From then on the root is observed directly.
      const later = otpInput()
      shadow.appendChild(later)
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledWith(later, expect.objectContaining({ tier: 1 }))
    })

    it('detects a field revealed by a class change on its container', async () => {
      const container = document.createElement('div')
      container.setAttribute('class', 'modal hide')
      const input = otpInput()
      stubRect(input, 0, 0)
      container.appendChild(input)
      document.body.appendChild(container)

      const callback = vi.fn()
      detector.startObserving(callback)
      await wait(FLUSH)
      expect(callback).not.toHaveBeenCalled()

      stubRect(input, 120, 32)
      container.setAttribute('class', 'modal')
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))
    })

    it('does not walk a container without inputs on class or style changes', async () => {
      const container = document.createElement('div')
      container.innerHTML = '<p>Loading</p><span>...</span>'
      document.body.appendChild(container)

      detector.startObserving(vi.fn())
      const walk = vi.spyOn(container, 'querySelectorAll')
      for (let i = 0; i < 20; i++) {
        container.setAttribute('class', `tick-${i}`)
        container.setAttribute('style', `opacity: ${i / 20}`)
      }
      await wait(FLUSH)

      expect(walk).not.toHaveBeenCalled()
    })

    it('resolves a repeatedly mutated container once per flush', async () => {
      // A field Tier 1 rejects by name alone, so nothing but the
      // container lookup itself queries the container.
      const container = document.createElement('div')
      container.appendChild(plainInput('password'))
      document.body.appendChild(container)

      detector.startObserving(vi.fn())
      const walk = vi.spyOn(container, 'querySelectorAll')
      for (let i = 0; i < 20; i++) {
        container.setAttribute('class', `tick-${i}`)
      }
      await wait(FLUSH)

      expect(walk).toHaveBeenCalledTimes(1)
    })

    it('flushes within the maximum wait while mutations keep arriving', async () => {
      const noise = plainInput('comment')
      document.body.appendChild(noise)

      const callback = vi.fn()
      detector.startObserving(callback)
      document.body.appendChild(otpInput())

      let tick = 0
      const timer = setInterval(() => noise.setAttribute('class', `tick-${tick++}`), 30)
      await wait(750)
      const callsWhileBusy = callback.mock.calls.length
      clearInterval(timer)

      expect(callsWhileBusy).toBe(1)
    })

    it('does not measure a field that is still in rejection cooldown', async () => {
      const password = plainInput('password')
      document.body.appendChild(password)

      detector.startObserving(vi.fn())
      password.setAttribute('class', 'a')
      await wait(FLUSH)
      expect(measured).toContain(password)

      measured.length = 0
      password.setAttribute('class', 'b')
      await wait(FLUSH)
      expect(measured).not.toContain(password)
    })

    it('does not measure unrelated inputs when a new field is processed', async () => {
      const form = document.createElement('form')
      const unrelated = Array.from({ length: 30 }, (_, i) => plainInput(`line_${i}`))
      form.append(...unrelated)
      document.body.appendChild(form)

      const callback = vi.fn()
      detector.startObserving(callback)
      await wait(FLUSH)
      measured.length = 0

      const input = otpInput()
      const section = document.createElement('section')
      section.appendChild(input)
      document.body.appendChild(section)
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))
      expect(measured.filter(el => unrelated.includes(el as HTMLInputElement))).toHaveLength(0)
    })

    it('keeps processing when one field throws or its callback throws', async () => {
      const broken = plainInput('broken')
      Object.defineProperty(broken, 'maxLength', {
        configurable: true,
        get() {
          throw new Error('unexpected DOM state')
        },
      })
      const first = otpInput()
      const second = otpInput()

      const seen: HTMLInputElement[] = []
      detector.startObserving((field) => {
        seen.push(field)
        if (field === first) throw new Error('listener failed')
      })
      document.body.append(broken, first, second)
      await wait(FLUSH)

      expect(seen).toEqual([first, second])
    })

    it('can be stopped and started repeatedly without duplicate callbacks', async () => {
      const callback = vi.fn()

      for (let cycle = 0; cycle < 3; cycle++) {
        detector.startObserving(callback)
        detector.stopObserving()
      }
      expect(detector.isObserving()).toBe(false)

      detector.startObserving(callback)
      const input = otpInput()
      document.body.appendChild(input)
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledTimes(1)

      detector.stopObserving()
      document.body.appendChild(otpInput())
      window.dispatchEvent(new Event('focus'))
      await wait(FLUSH)
      expect(callback).toHaveBeenCalledTimes(1)
    })

    it('drops queued work when stopped before the flush', async () => {
      const callback = vi.fn()
      detector.startObserving(callback)
      document.body.appendChild(otpInput())
      await wait(20)
      detector.stopObserving()
      await wait(FLUSH)

      expect(callback).not.toHaveBeenCalled()
    })

    it('rescans a shadow root restored after stop and start', async () => {
      const host = document.createElement('div')
      const shadow = host.attachShadow({ mode: 'open' })
      document.body.appendChild(host)

      const callback = vi.fn()
      detector.startObserving(callback)
      detector.stopObserving()
      detector.startObserving(callback)

      const input = otpInput()
      shadow.appendChild(input)
      await wait(FLUSH)

      expect(callback).toHaveBeenCalledTimes(1)
      expect(callback).toHaveBeenCalledWith(input, expect.objectContaining({ tier: 1 }))
    })
  })
})
