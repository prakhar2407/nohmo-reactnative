import { AppState, Platform, Dimensions, Linking, NativeModules } from 'react-native'
import type { NohmoRNConfig, NohmoRNEvent, NohmoStorage } from './types'

// Identifies the client library on every event, so a Flutter app and a React Native app
// both reporting platform 'android' can still be told apart server-side.
const SDK_NAME = 'react-native'
const SDK_VERSION = '__NOHMO_VERSION__'


/**
 * Wrap a host-supplied storage so it can never throw or reject.
 *
 * The storage is whatever the app passes in — AsyncStorage, secure storage, MMKV,
 * a test double. Any of them can fail: a locked device, a full disk, a native
 * module still reloading. init() reads six keys in one Promise.all, so a single
 * rejection aborted the whole thing before a deviceId existed, and every event
 * from then on sat in the pre-init buffer and was never delivered. The device
 * reported no analytics at all, silently.
 *
 * Degrading to "no stored value" costs identity across restarts and keeps
 * everything else working, which is the right way round.
 */
function safeStorage(inner: NohmoStorage): NohmoStorage {
  return {
    async getItem(key) {
      try { return await inner.getItem(key) } catch { return null }
    },
    async setItem(key, value) {
      try { await inner.setItem(key, value) } catch { /* nothing worth breaking for */ }
    },
  }
}

function makeMemoryStorage(): NohmoStorage {
  const store: Record<string, string> = {}
  return {
    getItem: async (key) => store[key] ?? null,
    setItem: async (key, value) => { store[key] = value },
  }
}

const DEFAULT_HOST = 'https://www.nohmo.in'
const _p = {
  i:   '/api/tracker/identify/',
  t:   '/api/tracker/track/',
  l:   '/api/tracker/link-user/',
  pt:  '/api/tracker/push-token/',
  a:   '/api/tracker/attribute/',
  inv: '/api/tracker/invite-link/',
}

const KEYS = {
  deviceId:     '@nohmo_did',
  userId:       '@nohmo_uid',
  // The userId the SERVER confirmed, which is not the same thing as the one the
  // app asked for. A link that failed (offline at login, or a device identify had
  // not registered yet) used to be lost for good: nothing retried it, so the user
  // stayed anonymous in the dashboard until they happened to log in again.
  linkedUserId: '@nohmo_linked_uid',
  firstOpen:    '@nohmo_first',
  deepLink:     '@nohmo_deeplink',
  pendingCrash: '@nohmo_pending_crash',
  // Undelivered events, so a batch survives the process being killed. Without this the
  // queue was memory-only: an APP_INSTALL sat there for up to flushInterval ms and was
  // lost for good if the app closed first — and because the firstOpen flag had already
  // been written, it was never re-sent. First launch is exactly when that happens most
  // (cold start, cold network, highest chance the user bounces), so the loss landed
  // squarely on installs.
  queue:        '@nohmo_queue',
  // Install attribution the server has not answered yet. See PendingAttribution.
  attribution:  '@nohmo_attr_pending',
}

/**
 * Install attribution still owed to the server, kept on disk until it answers.
 *
 * Attribution used to be one unretried request on first open. Offline at that moment, or
 * identify failing (which makes /attribute/ answer 404), and the install was never
 * attributed: the first-open flag was already set, so nothing ever tried again.
 */
interface PendingAttribution {
  /** What the native module gave us; '' = it had nothing, null = could not be read yet. */
  referrer: string | null
  /** How many launches have tried to read it. */
  reads: number
  /** First open, for giving up eventually. */
  ts: number
}
const MAX_REFERRER_READS = 3
const ATTRIBUTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const ATTRIBUTION_RETRY_MS = 30_000

// Cap on events held in persistent storage. Bounds how much a long offline stretch can
// write; the newest are kept, since an ancient un-flushed event is the least useful.
const MAX_PERSISTED_EVENTS = 500

// Screen tracking failing is invisible from the outside: events keep flowing, they just
// all carry whatever screen was current when tracking stopped updating. A broken setup
// and a working one look identical, which is how it survives to production. So the
// tracker watches its own event stream and says something when the shape is wrong.
//
// Both thresholds must be crossed before warning: enough events that the app is clearly
// being used, and enough elapsed time that a real app would have changed screen at least
// once. A burst of taps on the launch screen alone must not trigger it.
const NAV_CHECK_MIN_EVENTS = 12
const NAV_CHECK_MIN_MS = 30_000

// Metro strips `if (__DEV__)` from release bundles, so this whole check costs shipping
// apps nothing. Guarded with typeof for non-RN hosts (tests, web) where it is undefined.
const IS_DEV = typeof __DEV__ !== 'undefined' && __DEV__

function genId(prefix: string) {
  return `${prefix}_` + Math.random().toString(36).slice(2, 14) + Date.now().toString(36)
}

/**
 * Attribution exactly as it appeared in the URL — `utm_source`, `ref`, … — with
 * no renaming. This shape is what the INSTALL_ATTRIBUTED event body carries,
 * because the dashboard's journey view renders that event by reading
 * `data.utm_source` directly.
 */
function parseRawUtmParams(url: string | null): Record<string, string> {
  if (!url) return {}
  try {
    const params = new URLSearchParams(url.includes('?') ? url.split('?')[1] : '')
    const utm: Record<string, string> = {}
    params.forEach((v, k) => {
      if (k.startsWith('utm_') || k === 'ref') utm[k] = v
    })
    return utm
  } catch {
    return {}
  }
}

/**
 * Session attribution, in the shape ingestion actually reads: `source`,
 * `medium`, `campaign`, `term`, `content` — not the raw `utm_*` query names.
 *
 * This used to return the raw names, which meant process_events read
 * `utm.source` off an object that only had `utm_source` and quietly wrote a
 * blank source onto every mobile session. The web SDK has always sent the bare
 * shape (see core/utm.ts); this brings React Native in line with it.
 *
 * A custom attribution param (`?ref=partner`) wins over utm_source/utm_medium,
 * matching the web SDK; campaign, term and content are kept either way.
 */
function parseDeepLinkUtm(url: string | null): Record<string, string> {
  const raw = parseRawUtmParams(url)
  if (Object.keys(raw).length === 0) return {}

  const utm: Record<string, string> = {}
  const put = (key: string, value?: string) => { if (value) utm[key] = value }
  put('source', raw.utm_source)
  put('medium', raw.utm_medium)
  put('campaign', raw.utm_campaign)
  put('term', raw.utm_term)
  put('content', raw.utm_content)

  if (raw.ref) {
    utm.source = raw.ref
    utm.medium = 'ref'
    // Only ever set when true — the backend coerces this with a plain
    // truthiness check, so a literal 'false' would read as true.
    utm._custom = '1'
  }
  return utm
}

// Pull the deep-link destination out of an incoming link URL — either an explicit
// ?dlv=<value> param (what Nohmo Smart Links carry) or the path of a custom-scheme
// URL (e.g. yourapp://product/123 → "product/123"). Used for DIRECT deep linking
// when the app is already installed and opened via a link.
function parseDeepLinkValue(url: string | null): string {
  if (!url) return ''
  try {
    const qs = url.includes('?') ? url.split('?')[1] : ''
    const dlv = new URLSearchParams(qs).get('dlv')
    if (dlv) return dlv
    const schemeMatch = url.match(/^[a-z][a-z0-9+.-]*:\/\/(.*)$/i)
    if (schemeMatch) return schemeMatch[1].split('?')[0].replace(/\/+$/, '')
    return ''
  } catch {
    return ''
  }
}

/**
 * Google Play fills the referrer in even when nobody referred the user. Reporting that as
 * INSTALL_ATTRIBUTED put a "google-play" campaign on every organic install's journey.
 */
function isOrganicReferrer(raw: Record<string, string>): boolean {
  const source = (raw.utm_source ?? '').toLowerCase()
  return (raw.utm_medium ?? '').toLowerCase() === 'organic'
    && (source === '' || source === 'google' || source === 'google-play')
}

type PartialEvent = Omit<NohmoRNEvent, 'deviceId'>

export class NohmoRNTracker {
  private config: Required<NohmoRNConfig>
  private storage: NohmoStorage
  private deviceId: string | null = null
  private userId: string | null = null
  private sessionId: string
  private currentScreen = ''
  /**
   * Separate clocks on purpose: TIME_SPENT is per screen, APP_BACKGROUND's
   * duration is per session. They shared one start time, which trackScreenView
   * reset on every navigation — so a ten-minute session in which the user moved
   * screens reported as however long the last screen happened to be open, and
   * Avg. Session Time measured the final screen instead of the visit. The
   * Flutter SDK was fixed for this; this one was not.
   */
  private screenStart = Date.now()
  private sessionStart = Date.now()
  /** When the app went to background, for deciding resume vs new session. */
  private backgroundedAt = 0
  private queue: NohmoRNEvent[] = []
  private pendingEvents: PartialEvent[] = []
  private flushTimer: ReturnType<typeof setInterval> | null = null
  private appStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null
  // Set once the server has rejected our credentials, so the (identical) error is
  // reported once instead of on every call.
  private credentialsRejected = false
  // True once identify has been accepted, so link-user can tell "wrong userId"
  // from "this device was never registered".
  private deviceRegistered = false
  private initResolve: () => void = () => {}
  private readonly initPromise: Promise<void>
  private initStarted = false
  /**
   * Set by destroy(). init() is async, so a provider remount — which React
   * StrictMode performs on every mount in development — destroys the first
   * tracker while its identify is still in flight. Without this it went on to
   * arm a flush interval, attach an AppState listener and queue events, all on
   * a tracker nobody holds any more.
   */
  private destroyed = false
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private deepLinkUtm: Record<string, string> = {}
  private pendingAttribution: PendingAttribution | null = null
  private attributionInFlight = false
  private attributionLastTry = 0
  // Only true once a real referrer string has been forwarded, not merely looked for.
  private installReferrerSent = false
  // Whether the server still wants the click id after matching without it (iOS).
  private needsClickId = true
  // Whether we have actually been backgrounded. Without this, the 'active'
  // AppState event that fires right after launch is treated as a return from
  // background: every cold start minted a second session and a second APP_OPEN,
  // stranding APP_INSTALL alone in a session with no other activity.
  private backgrounded = false
  private inviteCache: Record<string, string> = {}
  // Resolved deep-link destination (OneLink-style) — from a direct link when the app
  // is already installed, or restored from the install match (deferred deep linking).
  private deepLink: string | null = null
  private deepLinkListeners: ((value: string) => void)[] = []
  private linkingSub: { remove: () => void } | null = null
  private prevErrorHandler: ((error: Error, isFatal?: boolean) => void) | null = null
  // Counters behind the dev-only screen-tracking check. See NAV_CHECK_MIN_EVENTS.
  private screenViewCount = 0
  private nonScreenEventCount = 0
  private navWiringChecked = false
  private readonly startedAt = Date.now()

  constructor(config: NohmoRNConfig) {
    this.config = {
      flushInterval: 5000,
      debug: false,
      autoAppLifecycle: true,
      autoErrors: true,
      setupWarnings: true,
      sessionTimeout: 30 * 60 * 1000,
      appVersion: '',
      storage: makeMemoryStorage(),
      host: DEFAULT_HOST,
      ...config,
    }
    this.storage = safeStorage(this.config.storage)
    this.sessionId = genId('sess')
    this.initPromise = new Promise(r => { this.initResolve = r })
  }

  /**
   * Idempotent. A second call returns the first call's promise instead of running again.
   *
   * Without this guard two concurrent init()s — a double-mounted provider, StrictMode, a
   * host app calling init twice — both read firstOpen as null across the await below,
   * both wrote it, and both sent APP_INSTALL. That produced duplicate installs
   * milliseconds apart (and duplicate /identify calls, duplicate APP_OPEN, and a leaked
   * flush timer, since the second setInterval overwrote the handle the first one needed
   * to be cleared).
   */
  async init(): Promise<void> {
    if (this.initStarted) return this.initPromise
    this.initStarted = true
    try {
      // Read persisted IDs
      const [storedDeviceId, storedUserId, firstOpenDone, initialUrl, storedCrash, storedQueue, storedLinkedUserId, storedAttribution] = await Promise.all([
        this.storage.getItem(KEYS.deviceId),
        this.storage.getItem(KEYS.userId),
        this.storage.getItem(KEYS.firstOpen),
        Linking.getInitialURL(),
        this.storage.getItem(KEYS.pendingCrash),
        this.storage.getItem(KEYS.queue),
        this.storage.getItem(KEYS.linkedUserId),
        this.storage.getItem(KEYS.attribution),
      ])

      // Events that outlived a previous process. Restored first so they keep their
      // place at the front of the queue and their original timestamps.
      if (storedQueue) {
        try {
          const restored = JSON.parse(storedQueue) as NohmoRNEvent[]
          if (Array.isArray(restored) && restored.length) {
            this.queue.unshift(...restored)
            this._log(`Restored ${restored.length} unsent events`)
          }
        } catch { /* corrupt payload — drop it rather than fail init */ }
      }

      this.deepLinkUtm = parseDeepLinkUtm(initialUrl)
      // DIRECT deep link: the app was opened via a link that carries a destination
      // (universal/app link or custom scheme) — resolve it immediately.
      const directValue = parseDeepLinkValue(initialUrl)
      if (directValue) this._resolveDeepLink(directValue, 'direct')
      // Restore a destination resolved on a previous run (e.g. a deferred deep link
      // that hadn't been consumed by a listener yet).
      const storedDeepLink = await this.storage.getItem(KEYS.deepLink)
      if (storedDeepLink && !this.deepLink) this.deepLink = storedDeepLink
      // Keep resolving destinations from links opened while the app is running.
      this.linkingSub = Linking.addEventListener('url', ({ url }) => {
        const v = parseDeepLinkValue(url)
        if (v) this._resolveDeepLink(v, 'direct')
      })
      // Device ID — generate once, persist forever
      let deviceId = storedDeviceId ?? genId('did')
      if (!storedDeviceId) await this.storage.setItem(KEYS.deviceId, deviceId)

      // Reinstall-durable identity. Read every launch rather than cached in our
      // own storage, because our storage is the thing an uninstall wipes.
      const stableId = await this._readStableId()

      this.userId = storedUserId ?? null

      // Identify with backend
      try {
        const screen = Dimensions.get('screen')
        const res = await fetch(`${this.config.host}${_p.i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.apiKey },
          body: JSON.stringify({
            deviceId,
            // The backend reconciles a returning device on this and nothing else.
            // It was never sent from React Native, so a reinstall — which wipes the
            // deviceId above — always looked like a device the project had never
            // seen: a second install, a new anonymous user, and a logged-in user
            // silently detached from their history.
            ...(stableId ? { stableId } : {}),
            knownUserId: this.userId ?? undefined,
            platform: Platform.OS,
            appVersion: this.config.appVersion,
            osVersion: `${Platform.OS} ${Platform.Version}`,
            deviceInfo: {
              type: 'mobile',
              os: Platform.OS,
              browser: 'native',
              browserVersion: this.config.appVersion,
              screenW: screen.width,
              screenH: screen.height,
              viewportW: screen.width,
              viewportH: screen.height,
              pixelRatio: screen.scale,
              language: 'en',
              timezone: (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function')
                ? Intl.DateTimeFormat().resolvedOptions().timeZone
                : 'UTC',
              touch: true,
              platform: Platform.OS,
              appVersion: this.config.appVersion,
            },
          }),
        })
        // A failed identify is the one that hurts most: the server never creates
        // the Device row, so every later call for this device (link-user,
        // push-token, attribute) answers 404 no matter how correct it is.
        if (this._resOk(res, 'identify')) {
          const json = await res.json() as { success: boolean; data?: { deviceId?: string; userId?: string } }
          const data = json.data ?? {}
          deviceId = data.deviceId ?? deviceId
          if (data.userId) this.userId = data.userId
          this.deviceRegistered = true
        }
      } catch (err) {
        // Offline or DNS failure — keep the local deviceId and let the queue retry.
        this._log('identify failed, using local device id:', err)
      }

      this.deviceId = deviceId
      await this.storage.setItem(KEYS.deviceId, deviceId)

      // Re-send a link the server never confirmed. Only when the two disagree, so
      // the steady state (logged-in user reopening the app) costs no request.
      if (this.deviceRegistered && this.userId && storedLinkedUserId !== this.userId) {
        await this._sendLinkUser(this.userId)
      }

      // Drain buffered pre-init events
      for (const e of this.pendingEvents) {
        this.queue.push({ ...e, deviceId , sdk: SDK_NAME, sdkVersion: SDK_VERSION })
      }
      this.pendingEvents = []
      if (this.queue.length) this._schedulePersist()

      // Report a fatal crash recorded on the previous run, attributed back to the
      // session/time it actually happened in (so it lands in the right journey).
      // A fatal JS crash in a release build also aborts the native process, so we
      // remember its (session, ts) to suppress the duplicate native record below.
      let jsCrashHint: { ts?: number; sessionId?: string } | null = null
      if (storedCrash) {
        try {
          const c = JSON.parse(storedCrash) as {
            message?: string; stack?: string; screen?: string; sessionId?: string; ts?: number
          }
          jsCrashHint = { ts: c.ts, sessionId: c.sessionId }
          this._enqueueRaw('APP_CRASH', {
            kind: 'fatal',
            message: c.message ?? 'Unknown crash',
            stack: c.stack ?? '',
            isFatal: true,
            screen: c.screen ?? '',
            crashedAt: c.ts ?? null,
          }, { sessionId: c.sessionId, ts: c.ts, screen: c.screen })
        } catch { /* corrupt payload — ignore */ }
        await this.storage.setItem(KEYS.pendingCrash, '') // clear (shim has no removeItem)
      }

      // Native (Android/iOS) crashes captured by the NohmoCrash module on a
      // previous run — drain and report, attributed to the run they happened in.
      if (this.config.autoErrors) {
        await this._drainNativeCrashes(jsCrashHint)
      }

      // Track install (only on very first open).
      //
      // Ordering matters and used to be wrong: the flag was written first, and the event
      // went into a memory-only queue. Anything that ended the process before the next
      // flush lost the install permanently, because the flag said it had been reported.
      // Now the event is made durable FIRST and the flag is written only once it is
      // safely on disk, so the worst case is a duplicate-on-retry (which the backend
      // de-duplicates) rather than a silent loss.
      if (!firstOpenDone) {
        this.send('APP_INSTALL', {
          platform: Platform.OS,
          appVersion: this.config.appVersion,
          osVersion: String(Platform.Version),
        })
        await this._persistQueue()
        // Same rule for attribution: owed on disk before the flag says we are done.
        await this._saveAttribution({ referrer: null, reads: 0, ts: Date.now() })
        await this.storage.setItem(KEYS.firstOpen, '1')

        // Attempt attribution on all platforms:
        //   Android — reads Play Store referrer via native module (deterministic)
        //   iOS     — clipboard token written by the Nohmo click-link page (deterministic),
        //             read only when it is probably there and the server cannot do without
        //   Both    — fall back to a backend attribution ping for probabilistic IP matching
        await this._autoReadInstallReferrer()
      } else if (storedAttribution) {
        // An earlier launch could not finish this. Not awaited: a retry must not hold up
        // startup for somebody who has already been using the app.
        try {
          this.pendingAttribution = JSON.parse(storedAttribution) as PendingAttribution
          void this._autoReadInstallReferrer()
        } catch { await this._saveAttribution(null) }
      }

      // Track open
      this.send('APP_OPEN', {
        platform: Platform.OS,
        appVersion: this.config.appVersion,
      })

      // Destroyed while identify was in flight. Everything from here on attaches
      // something to the app — an AppState listener, the global error handler,
      // native crash handlers, a flush interval — and there is nobody left to
      // take them off again.
      if (this.destroyed) {
        this.initResolve()
        return
      }

      // App lifecycle
      if (this.config.autoAppLifecycle) {
        this.appStateSubscription = AppState.addEventListener('change', this._onAppStateChange)
      }

      // JS error / crash capture via the RN global error handler
      if (this.config.autoErrors && typeof ErrorUtils !== 'undefined') {
        this.prevErrorHandler = ErrorUtils.getGlobalHandler()
        ErrorUtils.setGlobalHandler(this._onGlobalError)
      }

      // Native crash capture (Android Java/Kotlin, iOS Obj-C + signals):
      // install the native handlers and seed the current session/screen so a
      // native crash can be tied back to the journey that led to it.
      if (this.config.autoErrors) {
        try { this._nativeCrash?.installCrashHandler?.() } catch { /* native module absent */ }
        this._syncCrashContext()
      }

      // Flush timer
      this.flushTimer = setInterval(() => this._flush(), this.config.flushInterval)

      this.initResolve()
      this._log('Nohmo RN initialized', { deviceId, userId: this.userId })
    } catch (err) {
      this.initResolve()
      console.error('[Nohmo RN] Init failed:', err)
    }
  }

  send(event: string, data: Record<string, unknown> = {}) {
    if (this.destroyed) return
    // Counted before the pre-init buffering branch below: this measures what the app
    // produced, not what was delivered.
    if (event === 'SCREEN_VIEW') this.screenViewCount++
    else this.nonScreenEventCount++
    if (IS_DEV && this.config.setupWarnings) this._checkScreenTrackingWired()

    const partial: PartialEvent = {
      userId: this.userId,
      sessionId: this.sessionId,
      event,
      data,
      screen: this.currentScreen,
      referrer: '',
      ts: Date.now(),
      platform: Platform.OS as 'ios' | 'android',
      appVersion: this.config.appVersion,
      ...(Object.keys(this.deepLinkUtm).length > 0 ? { utm: this.deepLinkUtm } : {}),
    }

    if (!this.deviceId) {
      this.pendingEvents.push(partial)
      this._log('Buffered pre-init event:', event)
      return
    }

    this.queue.push({ ...partial, deviceId: this.deviceId , sdk: SDK_NAME, sdkVersion: SDK_VERSION })
    this._schedulePersist()
    this._log('Event queued:', event)
  }

  trackScreenView(screenName: string) {
    const prev = this.currentScreen
    if (prev && prev !== screenName) {
      const secs = Math.round((Date.now() - this.screenStart) / 1000)
      if (secs > 0) {
        this.send('TIME_SPENT', { screen: prev, seconds: secs })
      }
    }
    this.currentScreen = screenName
    this.screenStart = Date.now()
    this._syncCrashContext()
    this.send('SCREEN_VIEW', { screen: screenName })
  }

  trackConversion(slug: string, properties: Record<string, unknown> = {}) {
    this.send('CONVERSION', { slug, ...properties })
  }

  /**
   * Build a short, shareable Nohmo attribution link for "invite a friend" flows.
   * Share THIS (not the raw store URL) so installs are attributed back to the
   * sharer: the current linked user id rides along as utm_content, so you can
   * see who referred whom. Returns a tidy short URL (https://www.nohmo.in/api/l/
   * <code>); the same user + options always resolves to the same code. Falls back
   * to the full click URL if the device is offline. Call linkUser first so the
   * referrer is captured.
   *
   * @example
   *   const link = await nohmo.buildInviteLink({ channel: 'whatsapp' })
   *   Share.share({ message: `Join me! ${link}` })
   */
  async buildInviteLink(opts: { channel?: string; campaign?: string; source?: string } = {}): Promise<string> {
    const source = opts.source || 'referral'
    const key = `${source}|${opts.channel || ''}|${opts.campaign || ''}|${this.userId || ''}`
    if (this.inviteCache[key]) return this.inviteCache[key]

    try {
      const res = await fetch(`${this.config.host}${_p.inv}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.apiKey },
        body: JSON.stringify({
          source,
          medium: opts.channel || '',
          campaign: opts.campaign || '',
          content: this.userId || '',
        }),
      })
      if (!this._resOk(res, 'buildInviteLink')) return this._fullInviteLink(opts)
      const data = await res.json()
      if (data && data.shortCode) {
        const url = `${this.config.host}/api/l/${data.shortCode}/`
        this.inviteCache[key] = url
        return url
      }
    } catch (err) {
      this._log('buildInviteLink: short link unavailable, using full URL:', err)
    }

    // Offline / error fallback — the long but always-working click URL
    return this._fullInviteLink(opts)
  }

  private _fullInviteLink(opts: { channel?: string; campaign?: string; source?: string }): string {
    const parts: string[] = []
    const add = (key: string, value?: string | null) => {
      if (value) parts.push(`${key}=${encodeURIComponent(value)}`)
    }
    add('utm_source', opts.source || 'referral')
    add('utm_medium', opts.channel)
    add('utm_campaign', opts.campaign)
    add('utm_content', this.userId)
    const qs = parts.length ? `?${parts.join('&')}` : ''
    return `${this.config.host}/api/click/${this.config.projectId}/${qs}`
  }

  async linkUser(userId: string, email?: string, meta?: Record<string, unknown>): Promise<void> {
    await this.initPromise
    this.userId = userId
    await this.storage.setItem(KEYS.userId, userId)
    this._flush()
    await this._sendLinkUser(userId, email, meta)
  }

  /**
   * The link-user request itself.
   *
   * Separate from linkUser() because init() retries an unconfirmed link, and
   * linkUser() awaits initPromise — calling it from inside init would wait on a
   * promise only init itself can resolve.
   */
  private async _sendLinkUser(userId: string, email?: string, meta?: Record<string, unknown>): Promise<void> {
    try {
      const res = await fetch(`${this.config.host}${_p.l}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.apiKey },
        body: JSON.stringify({
          deviceId: this.deviceId,
          userId,
          email: email ?? '',
          meta: meta ?? {},
        }),
      })
      if (!this._resOk(res, 'linkUser')) {
        // 404 here means identify never registered this device, so say that
        // outright — "linkUser failed: HTTP 404" on its own sends people looking
        // at the wrong call.
        if (res.status === 404 && !this.deviceRegistered) {
          console.error(
            `[Nohmo RN] linkUser: the server does not know this device, because ` +
            `identify never completed. The userId was saved locally and will be ` +
            `sent on the next successful start.`
          )
        }
        return
      }
      // Only now is the link real, so only now does the retry stop.
      await this.storage.setItem(KEYS.linkedUserId, userId)
      this.send('USER_LINKED', { userId, email })
      this._log('User linked:', userId)
    } catch (err) {
      console.error('[Nohmo RN] linkUser failed:', err)
    }
  }

  async setInstallReferrer(referrerString: string): Promise<void> {
    // Skip the await when deviceId is already set — avoids a deadlock when this
    // is called from within init() via _autoReadInstallReferrer (initResolve()
    // hasn't fired yet at that point, so awaiting initPromise would hang forever).
    if (!this.deviceId) await this.initPromise
    if (!referrerString) return
    // Guard on whether a REAL referrer has already gone out, not on whether the
    // auto-read merely ran: on first open that usually finds nothing, and this manual
    // call may be the only source of the real one.
    if (this.installReferrerSent) return
    this.installReferrerSent = true

    // Raw `utm_*` names here, not the normalised ones: this map becomes the
    // INSTALL_ATTRIBUTED body, and the dashboard reads `data.utm_source` off it.
    const parsed = parseRawUtmParams('?' + referrerString)
    if (Object.keys(parsed).length > 0 && !isOrganicReferrer(parsed)) {
      this.send('INSTALL_ATTRIBUTED', { ...parsed })
      this._log('Install attributed:', parsed)
    }

    // Always forward the raw string — backend extracts nohmo_click for deterministic matching
    // even when the referrer contains no utm_* params.
    await this._saveAttribution({
      referrer: referrerString, reads: 0, ts: this.pendingAttribution?.ts ?? Date.now(),
    })
    await this._postAttribution()
  }

  private async _saveAttribution(next: PendingAttribution | null): Promise<void> {
    this.pendingAttribution = next
    await this.storage.setItem(KEYS.attribution, next ? JSON.stringify(next) : '')
  }

  /**
   * Send whatever attribution is owed, and forget it only once the server has answered.
   * Runs on first open, on later launches, and after a successful flush — which is the
   * moment we learn that a phone that was offline no longer is.
   */
  private async _postAttribution(): Promise<void> {
    const owed = this.pendingAttribution
    if (!owed || this.attributionInFlight || !this.deviceId) return
    if (Date.now() - owed.ts > ATTRIBUTION_MAX_AGE_MS) return this._saveAttribution(null)

    this.attributionInFlight = true
    this.attributionLastTry = Date.now()
    try {
      const res = await fetch(`${this.config.host}${_p.a}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.apiKey },
        body: JSON.stringify({
          deviceId: this.deviceId,
          installReferrer: owed.referrer ?? '',
          platform: Platform.OS,
        }),
      })
      // Still owed on any refusal: a 404 means identify has not landed yet, 5xx and 429
      // pass, and a rejected key gets fixed. The age limit above ends the rest.
      if (!this._resOk(res, 'install attribution')) return
      // A match, even a probabilistic one, can carry a deferred deep-link destination.
      const data = (await res.json())?.data
      const dlv = data?.deepLinkValue
      this.needsClickId = data?.needsClickId !== false
      if (dlv && !this.deepLink) this._resolveDeepLink(dlv, 'deferred')
      // referrer null: this was only the IP-matching ping, and the read itself is still
      // to be retried next launch. Changed: setInstallReferrer ran while we were waiting.
      if (this.pendingAttribution === owed && owed.referrer !== null) {
        await this._saveAttribution(null)
      }
    } catch (err) {
      this._log('install attribution failed, will retry:', err)
    } finally {
      this.attributionInFlight = false
    }
    if (this.pendingAttribution && this.pendingAttribution !== owed) await this._postAttribution()
  }

  // Record a resolved destination, persist it, emit a DEEP_LINK event, and notify
  // any onDeepLink listeners. `source` is 'direct' (app already installed) or
  // 'deferred' (restored after install).
  private _resolveDeepLink(value: string, source: 'direct' | 'deferred') {
    if (!value || this.deepLink === value) return
    this.deepLink = value
    this.storage.setItem(KEYS.deepLink, value).catch(() => {})
    this.send('DEEP_LINK', { value, source })
    for (const cb of this.deepLinkListeners) {
      try { cb(value) } catch { /* listener threw */ }
    }
    this._log('Deep link resolved:', { value, source })
  }

  /** The resolved deep-link destination (e.g. "product/123"), or null if none. */
  getDeepLink(): string | null {
    return this.deepLink
  }

  /**
   * Route users to the screen a Smart Link points at — for both an installed app
   * opened via a link (direct) and a new user restored after install (deferred).
   * Fires immediately if a destination is already resolved, then on every future
   * one. Returns an unsubscribe function.
   *
   * @example
   *   nohmo.onDeepLink(dest => navigation.navigate(...routeFor(dest)))
   */
  onDeepLink(cb: (value: string) => void): () => void {
    this.deepLinkListeners.push(cb)
    if (this.deepLink) { try { cb(this.deepLink) } catch { /* listener threw */ } }
    return () => {
      const i = this.deepLinkListeners.indexOf(cb)
      if (i >= 0) this.deepLinkListeners.splice(i, 1)
    }
  }

  /** Manually resolve a destination from an incoming link URL (if you handle Linking yourself). */
  handleUrl(url: string): void {
    const v = parseDeepLinkValue(url)
    if (v) this._resolveDeepLink(v, 'direct')
  }

  /**
   * The device's reinstall-durable id, or '' when there isn't one.
   *
   * iOS keeps a random UUID in the Keychain, Android hashes ANDROID_ID — both
   * outlive the app container that AsyncStorage lives in. Absent in Expo Go and
   * in any build made before this module shipped, where '' restores exactly the
   * old per-install behaviour.
   */
  private async _readStableId(): Promise<string> {
    try {
      const mod = NativeModules.NohmoStableId
      if (!mod?.getStableId) return ''
      // Keychain reads can block on a locked device. init() awaits this before it
      // can identify, so cap the wait rather than risk a launch that never
      // finishes starting up.
      const value = await Promise.race([
        mod.getStableId() as Promise<string>,
        new Promise<string>((resolve) => setTimeout(() => resolve(''), 2000)),
      ])
      return typeof value === 'string' ? value : ''
    } catch {
      return ''   // native module absent — fall back to per-install identity
    }
  }

  /**
   * iOS 16+ asks the user for permission when an app reads the clipboard, so the read is
   * the last resort: skipped when the clipboard holds nothing like our token, and when the
   * server already recognised the install without it. At most once per install.
   */
  private async _attributeIos(owed: PendingAttribution): Promise<void> {
    const mod = NativeModules.NohmoInstallReferrer
    let mayHaveToken = false
    try {
      mayHaveToken = !!mod?.getReferrer && (!mod.hasClickToken || await Promise.race([
        mod.hasClickToken() as Promise<boolean>,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
      ]))
    } catch { /* treat as no token */ }
    // setInstallReferrer() supplied one while we were checking.
    if (this.pendingAttribution !== owed) return

    // From here the clipboard is never looked at again, even if the app is killed with the
    // prompt on screen. The IP match stays owed until the server answers.
    await this._saveAttribution({ ...owed, reads: owed.reads + 1, referrer: '' })
    this.needsClickId = true      // unless the server says otherwise
    await this._postAttribution()
    if (!mayHaveToken || !this.needsClickId || this.installReferrerSent) return

    // Not awaited: the prompt waits for the user, and init() must not wait for the prompt.
    void (mod.getReferrer() as Promise<string | null>)
      .then((referrer) => (referrer && !this.destroyed ? this.setInstallReferrer(referrer) : undefined))
      .catch(() => {})
  }

  private async _autoReadInstallReferrer(): Promise<void> {
    // Android: Play Store preserves the referrer query string set by ClickView.
    // iOS: pasteboard token written by the Nohmo click-link interstitial page.
    // Both expose the same NativeModules.NohmoInstallReferrer.getReferrer() API.
    const owed = this.pendingAttribution
    if (!owed) return
    if (Platform.OS === 'ios' && owed.referrer === null) return this._attributeIos(owed)
    if (owed.referrer === null) {
      let referrer: string | null = ''
      try {
        const mod = NativeModules.NohmoInstallReferrer
        // null = Play did not answer in time, as opposed to '' = there is no referrer.
        if (mod?.getReferrer) referrer = (await mod.getReferrer()) as string | null
      } catch { referrer = null }
      // setInstallReferrer() supplied one while we were reading.
      if (this.pendingAttribution !== owed) return
      if (referrer) return this.setInstallReferrer(referrer)

      const reads = owed.reads + 1
      await this._saveAttribution({
        ...owed, reads, referrer: referrer === null && reads < MAX_REFERRER_READS ? null : '',
      })
    }
    // With no referrer this still lets the backend attempt probabilistic IP matching
    // (iOS users who did not tap the interstitial button, or no native module).
    await this._postAttribution()
  }

  async registerPushToken(token: string): Promise<void> {
    await this.initPromise
    if (!token || !this.deviceId) return
    try {
      const res = await fetch(`${this.config.host}${_p.pt}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.config.apiKey },
        body: JSON.stringify({ deviceId: this.deviceId, pushToken: token }),
      })
      if (!this._resOk(res, 'registerPushToken')) return
      this._log('Push token registered')
    } catch (err) {
      this._log('registerPushToken failed:', err)
    }
  }

  // RN global error handler. Fires for both caught-by-RN and fatal JS errors.
  // Fatal → persist for next-launch reporting (a fetch won't finish as the app
  // dies). Non-fatal → send immediately. Always defer to the previous handler
  // so the app still red-boxes / crashes normally.
  private _onGlobalError = (error: Error, isFatal?: boolean) => {
    try {
      const message = error?.message ? String(error.message).slice(0, 1000) : 'Unknown error'
      const stack = error?.stack ? String(error.stack).slice(0, 4000) : ''
      if (isFatal) {
        this.storage.setItem(KEYS.pendingCrash, JSON.stringify({
          message, stack, screen: this.currentScreen, sessionId: this.sessionId, ts: Date.now(),
        })).catch(() => { /* best effort */ })
      } else {
        this.send('JS_ERROR', { kind: 'error', message, stack, isFatal: false, screen: this.currentScreen })
      }
    } catch { /* our handler must never throw */ }
    this.prevErrorHandler?.(error, isFatal)
  }

  // Enqueue an event with explicit session/ts/screen overrides — used to replay a
  // persisted crash so it's attributed to the run it happened in, not this launch.
  private _enqueueRaw(
    event: string,
    data: Record<string, unknown>,
    opts: { sessionId?: string; ts?: number; screen?: string },
  ) {
    const partial: PartialEvent = {
      userId: this.userId,
      sessionId: opts.sessionId || this.sessionId,
      event,
      data,
      screen: opts.screen ?? this.currentScreen,
      referrer: '',
      ts: opts.ts || Date.now(),
      platform: Platform.OS as 'ios' | 'android',
      appVersion: this.config.appVersion,
      ...(Object.keys(this.deepLinkUtm).length > 0 ? { utm: this.deepLinkUtm } : {}),
    }
    if (!this.deviceId) { this.pendingEvents.push(partial); return }
    this.queue.push({ ...partial, deviceId: this.deviceId , sdk: SDK_NAME, sdkVersion: SDK_VERSION })
    this._schedulePersist()
  }

  // The optional NohmoCrash native module (absent on web / Expo Go / older hosts).
  private get _nativeCrash() {
    return (NativeModules as Record<string, unknown>).NohmoCrash as {
      installCrashHandler?: () => void
      setSessionContext?: (sessionId: string, screen: string) => void
      getStoredCrashes?: () => Promise<Array<Record<string, unknown>>>
    } | undefined
  }

  // Push the current JS session/screen to native so a native crash record can be
  // attributed to the session it happened in. Fire-and-forget, never throws.
  private _syncCrashContext() {
    try { this._nativeCrash?.setSessionContext?.(this.sessionId, this.currentScreen) } catch { /* ignore */ }
  }

  // Read native crashes recorded on a previous run and emit them as APP_CRASH,
  // attributed to the original session/time. The native call consumes (deletes)
  // the records. `jsCrashHint` is the (session, ts) of a JS fatal crash already
  // reported this launch — a native record within ~4s of it is the same crash's
  // process-abort, so we skip it (the JS record has the richer stack).
  private async _drainNativeCrashes(jsCrashHint?: { ts?: number; sessionId?: string } | null) {
    let list: Array<Record<string, unknown>> | undefined
    try {
      list = await this._nativeCrash?.getStoredCrashes?.()
    } catch {
      return
    }
    if (!Array.isArray(list)) return
    for (const r of list) {
      const ts = typeof r.ts === 'number' && r.ts > 0 ? r.ts : Date.now()
      const screen = typeof r.screen === 'string' ? r.screen : ''

      // Skip the native duplicate of an already-reported fatal JS crash.
      if (jsCrashHint?.ts && Math.abs(ts - jsCrashHint.ts) < 4000) {
        const sameSession = !jsCrashHint.sessionId || !r.sessionId || r.sessionId === jsCrashHint.sessionId
        if (sameSession) continue
      }
      this._enqueueRaw('APP_CRASH', {
        kind: 'native',
        platform: r.platform ?? Platform.OS,
        nativeType: r.type ?? '',
        signal: r.signal ?? '',
        message: r.message ?? 'Native crash',
        stack: r.stack ?? '',
        thread: r.thread ?? '',
        screen,
        crashedAt: ts,
      }, {
        sessionId: typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : undefined,
        ts,
        screen,
      })
    }
  }

  private _onAppStateChange = (nextState: string) => {
    // 'inactive' is deliberately not treated as backgrounding. On iOS it fires
    // transiently — Control Centre, the notification shade, a permission sheet —
    // and acting on it mints a new session every time the user glances away,
    // shredding real sessions into one-event fragments. 'background' is the
    // state that actually means backgrounded, and it fires on both platforms.
    if (nextState === 'background') {
      if (this.backgrounded) return
      this.backgrounded = true
      this.backgroundedAt = Date.now()
      const secs = Math.round((Date.now() - this.sessionStart) / 1000)
      if (secs > 0) {
        this.send('APP_BACKGROUND', {
          platform: Platform.OS,
          sessionDurationSecs: secs,
          screen: this.currentScreen,
        })
      }
      // Persist before flushing: backgrounding is the last moment we are reliably given
      // before the OS may kill the process, and the flush might not complete.
      void this._persistQueue().then(() => this._flush())
    } else if (nextState === 'active') {
      // Only a genuine return from background is considered; the 'active' that
      // arrives moments after launch is not one.
      if (!this.backgrounded) return
      this.backgrounded = false

      // Time in another app is not time on the screen the user left open,
      // so the screen clock restarts either way.
      this.screenStart = Date.now()

      const awayMs = Date.now() - this.backgroundedAt
      if (awayMs < this.config.sessionTimeout) {
        // Reading an OTP, approving a payment, picking a photo. A few seconds
        // elsewhere is not a new visit, and minting a session for it split every
        // real journey in two and inflated the session count. No APP_OPEN
        // either: the app was never really re-opened.
        //
        // The session clock moves forward by the time away, so
        // sessionDurationSecs stays a measure of time spent IN the app.
        this.sessionStart += awayMs
        this._log(`Resumed session ${this.sessionId} after ${awayMs}ms away`)
        return
      }

      this.sessionId = genId('sess')
      this.sessionStart = Date.now()
      this._syncCrashContext()
      this.send('APP_OPEN', { platform: Platform.OS, appVersion: this.config.appVersion })
    }
  }

  /**
   * Write the pending queue to storage so it survives the process ending.
   *
   * Throttled: enqueueing is hot (every screen view, every tap) and a storage write per
   * event would be wasteful. `immediate` skips the throttle for the cases that must not
   * be lost — the install, and going to background.
   */
  private _schedulePersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this._persistQueue()
    }, 1000)
  }

  private async _persistQueue(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    try {
      const tail = this.queue.slice(-MAX_PERSISTED_EVENTS)
      await this.storage.setItem(KEYS.queue, tail.length ? JSON.stringify(tail) : '')
    } catch { /* storage full or unavailable — in-memory delivery still works */ }
  }

  private async _flush() {
    if (!this.queue.length) return
    const batch = this.queue.splice(0)

    const body = JSON.stringify({
      events: batch.map(e => ({
        deviceId: e.deviceId,
        userId: e.userId,
        sessionId: e.sessionId,
        event: e.event,
        data: e.data,
        page: e.screen,
        referrer: e.referrer,
        ts: e.ts,
        // The queued event has always carried this; it was dropped here, on the way out.
        // Ingestion needs it: when /track arrives before a Device row exists — the very
        // first launch, or any launch where /identify failed — the backend seeds the
        // device from the model default 'web'. It then denormalises 'web' onto these
        // events, and an APP_INSTALL stamped 'web' is invisible to every mobile install
        // metric. Sending the platform lets the device be created correctly the first
        // time, instead of relying on a later /identify to come back and repair it.
        platform: e.platform,
        // Also stamped on the queued event and also dropped here until now.
        // Ingestion reads the SDK name off the event batch (not off /identify),
        // so without these every React Native device was indistinguishable from
        // a Flutter one and `sdk` stayed empty on every Device row.
        sdk: e.sdk,
        sdkVersion: e.sdkVersion,
        ...(e.utm ? { utm: e.utm } : {}),
      })),
      apiKey: this.config.apiKey,
    })

    try {
      const res = await fetch(`${this.config.host}${_p.t}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      // A 5xx means the server never took the batch, so treat it like a network failure
      // and keep the events. Only a response the server actually accepted clears them.
      // Previously any response at all — including a 502 from a proxy — was treated as
      // success and the batch was dropped.
      if (!res.ok && res.status >= 500) throw new Error(`HTTP ${res.status}`)
      // A 4xx is a different failure: retrying will not fix a rejected key or a
      // malformed batch, so the batch is dropped rather than retried forever.
      // Dropping it SILENTLY is how a whole integration goes quiet, though — and this
      // is the endpoint that matters most, because it carries every event and
      // authenticates by body rather than by header, so it can fail on its own while
      // identify still succeeds.
      if (this._resOk(res, 'event delivery')) this._log(`Flushed ${batch.length} events`)
      await this._persistQueue()   // settled either way — drop them from durable storage
      if (res.ok && this.pendingAttribution?.referrer != null && !this.destroyed
          && Date.now() - this.attributionLastTry > ATTRIBUTION_RETRY_MS) {
        void this._postAttribution()
      }
    } catch (err) {
      // Re-queue on failure, and persist so the retry survives the process ending.
      this.queue.unshift(...batch)
      this._log('Flush failed, re-queued:', err)
      await this._persistQueue()
    }
  }

  /**
   * Warn once, in development only, when the event stream says screen tracking never
   * got wired up.
   *
   * The signature is unmistakable: a busy app that has produced at most one SCREEN_VIEW.
   * One means the launch screen was captured (an injected `onReady`, or a single manual
   * call) and nothing has updated it since; zero means nothing is wired at all. Either
   * way `currentScreen` is frozen, so every event from here on is stamped with a screen
   * the user left long ago, and TIME_SPENT — which only fires on a screen CHANGE — never
   * fires at all.
   *
   * This is deliberately downstream of every cause. Whether the Babel plugin skipped a
   * container it could not match, the app uses Expo Router or React Navigation's static
   * API, or someone simply never wired it — the symptom here is identical, so this
   * catches failure modes we have not thought of yet.
   */
  private _checkScreenTrackingWired() {
    if (this.navWiringChecked) return
    if (this.nonScreenEventCount < NAV_CHECK_MIN_EVENTS) return
    if (Date.now() - this.startedAt < NAV_CHECK_MIN_MS) return

    // Whatever the verdict, only run this once per tracker.
    this.navWiringChecked = true
    if (this.screenViewCount > 1) return // healthy — screens are changing

    const seen = this.screenViewCount === 0
      ? 'no SCREEN_VIEW events at all'
      : `only 1 SCREEN_VIEW (${this.currentScreen || 'unnamed'})`

    // Two fixes, because not every app uses React Navigation. Naming only the
    // navigation one would be useless advice to an app that routes with its own state.
    console.warn(
      `[Nohmo] Screen tracking does not look wired up.\n\n` +
      `${this.nonScreenEventCount} events this session but ${seen}, so every event is ` +
      `being stamped with that screen and TIME_SPENT will never fire.\n\n` +
      `Using React Navigation? The usual cause is a container the Babel plugin could ` +
      `not instrument — most often one that already has an onStateChange prop, but ` +
      `also Expo Router and createStaticNavigation, which it cannot see:\n` +
      `  import { onNohmoStateChange } from 'nohmo/react-native/autocapture'\n` +
      `  <NavigationContainer onStateChange={(s) => { onNohmoStateChange(s); yourHandler?.(s) }}>\n\n` +
      `Not using React Navigation? Call useScreenView on each screen:\n` +
      `  import { useScreenView } from 'nohmo/react-native'\n` +
      `  useScreenView('Home')\n\n` +
      `One screen by design, or not tracking screens on purpose? Silence this with ` +
      `setupWarnings: false in your NohmoProvider options.\n\n` +
      `This warning is development-only.`
    )
  }

  private _log(...args: unknown[]) {
    if (this.config.debug) console.log('[Nohmo RN]', ...args)
  }

  /**
   * Did the server actually accept this call?
   *
   * Every endpoint below used to read `res.json()` straight off the response and
   * never look at the status. A rejected API key, a project id that doesn't
   * exist, or a device the server has never heard of all came back 4xx with a
   * perfectly parseable JSON body — so the SDK took the miss for a hit, logged
   * success and moved on. Nothing in the app, the console or the dashboard said
   * otherwise, which is the worst way for an analytics SDK to fail.
   *
   * Logged at error level rather than through _log, because someone whose
   * integration is silently dropping everything is exactly the person who has
   * not turned `debug` on.
   */
  private _resOk(res: { ok: boolean; status: number }, what: string): boolean {
    if (res.ok) return true

    // 401/403 means the credentials are wrong, so EVERY call will fail the same
    // way — one clear message beats the same line repeated per event.
    if (res.status === 401 || res.status === 403) {
      if (!this.credentialsRejected) {
        this.credentialsRejected = true
        console.error(
          `[Nohmo RN] Server rejected the SDK credentials (HTTP ${res.status}).\n\n` +
          `Nothing will be recorded until this is fixed — no installs, no screens, ` +
          `no linkUser.\n\n` +
          `Check that projectId and apiKey on <NohmoProvider> match a live key in ` +
          `Dashboard \u2192 Settings \u2192 Setup, and that host (${this.config.host}) ` +
          `is the right server.`
        )
      }
      return false
    }

    console.error(`[Nohmo RN] ${what} failed: HTTP ${res.status}`)
    return false
  }

  destroy() {
    this.destroyed = true
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushTimer = null
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null }
    void this._persistQueue()
    this.appStateSubscription?.remove()
    this.linkingSub?.remove()
    this.deepLinkListeners = []
    if (this.prevErrorHandler && typeof ErrorUtils !== 'undefined') {
      ErrorUtils.setGlobalHandler(this.prevErrorHandler)
    }
    this._flush()
  }
}
