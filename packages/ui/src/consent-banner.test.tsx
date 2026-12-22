import '../happydom'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { CONSENT_STORAGE_KEY, clearConsentChoice } from './tag-manager'
import { ConsentBanner, CookieSettingsLink, DoNotSellLink, OptOutSignalNotice } from './consent-banner'

// MARK: - Fake time zone

const GTM_ID = 'GTM-TEST'
const REAL_INTL = Intl

const installTimeZone = (timeZone: string): void => {
  Object.defineProperty(globalThis, 'Intl', {
    value: { ...REAL_INTL, DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone }) }) },
    configurable: true,
    writable: true,
  })
}

const clearPrivacySignal = (): void => {
  Reflect.deleteProperty(navigator, 'globalPrivacyControl')
  Reflect.deleteProperty(navigator, 'doNotTrack')
}

const installPrivacySignal = (signal: 'gpc' | 'dnt'): void => {
  clearPrivacySignal()

  if (signal === 'gpc') {
    Object.defineProperty(navigator, 'globalPrivacyControl', { configurable: true, value: true })

    return
  }
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' })
}

beforeEach(() => {
  installTimeZone('Europe/Rome')
  window.localStorage.clear()
  clearConsentChoice()
})

afterEach(() => {
  cleanup()
  clearPrivacySignal()
  Object.defineProperty(globalThis, 'Intl', { value: REAL_INTL, configurable: true, writable: true })
  window.localStorage.clear()
  window.gtag = undefined
  window.dataLayer = undefined
})

// MARK: - ConsentBanner

describe('ConsentBanner', () => {
  test('renders in the consent region with no stored choice', () => {
    const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))
    const region = view.getByRole('region', { name: 'Cookie consent' })
    const accept = view.getByText('Accept')
    const reject = view.getByText('Reject')

    expect(region.textContent).toContain('Analytics cookies stay off unless you accept.')
    expect(region.textContent).toContain('Advertising cookies stay off.')
    expect(region.textContent).not.toContain('analytics and advertising')
    expect(view.getByRole('link', { name: 'privacy policy' })).toBeTruthy()
    expect(view.getByRole('link', { name: 'cookie policy' })).toBeTruthy()
    expect(accept.className).toBe(reject.className)
  })

  test('renders nothing without a GTM id', () => {
    const view = render(React.createElement(ConsentBanner, { gtmId: '' }))

    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
  })

  test('renders nothing outside the consent region', () => {
    for (const timeZone of ['America/New_York', 'Europe/Istanbul', 'Europe/Moscow']) {
      installTimeZone(timeZone)
      const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))

      expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
      view.unmount()
    }
  })

  test('a privacy signal hides the banner', () => {
    installPrivacySignal('gpc')
    const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))

    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
  })

  test('renders nothing with a stored choice', () => {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted')
    const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))

    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
  })

  test('Accept stores the choice and calls the consent update', () => {
    const calls: unknown[][] = []

    window.gtag = (...args: unknown[]) => calls.push(args)
    window.dataLayer = []
    const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))

    fireEvent.click(view.getByText('Accept'))

    expect(window.localStorage.getItem(CONSENT_STORAGE_KEY)).toBe('granted')
    expect(calls).toContainEqual(['consent', 'update', { analytics_storage: 'granted' }])
    expect(window.dataLayer.at(-1)).toEqual({ event: 'consent_update', consent: 'granted' })
    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
  })

  test('Reject stores the choice and calls the consent update', () => {
    const calls: unknown[][] = []

    window.gtag = (...args: unknown[]) => calls.push(args)
    window.dataLayer = []
    const view = render(React.createElement(ConsentBanner, { gtmId: GTM_ID }))

    fireEvent.click(view.getByText('Reject'))

    expect(window.localStorage.getItem(CONSENT_STORAGE_KEY)).toBe('denied')
    expect(calls).toContainEqual(['consent', 'update', { analytics_storage: 'denied' }])
    expect(window.dataLayer.at(-1)).toEqual({ event: 'consent_update', consent: 'denied' })
    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
  })
})

// MARK: - CookieSettingsLink

describe('CookieSettingsLink', () => {
  test('renders inside the consent region', () => {
    const view = render(React.createElement(CookieSettingsLink, { gtmId: GTM_ID }))

    expect(view.getByText('Cookie settings')).toBeTruthy()
  })

  test('renders nothing without a GTM id', () => {
    const view = render(React.createElement(CookieSettingsLink, { gtmId: '' }))

    expect(view.queryByText('Cookie settings')).toBeNull()
  })

  test('renders nothing outside the consent region', () => {
    installTimeZone('America/New_York')
    const view = render(React.createElement(CookieSettingsLink, { gtmId: GTM_ID }))

    expect(view.queryByText('Cookie settings')).toBeNull()
  })

  test('clears the stored choice and shows the banner again', () => {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted')
    const view = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ConsentBanner, { gtmId: GTM_ID }),
        React.createElement(CookieSettingsLink, { gtmId: GTM_ID }),
      ),
    )

    expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()

    fireEvent.click(view.getByText('Cookie settings'))

    expect(window.localStorage.getItem(CONSENT_STORAGE_KEY)).toBeNull()
    expect(view.getByRole('region', { name: 'Cookie consent' })).toBeTruthy()
  })

  test('a privacy signal hides cookie settings and the banner', () => {
    for (const signal of ['gpc', 'dnt'] as const) {
      installPrivacySignal(signal)
      window.localStorage.setItem(CONSENT_STORAGE_KEY, 'granted')
      const view = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ConsentBanner, { gtmId: GTM_ID }),
          React.createElement(CookieSettingsLink, { gtmId: GTM_ID }),
        ),
      )

      expect(view.queryByText('Cookie settings')).toBeNull()
      expect(view.queryByRole('region', { name: 'Cookie consent' })).toBeNull()
      view.unmount()
      window.localStorage.clear()
      clearConsentChoice()
    }
  })
})

// MARK: - DoNotSellLink

describe('DoNotSellLink', () => {
  test('renders nothing in the consent region and nothing without a GTM id', () => {
    const inRegion = render(React.createElement(DoNotSellLink, { gtmId: GTM_ID }))

    expect(inRegion.queryByRole('button')).toBeNull()
    inRegion.unmount()

    installTimeZone('America/New_York')
    const withoutId = render(React.createElement(DoNotSellLink, { gtmId: '' }))

    expect(withoutId.queryByRole('button')).toBeNull()
  })

  test('outside the consent region it records an analytics opt-out, then can allow analytics', () => {
    installTimeZone('America/New_York')
    const calls: unknown[][] = []

    window.gtag = (...args: unknown[]) => {
      calls.push(args)
    }
    window.dataLayer = []
    const view = render(React.createElement(DoNotSellLink, { gtmId: GTM_ID }))

    fireEvent.click(view.getByRole('button', { name: 'Do not sell or share my personal information' }))

    expect(window.localStorage.getItem(CONSENT_STORAGE_KEY)).toBe('denied')
    expect(calls).toContainEqual(['consent', 'update', { analytics_storage: 'denied' }])
    expect(view.getByRole('button', { name: 'Allow analytics' })).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: 'Allow analytics' }))

    expect(window.localStorage.getItem(CONSENT_STORAGE_KEY)).toBe('granted')
    expect(calls).toContainEqual(['consent', 'update', { analytics_storage: 'granted' }])
    expect(view.getByRole('button', { name: 'Do not sell or share my personal information' })).toBeTruthy()
  })

  test('a privacy signal hides the do-not-sell control', () => {
    installTimeZone('America/New_York')

    for (const signal of ['gpc', 'dnt'] as const) {
      for (const stored of [null, 'denied'] as const) {
        installPrivacySignal(signal)
        window.localStorage.clear()
        clearConsentChoice()

        if (stored === 'denied') {
          window.localStorage.setItem(CONSENT_STORAGE_KEY, 'denied')
        }
        const view = render(React.createElement(DoNotSellLink, { gtmId: GTM_ID }))

        expect(view.queryByRole('button')).toBeNull()
        view.unmount()
      }
    }
  })
})

// MARK: - OptOutSignalNotice

describe('OptOutSignalNotice', () => {
  test('renders the honored text for gpc and dnt in and out of the consent region', () => {
    for (const timeZone of ['Europe/Rome', 'America/New_York']) {
      for (const signal of ['gpc', 'dnt'] as const) {
        installTimeZone(timeZone)
        installPrivacySignal(signal)
        const view = render(React.createElement(OptOutSignalNotice, { gtmId: GTM_ID }))

        expect(view.getByText('Opt-out preference signal honored')).toBeTruthy()
        view.unmount()
        clearPrivacySignal()
      }
    }
  })

  test('renders nothing without a signal', () => {
    const view = render(React.createElement(OptOutSignalNotice, { gtmId: GTM_ID }))

    expect(view.queryByText('Opt-out preference signal honored')).toBeNull()
  })

  test('renders nothing without a GTM id', () => {
    installPrivacySignal('gpc')
    const view = render(React.createElement(OptOutSignalNotice, { gtmId: '' }))

    expect(view.queryByText('Opt-out preference signal honored')).toBeNull()
  })

  test('is not a button or a link', () => {
    installPrivacySignal('dnt')
    const view = render(React.createElement(OptOutSignalNotice, { gtmId: GTM_ID }))

    expect(view.getByText('Opt-out preference signal honored').tagName).toBe('SPAN')
    expect(view.queryByRole('button')).toBeNull()
    expect(view.queryByRole('link')).toBeNull()
  })
})
