/**
 * Tests for the in-page toast: live-region roles and reduced motion.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelPendingNotifications, showNotification } from '../notification'

const STYLE_ID = 'inboxkey-notification-styles'

function mockReducedMotion(reduce: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: reduce && query.includes('prefers-reduced-motion'),
        media: query,
      }) as MediaQueryList
  )
}

describe('showNotification', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ''
    document.getElementById(STYLE_ID)?.remove()
  })

  afterEach(() => {
    cancelPendingNotifications()
    vi.useRealTimers()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  const toast = (): HTMLElement | null => document.querySelector('.inboxkey-notification')
  const liveRegion = (): Element | null => document.querySelector('.inboxkey-notification [role]')

  describe('live region role', () => {
    it.each(['success', 'info'] as const)('announces a %s toast politely (role="status")', (type) => {
      showNotification({ title: 'Title', message: 'Message', type })

      expect(liveRegion()?.getAttribute('role')).toBe('status')
    })

    it('defaults to role="status" when no type is given', () => {
      showNotification({ title: 'Title', message: 'Message' })

      expect(liveRegion()?.getAttribute('role')).toBe('status')
    })

    it('announces an error toast assertively (role="alert")', () => {
      showNotification({ title: 'Title', message: 'Message', type: 'error' })

      expect(liveRegion()?.getAttribute('role')).toBe('alert')
    })

    it('announces the title and message but not the close button', () => {
      showNotification({ title: 'Code ready', message: 'Paste it', type: 'success' })

      const region = liveRegion()
      expect(region?.textContent).toContain('Code ready')
      expect(region?.textContent).toContain('Paste it')
      expect(region?.querySelector('button')).toBeNull()
      // The close button is still part of the toast and keyboard reachable.
      expect(toast()?.querySelector('button.inboxkey-notification-close')).not.toBeNull()
    })
  })

  describe('cancelPendingNotifications', () => {
    it('removes a visible toast so a restored page does not keep it forever', () => {
      showNotification({ title: 'Title', message: 'Message', duration: 1000 })
      expect(toast()).not.toBeNull()

      // Called when the page is hidden. The dismiss timer is canceled,
      // so nothing else would ever remove the toast.
      cancelPendingNotifications()

      expect(toast()).toBeNull()
      expect(() => vi.advanceTimersByTime(2000)).not.toThrow()
    })
  })

  describe('reduced motion', () => {
    it('ships a prefers-reduced-motion rule that turns the slide animation off', () => {
      showNotification({ title: 'Title', message: 'Message' })

      const css = document.getElementById(STYLE_ID)?.textContent ?? ''
      const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
      expect(css).toContain('@media (prefers-reduced-motion: reduce)')
      expect(block).toMatch(/\.inboxkey-notification\s*\{[^}]*animation:\s*none\s*!important/)
    })

    it('removes the toast at once, without a slide-out, when motion is reduced', () => {
      mockReducedMotion(true)
      showNotification({ title: 'Title', message: 'Message', duration: 1000 })
      const element = toast()
      expect(element).not.toBeNull()

      vi.advanceTimersByTime(1000)

      expect(toast()).toBeNull()
      expect(element?.style.animation ?? '').toBe('')
    })

    it('removes the toast at once on close click when motion is reduced', () => {
      mockReducedMotion(true)
      showNotification({ title: 'Title', message: 'Message' })

      toast()?.querySelector<HTMLButtonElement>('.inboxkey-notification-close')?.click()

      expect(toast()).toBeNull()
    })

    it('returns keyboard focus to the page when the focused close button is used', () => {
      mockReducedMotion(true)
      const field = document.createElement('input')
      document.body.appendChild(field)
      field.focus()

      showNotification({ title: 'Title', message: 'Message' })
      const closeButton = toast()?.querySelector<HTMLButtonElement>('.inboxkey-notification-close')
      closeButton?.focus()
      expect(document.activeElement).toBe(closeButton)

      closeButton?.click()

      expect(toast()).toBeNull()
      expect(document.activeElement).toBe(field)
    })

    it('keeps the slide-out animation when motion is not reduced', () => {
      mockReducedMotion(false)
      showNotification({ title: 'Title', message: 'Message', duration: 1000 })
      const element = toast()

      vi.advanceTimersByTime(1000)
      expect(toast()).not.toBeNull()
      expect(element?.style.animation).toContain('inboxkeySlideIn')

      vi.advanceTimersByTime(300)
      expect(toast()).toBeNull()
    })
  })
})
