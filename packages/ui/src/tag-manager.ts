/**
 * Google Tag Manager with Consent Mode v2, shared by the website and the demo.
 * Advertising storage stays denied in every country. Analytics storage starts
 * granted, and stays denied in CONSENT_REGIONS until the visitor accepts.
 * Global Privacy Control or Do Not Track keeps analytics denied everywhere.
 * Google applies the regional default by IP address. isConsentRegion() decides
 * whether the banner shows.
 */

// MARK: - Types

export type TConsentChoice = 'granted' | 'denied'

/**
 * Everything the bootstrap reads. It comes in as one parameter because the
 * website ships the bootstrap's source text as an inline script, where module
 * scope does not exist.
 */
export interface ITagManagerBootstrapOptions {
  gtmId: string
  regions: readonly string[]
  storageKey: string
}

declare global {
  interface Window {
    dataLayer?: unknown[]
    gtag?: (...args: unknown[]) => void
  }

  interface Navigator {
    globalPrivacyControl?: boolean
  }
}

// MARK: - Constants

/** The EEA (the EU plus Iceland, Liechtenstein, and Norway), the United Kingdom, and Switzerland, as ISO 3166-1 alpha-2 codes. */
export const CONSENT_REGIONS = [
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
  'IS', 'LI', 'NO',
  'GB', 'CH',
] as const

export const CONSENT_STORAGE_KEY = 'kizunasync.consent'

export const PRIVACY_POLICY_URL = 'https://www.iubenda.com/privacy-policy/86449130'

export const COOKIE_POLICY_URL = 'https://www.iubenda.com/privacy-policy/86449130/cookie-policy'

/**
 * Time zones in the consent region. Country zones are the zone.tab rows whose
 * country is in CONSENT_REGIONS. Atlantic/Faroe and Arctic/Longyearbyen stay
 * from the previous list. Their territory codes are FO and SJ.
 */
const CONSENT_TIME_ZONES: readonly string[] = [
  'Africa/Ceuta',
  'Arctic/Longyearbyen',
  'Asia/Famagusta',
  'Asia/Nicosia',
  'Atlantic/Azores',
  'Atlantic/Canary',
  'Atlantic/Faroe',
  'Atlantic/Madeira',
  'Atlantic/Reykjavik',
  'Europe/Amsterdam',
  'Europe/Athens',
  'Europe/Berlin',
  'Europe/Bratislava',
  'Europe/Brussels',
  'Europe/Bucharest',
  'Europe/Budapest',
  'Europe/Busingen',
  'Europe/Copenhagen',
  'Europe/Dublin',
  'Europe/Helsinki',
  'Europe/Lisbon',
  'Europe/Ljubljana',
  'Europe/London',
  'Europe/Luxembourg',
  'Europe/Madrid',
  'Europe/Malta',
  'Europe/Oslo',
  'Europe/Paris',
  'Europe/Prague',
  'Europe/Riga',
  'Europe/Rome',
  'Europe/Sofia',
  'Europe/Stockholm',
  'Europe/Tallinn',
  'Europe/Vaduz',
  'Europe/Vienna',
  'Europe/Vilnius',
  'Europe/Warsaw',
  'Europe/Zagreb',
  'Europe/Zurich',
]

const TAG_MANAGER_NOSCRIPT_URL = 'https://www.googletagmanager.com/ns.html?id='

// MARK: - Bootstrap

/**
 * Sets the consent defaults, applies a stored analytics choice, then loads the
 * container. A privacy signal forces analytics denied. It must run before any
 * other script on the page, and it uses nothing but its parameter and browser
 * globals, because createTagManagerBootstrapScript() serializes its source
 * text. With an empty `gtmId` it does nothing at all.
 */
export function runTagManagerBootstrap({ gtmId, regions, storageKey }: ITagManagerBootstrapOptions): void {
  if (gtmId === '') {
    return
  }
  const dataLayer = window.dataLayer ?? []
  const waitForUpdateMs = 500
  let storedChoice: string | null = null
  let privacyOptOut = false

  window.dataLayer = dataLayer
  function gtag(..._args: unknown[]): void {
    // Consent Mode reads the arguments object itself and ignores an array copy.
    dataLayer.push(arguments)
  }
  window.gtag = gtag
  gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: 'granted',
    functionality_storage: 'granted',
    security_storage: 'granted',
  })
  gtag('consent', 'default', {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: 'denied',
    functionality_storage: 'granted',
    security_storage: 'granted',
    wait_for_update: waitForUpdateMs,
    region: regions,
  })
  gtag('set', 'ads_data_redaction', true)

  // The inline script cannot call hasPrivacySignal(); this read is the same check.
  if (typeof navigator !== 'undefined') {
    privacyOptOut = navigator.globalPrivacyControl === true || navigator.doNotTrack === '1'
  }

  try {
    storedChoice = window.localStorage.getItem(storageKey)
  } catch {
    // Private windows can refuse storage; the defaults then stand.
  }

  if (privacyOptOut) {
    gtag('consent', 'update', { analytics_storage: 'denied' })
  } else if (storedChoice === 'granted' || storedChoice === 'denied') {
    gtag('consent', 'update', { analytics_storage: storedChoice })
  }
  dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' })
  const loader = document.createElement('script')

  loader.async = true
  loader.src = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(gtmId)}`
  document.head.appendChild(loader)
}

/** Runs the bootstrap in the current page. The demo calls it from bundled code, since its CSP admits no inline script. */
export function bootstrapTagManager(gtmId: string): void {
  runTagManagerBootstrap({ gtmId, regions: CONSENT_REGIONS, storageKey: CONSENT_STORAGE_KEY })
}

/** Inline script source that runs the bootstrap, for a page whose CSP allows inline scripts (the website). */
export function createTagManagerBootstrapScript(gtmId: string): string {
  const options: ITagManagerBootstrapOptions = { gtmId, regions: CONSENT_REGIONS, storageKey: CONSENT_STORAGE_KEY }

  // Escaping `<` keeps a value from closing the surrounding script element.
  return `(${runTagManagerBootstrap.toString()})(${JSON.stringify(options).replaceAll('<', '\\u003c')})`
}

/** The container URL for the `<noscript>` iframe that follows the opening `<body>` tag. */
export function createTagManagerNoscriptUrl(gtmId: string): string {
  return `${TAG_MANAGER_NOSCRIPT_URL}${encodeURIComponent(gtmId)}`
}

// MARK: - Consent region

/**
 * Whether the browser time zone belongs to a consent-region country, or is one
 * of the named extra zones. It decides only whether the banner shows. A browser
 * without `Intl` counts as outside.
 */
export function isConsentRegion(): boolean {
  let timeZone: unknown

  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return false
  }

  return typeof timeZone === 'string' && CONSENT_TIME_ZONES.includes(timeZone)
}

/** Global Privacy Control or Do Not Track `1`. Either one keeps analytics denied. */
export function hasPrivacySignal(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }

  return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1'
}

// MARK: - Stored choice

const consentListeners = new Set<() => void>()

/** The choice made on this page view, which still counts when storage refuses the write (private windows). */
let pageChoice: TConsentChoice | null = null

function notifyConsentListeners(): void {
  for (const listener of consentListeners) {
    listener()
  }
}

export function readConsentChoice(): TConsentChoice | null {
  try {
    const storedChoice = window.localStorage.getItem(CONSENT_STORAGE_KEY)

    if (storedChoice === 'granted' || storedChoice === 'denied') {
      return storedChoice
    }
  } catch {
    // Private windows can refuse storage; the choice made on this page view still holds.
  }

  return pageChoice
}

/**
 * Stores the visitor's choice and updates analytics storage. Advertising
 * storage stays denied. A privacy signal keeps analytics denied.
 */
export function recordConsentChoice(choice: TConsentChoice): void {
  const analyticsStorage: TConsentChoice = hasPrivacySignal() ? 'denied' : choice

  pageChoice = choice

  try {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, choice)
  } catch {
    // Private windows can refuse storage; the choice then lasts for this page view.
  }
  window.gtag?.('consent', 'update', { analytics_storage: analyticsStorage })
  window.dataLayer?.push({ event: 'consent_update', consent: analyticsStorage })
  notifyConsentListeners()
}

/** Forgets the stored choice, so the banner asks again. The consent state of the current page view stays as it is. */
export function clearConsentChoice(): void {
  pageChoice = null

  try {
    window.localStorage.removeItem(CONSENT_STORAGE_KEY)
  } catch {
    // Private windows can refuse storage; nothing was stored to remove.
  }
  notifyConsentListeners()
}

export function subscribeConsentChoice(listener: () => void): () => void {
  consentListeners.add(listener)

  return () => {
    consentListeners.delete(listener)
  }
}

export function isConsentBannerDue(): boolean {
  return isConsentRegion() && readConsentChoice() === null && !hasPrivacySignal()
}
