# nohmo

Official analytics SDK for [Nohmo](https://www.nohmo.in) — device tracking, session journeys, UTM attribution, and real-time event streaming for React, Next.js, React Native, Flutter, and plain HTML / Django templates.

## Before you start

You need two values from your Nohmo dashboard. Everything below uses them.

1. Sign in at [nohmo.in](https://www.nohmo.in) and create a project.
2. Open **Settings → Setup**. It shows your **Project ID** (`proj_…`) and **API key** (`pk_…`).

Both are safe to ship in a browser bundle or a mobile app — they only allow writing
events to your project, never reading your data.

> Throughout this README, `proj_xxxx` and `pk_xxxx` are placeholders. Replace them with
> your own two values.

## Install

One package covers web, React Native and Node. Install it once:

```bash
npm install nohmo
```

React Native only — recommended, so a device keeps its identity across app restarts:

```bash
npm install @react-native-async-storage/async-storage
```

Flutter is a separate package; see [Flutter](#flutter-ios--android) below.

## Which guide do I follow?

| You are instrumenting | Go to |
|-----------------------|-------|
| A Next.js, React, or plain-HTML site | [Quick start](#quick-start), just below |
| A React Native / Expo app | [React Native](#react-native-ios--android) |
| A Flutter app | [Flutter](#flutter-ios--android) |
| A Node/Express backend | [Node backend errors](#node-backend-errors-nohmoserver) |
| A Django/Flask/FastAPI backend | [the Python package](https://www.nohmo.in/docs/python) |

You can use several together — one project collects web, app and backend in one place.

## Quick start

### Next.js (App Router)

```tsx
// app/layout.tsx
import { NohmoNextProvider } from 'nohmo'

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>
        <NohmoNextProvider
          projectId={process.env.NEXT_PUBLIC_NOHMO_PROJECT_ID!}
          apiKey={process.env.NEXT_PUBLIC_NOHMO_API_KEY!}
        >
          {children}
        </NohmoNextProvider>
      </body>
    </html>
  )
}
```

Page views, time spent, scroll depth, and clicks are tracked automatically from this point.

```env
NEXT_PUBLIC_NOHMO_PROJECT_ID=proj_xxxx
NEXT_PUBLIC_NOHMO_API_KEY=pk_xxxx
```

### Next.js (Pages Router)

```tsx
// pages/_app.tsx
import { NohmoProvider } from 'nohmo'
import type { AppProps } from 'next/app'

export default function App({ Component, pageProps }: AppProps) {
  return (
    <NohmoProvider
      projectId={process.env.NEXT_PUBLIC_NOHMO_PROJECT_ID!}
      apiKey={process.env.NEXT_PUBLIC_NOHMO_API_KEY!}
    >
      <Component {...pageProps} />
    </NohmoProvider>
  )
}
```

### Plain React (Vite, CRA)

```tsx
import { NohmoProvider } from 'nohmo'

function App() {
  return (
    <NohmoProvider projectId="proj_xxxx" apiKey="pk_xxxx">
      <YourApp />
    </NohmoProvider>
  )
}
```

Route changes are tracked automatically — the provider watches the History API, which
every client-side router goes through, so React Router, Wouter, TanStack Router and
hand-rolled routing all work with no per-page code. Back/forward and redirects
(`replaceState`) are included.

Set `autoPageView: false` in `options` to turn it off and send page views yourself.

### Plain HTML / Django templates (no build step)

Add one script tag. No npm, no bundler, no build step required.

```html
<!-- In your <head> or before </body> -->
<script
  src="https://cdn.jsdelivr.net/npm/nohmo@latest/dist/n.min.js"
  data-project="proj_xxxx"
  data-api-key="pk_xxxx"
  defer
></script>
```

That's it. Page views, clicks, scroll depth, time spent, and rage-clicks are tracked automatically the moment the script loads.

**Track custom events from any inline script:**

```html
<button onclick="window.nohmo.send('signup_clicked', { plan: 'pro' })">
  Sign up
</button>
```

**Identify users (e.g. in a Django template after login):**

```html
{% if user.is_authenticated %}
<script>
  window.nohmo.identify('{{ user.pk }}', '{{ user.email }}')
</script>
{% endif %}
```

`window.nohmo` is available as soon as the script finishes loading (`defer` guarantees it runs after the DOM is ready). For inline scripts that run before the page finishes loading, use `window.addEventListener('load', () => { window.nohmo.send(...) })`.

---

## Check it worked

Run your app and click around for a few seconds, then open **Live Feed** in the
dashboard. Events show up within a few seconds of arriving.

Nothing there? The SDK reports failures on the console rather than going quiet — look for
a line starting `[Nohmo]`:

| Console message | What it means |
|-----------------|---------------|
| `Server rejected the SDK credentials (HTTP 401)` | `projectId` or `apiKey` is wrong. Copy both again from **Settings → Setup**. |
| `event delivery failed: HTTP 4xx` | Events reached the server and were refused; the status says why. |
| *nothing at all* | The SDK never started — check the provider actually wraps your app. |

## Track custom events

> React Native app? Import from `nohmo/react-native` instead — see [React Native](#react-native-ios--android).

```tsx
import { useNohmo } from 'nohmo'

export default function BuyButton({ item }: { item: { id: string; price: number } }) {
  const { send } = useNohmo()

  return (
    <button onClick={() => send('purchase_started', { itemId: item.id, price: item.price })}>
      Buy now
    </button>
  )
}
```

Events are queued in memory and flushed as a batch every `flushInterval` ms via `navigator.sendBeacon` (falling back to `fetch`). They survive page unload and never block the main thread.

## Identify users after login

> React Native app? Import from `nohmo/react-native` instead — see [Identify users](#identify-users).

```tsx
import { useNohmo } from 'nohmo'

export default function LoginForm() {
  const { linkUser } = useNohmo()

  const handleLogin = async () => {
    const user = await loginAPI()
    await linkUser(user.id, user.email, { plan: user.plan })
  }

  return <button onClick={handleLogin}>Login</button>
}
```

Every event fired before `linkUser()` — including across previous sessions — is retroactively attached to the user on the backend. Nothing is lost.

Once a user is linked, their identity persists. If they visit from a different device and call `linkUser()` again with the same ID, their profile and metadata are automatically merged.

## Manual page view hook

You should not need this — the provider tracks route changes on its own. It is here for
the cases it cannot see: a screen that changes without touching the URL (a wizard step, a
tab, a modal treated as a page), or a path you want reported differently from
`location.pathname`.

```tsx
import { usePageView } from 'nohmo'

export default function CheckoutStep2() {
  usePageView('/checkout/shipping') // a step that has no URL of its own
  return <div>…</div>
}
```

Upgrading from a version without automatic tracking? You can leave your existing
`usePageView()` calls where they are. Both paths go through the same tracker, which
ignores a repeat of the same path within half a second — so a screen reported twice is
still counted once. Remove them at your leisure, or pass `autoPageView: false` to keep
doing it all by hand.

---

## React Native (iOS & Android)

Nohmo includes a first-party React Native SDK under `nohmo/react-native`. One package, two platforms.

> **Finding the mobile settings.** The dashboard has a **Web / App** switch next to your
> project name in the top bar. App stores, Deep linking, Nohmo Links and Uninstalls only
> appear in **Settings** while you are on the **App** side — if a tab named below is not
> there, flip that switch first.

### Setup

```bash
npm install nohmo

# Recommended — persists device identity across app restarts
npm install @react-native-async-storage/async-storage
```

The SDK works out of the box with no additional dependencies. Without `@react-native-async-storage/async-storage` a new device ID is generated on every cold start.

```tsx
// App.tsx
import { NohmoProvider } from 'nohmo/react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'

export default function App() {
  return (
    <NohmoProvider
      projectId="proj_xxxx"
      apiKey="pk_xxxx"
      options={{ appVersion: '1.0.0', debug: __DEV__, storage: AsyncStorage }}
    >
      <YourApp />
    </NohmoProvider>
  )
}
```

If you skip `storage`, everything works — events are tracked, screens are recorded, users can be identified — you just won't get returning-device recognition after an app kill.

> **Import hooks from `nohmo/react-native` too — never from `nohmo`.** `'nohmo'` is the
> web SDK. Its `useNohmo()` reads a different context from the React Native provider, so in
> an app it hands back placeholder functions: `linkUser`, `send` and `trackConversion` resolve
> without error and send nothing. Watch for editor auto-import picking `'nohmo'`.

### Surviving a reinstall

AsyncStorage lives inside the app container, which both platforms delete when the app
is uninstalled. On its own that means a reinstall looks like a device Nohmo has never
seen: the install is counted again, and a user who had logged in comes back anonymous.

To close that gap the SDK reads a reinstall-durable id from a bundled native module and
sends it as `stableId`, which is what the backend matches a returning device on:

| Platform | Source | Resets when |
|----------|--------|-------------|
| iOS | A random UUID in the Keychain, `ThisDeviceOnly` so it never syncs to another device via iCloud | The device is erased |
| Android | SHA-256 of `ANDROID_ID` salted with your package name — no raw hardware id leaves the device | Factory reset |

Nothing to install or configure: the module ships with the package and is picked up by
autolinking. It does need a **native build**, so run `pod install` (iOS) or let Gradle
sync (Android) after upgrading — `npx expo prebuild` if you're on Expo.

> **Expo Go** cannot load custom native modules, so there is no stable id there and a
> reinstall starts a new device, exactly as before. Use a development build to get it.
> The SDK degrades quietly: it sends no `stableId` rather than a guessed one, because a
> guessed value would collide across identical phones and merge two people into one.

### What gets tracked automatically

| Event | Trigger |
|-------|---------|
| `APP_INSTALL` | First time the app ever opens |
| `APP_OPEN` | Every time the app becomes active |
| `APP_BACKGROUND` | When the app goes to background, with session duration |

**How a session is measured.** It starts on launch and ends when the app has been in
the background longer than `sessionTimeout`. Coming back sooner resumes the same
session, and the time spent away is not counted towards it — so `APP_BACKGROUND`'s
`sessionDurationSecs` is time actually spent *in* the app, across every screen the
user visited.

`TIME_SPENT` is a separate, per-screen measure. The two used to share one clock, which
meant a ten-minute session in which the user changed screens was reported as however
long the last screen happened to be open.
| `TIME_SPENT` | When leaving a screen or backgrounding the app, with seconds on the screen |
| `JS_ERROR` | A non-fatal JS error caught by the global handler, with message + stack |
| `APP_CRASH` | A fatal JS crash — persisted and reported on the next app launch, attributed to the session it happened in |
| `INSTALL_ATTRIBUTED` | Attribution resolved on first open — Play Store referrer on Android, system pasteboard on iOS (built-in, no extra packages) |

### Track screens automatically

The Babel plugin handles this too. It finds your navigation container in your JSX and
injects `onStateChange` and `onReady` at compile time:

```jsx
// You write this (unchanged):
<NavigationContainer ref={navigationRef} theme={navigationTheme}>
  <RootNavigator />
</NavigationContainer>

// Plugin compiles it to:
<NavigationContainer
  ref={navigationRef}
  theme={navigationTheme}
  onStateChange={__nohmoNavStateChange}
  onReady={__nohmoMakeReady(navigationRef)}
>
  <RootNavigator />
</NavigationContainer>
```

**If you already pass `onStateChange` or `onReady`, they are kept.** The plugin composes
with your handler rather than replacing it — Nohmo's tracking runs first, then yours:

```jsx
// You write:
<NavigationContainer ref={navigationRef} onStateChange={handleNav}>

// Compiles to — handleNav still runs, exactly as before:
<NavigationContainer ref={navigationRef} onStateChange={__nohmoComposeState(handleNav)}>
```

> **Versions before 0.4.3 skipped injection when the prop was already set**, which meant
> screen tracking silently did nothing: you got one `SCREEN_VIEW` at launch and never
> another, every event was stamped with the launch screen, and `TIME_SPENT` never fired.
> If you are on an older version, either upgrade or wire it manually (below).

The plugin resolves the container from your import, so a renamed import and React
Navigation 7's static API both work:

```jsx
import { NavigationContainer as NavContainer } from '@react-navigation/native'
const Navigation = createStaticNavigation(RootStack)   // React Navigation 7
```

### When the plugin can't see your container

It cannot instrument a container it never sees in your source. That means:

- **Expo Router** — the container lives inside the `expo-router` package, not your code.
- A container rendered by some other third-party package.
- A project without `nohmo/babel-plugin` in `babel.config.js`.
- **An app that doesn't use React Navigation at all** — your own state-based routing,
  `react-native-navigation`, or anything else. There is no container to instrument, so
  use `useScreenView` below.

For any of these, wire it in one line. This always works, plugin or not:

```tsx
import { onNohmoStateChange } from 'nohmo/react-native/autocapture'

<NavigationContainer ref={navigationRef} onStateChange={onNohmoStateChange}>
  <RootNavigator />
</NavigationContainer>
```

Already have your own handler? Call both:

```tsx
onStateChange={(state) => { onNohmoStateChange(state); handleNav(state) }}
```

To also capture the screen the app launches on, add `onReady`:

```tsx
import { onNohmoStateChange, makeNohmoReadyHandler } from 'nohmo/react-native/autocapture'

<NavigationContainer
  ref={navigationRef}
  onStateChange={onNohmoStateChange}
  onReady={makeNohmoReadyHandler(navigationRef)}
>
```

### No React Navigation? Track screens per component

This is the whole setup for an app that routes itself, and it works with no Babel plugin
and no container:

```tsx
import { useScreenView } from 'nohmo/react-native'

export default function HomeScreen() {
  useScreenView('Home')   // fires SCREEN_VIEW on mount
  return <View>…</View>
}
```

### How you'll know if screen tracking isn't working

Screen tracking failing is invisible from the outside — events keep flowing, they are
just all stamped with the screen the user started on. So the SDK checks its own event
stream and warns you in development:

```
[Nohmo] Screen tracking does not look wired up.

31 events this session but only 1 SCREEN_VIEW (Splash), so every event is being
stamped with the launch screen and TIME_SPENT will never fire.
```

The warning names both fixes — the navigation one and `useScreenView` — because not every
app has a navigator. It is development-only (`__DEV__`) and is stripped from release
bundles.

If your app genuinely has one screen, or you deliberately don't track screens, turn it off:

```tsx
<NohmoProvider projectId="…" apiKey="…" options={{ setupWarnings: false }}>
```

You can also check by eye: open **Live Feed** in the dashboard and navigate around your
app. If the `Page` column never changes, screen tracking is not wired.

### Custom events

```tsx
import { useNohmo } from 'nohmo/react-native'

const { send } = useNohmo()

send('button_tapped', { buttonId: 'cta_signup' })
send('checkout_started', { cartValue: 49.99 })
```

### Identify users

```tsx
import { useNohmo } from 'nohmo/react-native'

const { linkUser } = useNohmo()

// After login
await linkUser(user.id, user.email, { plan: user.plan })
```

`linkUser` is safe to call before the SDK has finished starting up — it waits, then
sends. If the server refuses the link it says so on the console rather than resolving
quietly, so a call that looks like it worked really did:

| Console message | Cause |
|-----------------|-------|
| `Server rejected the SDK credentials (HTTP 401)` | `projectId`/`apiKey` don't match a live key, or `host` points at the wrong server. Nothing is being recorded at all — check Dashboard → Settings → Setup. |
| `the server does not know this device` | The initial `identify` never got through (usually offline on first launch). |
| `linkUser failed: HTTP 4xx` | The call reached the server and was rejected — the status says why. |
| `event delivery failed: HTTP 4xx` | A batch of events was refused. `/track` authenticates by body rather than header, so it can fail on its own. A 4xx is not retried — those events are gone — while a 5xx keeps them queued for the next flush. |

A link that doesn't get through is not lost: the SDK records which userId the server
actually confirmed and re-sends it on the next start, so someone who logged in while
offline is linked as soon as the app next reaches the network. A link already confirmed
costs no request on later launches.

### Track conversions

```tsx
import { useNohmo } from 'nohmo/react-native'

const { trackConversion } = useNohmo()

trackConversion('user_created')
trackConversion('purchase', { amount: 29.99, currency: 'USD' })
```

### Uninstall detection

Nohmo detects app uninstalls using the same silent-push technique used by AppsFlyer and Adjust.

**1. Upload your Firebase Service Account JSON** in **Settings → Uninstalls** in your Nohmo dashboard.

**2. Install Firebase Messaging:**
```bash
npm install @react-native-firebase/app @react-native-firebase/messaging
```

**3. Register the push token — one component, zero ongoing maintenance:**
```tsx
import { useNohmo } from 'nohmo/react-native'
import messaging from '@react-native-firebase/messaging'

function PushTokenRegistrar() {
  const { registerPushToken } = useNohmo()

  useEffect(() => {
    messaging().getToken().then(registerPushToken)
    return messaging().onTokenRefresh(registerPushToken) // handles token rotation
  }, [])

  return null
}
```

**How it works:**
- Every night at **03:00 UTC**, Nohmo sends a silent data-only FCM message to every device that hasn't opened the app in 24h
- If FCM returns `NotRegistered` → app was uninstalled → device is marked automatically
- No code needed after the one-time setup
- Results in the **Dashboard** (App surface) with daily chart, uninstall rate, and D1/D7/D30 retention

**Accuracy:** ~85–90% — users with push notifications disabled cannot be detected (same limitation as every major analytics SDK).

### React Native options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `appVersion` | `string` | `''` | App version string sent with every event |
| `flushInterval` | `number` | `5000` (ms) | How long a partial batch waits before being sent. **Milliseconds**, unlike the Node SDK, which takes seconds. |
| `debug` | `boolean` | `false` | Log all SDK activity to the console |
| `autoAppLifecycle` | `boolean` | `true` | Auto-track `APP_OPEN` and `APP_BACKGROUND` on foreground/background transitions |
| `autoErrors` | `boolean` | `true` | Capture JS errors (`JS_ERROR`) and crashes (`APP_CRASH`) — including native Android/iOS crashes |
| `setupWarnings` | `boolean` | `true` | Development-only setup checks in the console (currently: screens never changing). Set `false` for a single-screen app, or one that deliberately does not track screens |
| `sessionTimeout` | `number` | `1800000` (30 min) | How long the app may sit in the background before returning counts as a new session. Below it, coming back resumes the same session and the time away is not counted as time in the app — a glance at an OTP should not end a visit. |
| `host` | `string` | `https://www.nohmo.in` | Ingestion host. Only change this if you run a self-hosted Nohmo, or to point a test build at a local server. |
| `storage` | `NohmoStorage` | in-memory | Provide an AsyncStorage-compatible object to persist device identity across app restarts. Pass `AsyncStorage` from `@react-native-async-storage/async-storage`. Without this, a new device ID is generated on every cold start. |

### Autocapture (press events)

Add one line to your Babel config and every `onPress` / `onLongPress` in your app is tracked automatically — no code changes per screen.

```js
// babel.config.js
module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: ['nohmo/babel-plugin'],  // ← add this
}
```

That's it. The plugin rewrites this at build time:

```jsx
// What you write
<Pressable onPress={handleBuy}>
  <Text>Buy now</Text>
</Pressable>
```

```jsx
// What gets compiled (you never see this)
<Pressable onPress={__nohmoWrap(handleBuy, { c: 'Pressable', t: 'Buy now', f: 'CheckoutScreen', l: 42 })}>
  <Text>Buy now</Text>
</Pressable>
```

**What gets captured automatically:**

| Event | Trigger |
|-------|---------|
| `PRESS` | Any `onPress` tap |
| `LONG_PRESS` | Any `onLongPress` |
| `RAGE_CLICK` | Three taps on the same control within a second — someone jabbing at an unresponsive button |

Each event includes `component` (e.g. `Pressable`), `text` (button label if it's a static string), `file`, and `line`.

A tap that leads to nothing — no navigation, no custom event, no request — is detected server-side as a **dead press** and shown under [Silent Failures](#silent-failures), with the handler's file and line so you know exactly where to look.

**What it doesn't capture:** dynamic text from variables/state, `onPressIn`/`onPressOut` (intentionally excluded — too noisy), or press handlers inside `node_modules`.

### Install attribution (Android + iOS)

Nohmo uses the same deterministic attribution mechanism as AppsFlyer and Adjust. On Android, a click UUID is embedded in the Play Store referrer param. On iOS, the click-link interstitial writes the UUID to the system pasteboard, which the SDK reads on first open. No GAID or fingerprinting required on either platform.

**How it works end-to-end:**

1. **Build a tracking link** in **Settings → Nohmo Links** in your Nohmo dashboard. Fill in your UTM fields and copy the generated link:
   ```
   https://www.nohmo.in/api/click/<project-code>/?utm_source=facebook&utm_medium=cpc&utm_campaign=summer
   ```
   Click **Save & shorten** to store the link and get a tidy short URL (`https://www.nohmo.in/api/l/<code>`) you can reuse from the **Saved links** list.

2. **Use the link in your ad.** When a user clicks it, Nohmo records the click and routes them to the correct store:
   - **Android:** redirects to your Play Store URL with the click UUID in the referrer param — Google Play delivers this to the app on first open.
   - **iOS:** shows a page with your app's icon, name and rating. Its button copies the click UUID to the system pasteboard and opens the App Store — the SDK reads and clears it on first open.

3. **No extra setup needed.** Attribution is built into the Nohmo SDK — the SDK reads the Play Store referrer (Android) or system pasteboard (iOS) automatically on first open and sends it to the backend for matching. **Zero code needed in your app.**

4. **Results appear** in **Attribution** with a breakdown by source, campaign, and match type.

**Attribution priority:**

| Priority | Method | Accuracy |
|----------|--------|----------|
| 1 (Android) | `nohmo_click` UUID in Play Store referrer | 100% deterministic |
| 1 (iOS) | `nohmo_click` UUID in system pasteboard | 100% deterministic |
| 2 | GAID / IDFA match | Deterministic |
| 3 | UTMs in referrer (no click ID) | High |
| 4 | IP + platform within 24h | Probabilistic |
| 5 | No match | Organic |

> **iOS note:** The App Store has no referrer param, so iOS uses the system pasteboard — deterministic when the user taps through the click interstitial — with GAID/IDFA and probabilistic IP matching as fallbacks. iOS 16+ asks the user to allow a pasteboard read, so the SDK does it at most once, and only when the pasteboard probably holds a Nohmo token and the server could not recognise the install without it.

### Attribution via deep links

Pass UTM params in your deep link URL and the SDK captures them automatically:

```
yourapp://open?utm_source=meta&utm_medium=cpc&utm_campaign=summer
```

Attribution appears in **Conversions** and is linked to every event in that session.

### Smart Links — deep linking & deferred deep linking (OneLink-style)

A Nohmo **Smart Link** (`https://www.nohmo.in/s/<projectId>?dlv=<destination>&utm_source=…`)
routes every user to the right place from one URL:

- **Installed app** → opens the app directly to `<destination>` (a *Universal Link* on iOS,
  *App Link* on Android).
- **New user** → routes to the correct App Store, then — after install — the SDK restores
  `<destination>` so they land on the same screen (**deferred deep linking**).

Read the destination in your app with **`onDeepLink`** — it fires for both cases:

```tsx
import { useNohmo } from 'nohmo/react-native'

function useSmartLinkRouting(navigation) {
  const { onDeepLink } = useNohmo()
  useEffect(() => onDeepLink((dest) => {
    // dest is whatever you put in the link's "Destination" field, e.g. "product/123"
    const [screen, id] = dest.split('/')
    navigation.navigate(screen, { id })
  }), [])
}
```

`getDeepLink()` returns the current destination synchronously if you'd rather poll.

Create Smart Links (and set the **Destination**) in the dashboard under
**Settings → Nohmo Links**. Deferred deep linking works out of the box.
To make an **installed** app open directly, do the one-time setup below.

#### One-time setup for direct open (Universal / App Links)

**1. Dashboard** — fill in your app identity under **Settings → Deep linking**:
your iOS App ID (`TEAMID.bundle.id`), Android package, and SHA-256 signing fingerprint(s).
Nohmo then publishes the association files automatically:

- `https://www.nohmo.in/.well-known/apple-app-site-association`
- `https://www.nohmo.in/.well-known/assetlinks.json`

**2. iOS** — add the Associated Domain in Xcode (Signing & Capabilities → Associated Domains):

```
applinks:www.nohmo.in
```

**3. Android** — add an App Links intent filter to your launch activity in `AndroidManifest.xml`:

```xml
<intent-filter android:autoVerify="true">
  <action android:name="android.intent.action.VIEW" />
  <category android:name="android.intent.category.DEFAULT" />
  <category android:name="android.intent.category.BROWSABLE" />
  <data android:scheme="https" android:host="www.nohmo.in"
        android:pathPrefix="/s/YOUR_PROJECT_ID" />
</intent-filter>
```

**4.** Wire `onDeepLink` (above) to your navigation. That's it — the same steps AppsFlyer
OneLink requires. Until this setup is done, Smart Links still work as tracking links with
deferred deep linking; they just open the store instead of the installed app.

### Invite a friend (referral attribution)

Want installs from in-app sharing — "invite a friend" — attributed back to the user who shared? Share a Nohmo link instead of the raw store URL. `buildInviteLink()` returns a **short** link that carries the current user's id, so you can see exactly who referred whom.

```tsx
import { Share } from 'react-native'
import { useNohmo } from 'nohmo/react-native'

function InviteButton() {
  const { buildInviteLink } = useNohmo()

  const invite = async () => {
    const link = await buildInviteLink({ channel: 'whatsapp' })
    // → https://www.nohmo.in/api/l/aB3xK9q
    await Share.share({ message: `Join me on the app! ${link}` })
  }

  return <Button title="Invite a friend" onPress={invite} />
}
```

- **Call `linkUser()` first** — the sharer's id is captured as `utm_content`. Without it the link is a generic referral link with no referrer.
- **Returns a short URL** (`/api/l/<code>`). The same user + options always resolves to the same code, and it's cached, so repeated shares never create duplicate links. Offline, it falls back to the full click URL.
- **Options:** `channel` → `utm_medium` (e.g. `'whatsapp'`), `campaign` → `utm_campaign`, `source` → `utm_source` (defaults to `'referral'`).

When the invitee installs through the link, their device's attribution shows the sharer's id — **deterministic on Android** (Play Install Referrer), **best-effort on iOS** (pasteboard when they tap through the click interstitial, probabilistic otherwise). Requires your **iOS App Store URL** to be set in **Settings → App stores**. Results appear in **Attribution** and on each device's **Came from** card.

---

## Flutter (iOS & Android)

The Flutter SDK is a separate package with the same feature set as the React
Native one — screens, taps, install attribution, Smart Links and crash
reporting. It lives in its own repository,
[nohmo-sdk-flutter](https://github.com/prakhar2407/nohmo-sdk-flutter), and is
published to pub.dev as [`nohmo`](https://pub.dev/packages/nohmo).

```yaml
# pubspec.yaml
dependencies:
  nohmo: ^0.5.0
```

```dart
Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Nohmo.init(projectId: 'proj_xxxx', apiKey: 'pk_xxxx');
  runApp(const MyApp());
}

MaterialApp(
  navigatorObservers: [Nohmo.observer],                      // SCREEN_VIEW + TIME_SPENT
  builder: (context, child) => NohmoAutocapture(child: child!),  // PRESS / LONG_PRESS / RAGE_CLICK
);
```

Flutter has no Babel plugin, so tap autocapture works differently: instead of
rewriting source at build time, `NohmoAutocapture` watches pointer events at the
root and walks the render tree to the tap point to find the widget that was
actually hit. Everything else — batching, the crash-surviving queue, attribution,
deferred deep linking — behaves identically to React Native.

Full guide: the
[Flutter SDK README](https://github.com/prakhar2407/nohmo-sdk-flutter#readme).


---

## Track conversions

Conversions let you measure what matters — signups, deposits, purchases — and see exactly which traffic source (Google Ads, Meta Ads, organic, etc.) drove each one.

### 1. Define goals in the dashboard

Go to **Settings → Conversions** and create a goal. Each goal has a human-readable name and a slug you reference in code:

| Name | Slug |
|------|------|
| User Created | `user_created` |
| Money Deposit | `money_deposit` |
| Subscription Started | `subscription_started` |

### 2. Call `trackConversion()` in your code

> React Native app? Import `useNohmo` from `nohmo/react-native`, not `nohmo`.

```tsx
import { useNohmo } from 'nohmo'

export default function SignupSuccess() {
  const { trackConversion } = useNohmo()

  useEffect(() => {
    trackConversion('user_created')
  }, [])
}
```

Pass optional properties for richer data:

```tsx
trackConversion('money_deposit', { amount: 500, currency: 'USD' })
```

**Plain HTML / Django templates:**

```html
<script>
  window.nohmo.conversion('money_deposit', { amount: 500 })
</script>
```

### 3. See results on the Conversions page

The **Traffic** page has a **Conversions** tab showing total conversions broken down by UTM source, medium, campaign, and custom attribution parameters. Filter by a specific goal to drill into which channels drive that conversion type.

Attribution is automatic — if the user arrived via `?utm_source=google&utm_medium=cpc`, that conversion is attributed to Google CPC with no extra code.

---

## What gets tracked automatically

| Event | Trigger | Data |
|-------|---------|------|
| `PAGE_VIEW` | Every route change, in any React app | `page`, `referrer` |
| `TIME_SPENT` | When navigating away from a page | `seconds` |
| `SCROLL_DEPTH` | At 25 / 50 / 75 / 100% scroll milestones | `depth` |
| `CLICK` | Click on any interactive element | `tag`, `text`, `href` |
| `RAGE_CLICK` | Three or more rapid clicks in the same spot | `tag`, `text` |
| `FORM_SUBMIT` | Submission of any `<form>` | `tag`, `text` |
| `INPUT_CHANGE` | Change on any `<input>`, `<select>`, or `<textarea>` | `tag`, `text` |
| `JS_ERROR` | Uncaught exception or unhandled promise rejection | `message`, `stack`, `filename`, `lineno` |
| `HTTP_ERROR` | A `fetch`/`XHR` request returning 4xx/5xx, or a resource (img/script/css) that fails to load | `status`, `method`, `url`, `kind` |
| `DEAD_CLICK` | A click on a link/button that caused **nothing** — no navigation, no content change, no request | `tag`, `text`, `selector`, `waitedMs` |
| `EMPTY_RESPONSE` | A request that succeeded (2xx) but came back empty — `[]`, `{}`, `null`, or `{"data": []}` | `status`, `method`, `url`, `bytes` |
| `USER_LINKED` | When `linkUser()` is called | `email` |

### Sessions

A session starts at launch and ends when the app is backgrounded; returning to
the foreground starts a new one. Only a genuine `background` counts — iOS also
reports `inactive` when Control Centre or the notification shade is pulled
down, and treating that as a backgrounding would split one real session into
many single-event fragments.

Disable any category via the `options` prop.

### Silent failures

`DEAD_CLICK` and `EMPTY_RESPONSE` exist because **most product breakage never throws**. A button wired to a handler that returns early, a form that posts into the void, an endpoint answering `200 []` where the user expected their orders — an error monitor sees none of it, because from the runtime's point of view nothing went wrong.

- **Dead clicks** are judged 2.5s after a click on an `<a>`, `<button>`, `role="button"` or `data-track` element. If the URL hasn't changed, the DOM hasn't added or removed any content, and no `fetch`/`XHR` has been issued, the click did nothing. Detection is deliberately biased toward silence — every ambiguous signal counts as "the app responded" — so it under-reports rather than sending you hunting for bugs that don't exist. Repeat clicks on the same control are collapsed for 10s.
- **Empty responses** are only inspected when the server sends a `Content-Length` at or under 2 KB and a JSON/text content type. Larger bodies are definitionally not empty, so nothing is buffered or cloned for them, and streamed responses are never touched. Your own `res.json()` is completely unaffected — the SDK reads a `clone()`.

**React Native** gets the same treatment. Every `PRESS` the Babel plugin captures is a press on a real `onPress` handler, so a tap that produces no navigation, no custom event and no request is detected server-side with no extra instrumentation — the file and line of the handler come along for free. Three rapid taps on the same control fire `RAGE_CLICK`, the mobile equivalent of a rage click. Both work retroactively on presses you have already collected.

Both surface in the dashboard under **Silent Failures**, ranked by the Wilson lower bound of each signal's abandonment rate. That ranking matters: sorting by raw abandonment count promotes whatever your most-used button is, so a control pressed 1,800 times with a 0.7% drop-off outranks a broken modal that loses 5 users out of 5. Ranking by confidence-weighted rate puts the genuinely broken thing first.

### Releases

Pass `release` and Nohmo builds a deploy timeline, then lines your metric movements up against it — "conversions fell 18% on Tuesday, which coincides with 2.4.1 shipping that morning". React Native uses its existing `appVersion` option for the same purpose.

```tsx
<NohmoNextProvider projectId="..." apiKey="..." options={{ release: process.env.NEXT_PUBLIC_APP_VERSION }} />
```

For an exact deploy time (rather than "first seen in the wild"), POST from CI with the same API key:

```bash
curl -X POST https://www.nohmo.in/api/tracker/release/ \
  -H "X-API-Key: $NOHMO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"version":"2.4.1","platform":"web","commitSha":"'"$GIT_SHA"'"}'
```

Idempotent on `(version, platform)`, so re-running a pipeline never creates duplicates.

**Privacy:** `FORM_SUBMIT` and `INPUT_CHANGE` never capture field *values* — only that the interaction happened. Inputs marked `data-sensitive`, password fields, and credit-card fields (`autocomplete="cc-*"`) are skipped entirely, as is any element carrying the `data-nohmo-ignore` attribute.

## Error & crash tracking

Error tracking is **on by default**. The SDK captures:

- **Web** — uncaught JS exceptions and unhandled promise rejections (`JS_ERROR`), plus failed `fetch`/`XHR` requests (4xx/5xx) and resource 404s (`HTTP_ERROR`).
- **React Native** — non-fatal JS errors (`JS_ERROR`) and fatal crashes (`APP_CRASH`), including **native crashes**: Android Java/Kotlin uncaught exceptions, and iOS Objective-C exceptions **and Swift/signal crashes** (force-unwraps, `fatalError`, segfaults). Crashes are persisted natively and reported on the next app launch, attributed back to the session — and journey — they happened in.

Every error is just an event, so it carries the same session and device context as everything else — meaning the dashboard's **Errors** page can show you not just *what* broke but the **journey leading up to the crash**: the exact sequence of pages/screens, clicks, and taps right before it. Group errors are deduplicated by signature, with affected users, devices, and a sample stack trace.

**Real-time alerts:** add an *Event Match* webhook (Settings → Webhooks) on `JS_ERROR` or `APP_CRASH` to get notified the moment errors happen.

**Scope:** native capture covers uncaught JVM exceptions (Android) and Obj-C exceptions + signal crashes (iOS) — not Android NDK/C++ crashes or ANRs. Stack traces are **raw / unsymbolicated** for now (dSYM & ProGuard symbolication are planned).

**Turn it off:**
```tsx
// React / Next.js / React Native
<NohmoProvider options={{ autoErrors: false }} … />
```
```html
<!-- Script tag -->
<script src="…/n.min.js" data-project="…" data-api-key="…" data-errors="false" defer></script>
```

**Privacy:** error messages are truncated, query strings are stripped from captured URLs, and the SDK never reports failures of its own tracking endpoint.

## Node backend errors (`nohmo/server`)

Exceptions raised on your Node backend go to the **same project** as your frontend's, so a
500 in your API sits next to the JS error it caused in the browser — same Errors page, same
grouping, same daily digest.

No extra install: `nohmo/server` ships with this package and has **no runtime dependencies**
(Node built-ins only). It never imports React or anything browser-side.

```bash
npm install nohmo
```

**Express** — the handler goes **last**, after every route and router, because Express only
shows an error handler what was registered before it:

```js
const express = require('express')
const { init, expressErrorHandler } = require('nohmo/server')

init({
  projectId: process.env.NOHMO_PROJECT_ID,
  apiKey: process.env.NOHMO_API_KEY,
  environment: process.env.NODE_ENV,
  release: process.env.GIT_SHA,          // optional — ties errors to a deploy
})

const app = express()
app.get('/orders/:id', getOrder)
// ... all routes ...
app.use(expressErrorHandler())           // LAST
```

It reports and then passes the error straight on, so your own error page or JSON response
is unchanged. To skip errors that are expected traffic rather than defects:

```js
app.use(expressErrorHandler({
  shouldReport: (err) => err.status !== 404,
}))
```

**Any other framework** — wrap a `node:http` handler. Works with Connect, Koa's raw layer,
a Next.js custom server, or a hand-rolled server:

```js
const http = require('node:http')
const { init, wrapHandler } = require('nohmo/server')

init({ projectId: '…', apiKey: process.env.NOHMO_API_KEY })
http.createServer(wrapHandler(async (req, res) => { … })).listen(3000)
```

**Reporting by hand:**

```js
const { captureException, captureMessage } = require('nohmo/server')

try {
  await charge(order)
} catch (err) {
  captureException(err, { request: { path: '/checkout' }, extra: { orderId: order.id } })
}

captureMessage('nightly reconciliation finished with 3 mismatches')
```

**Short-lived processes** — a cron job, a Lambda, a one-off script. Events ship on a timer
that is deliberately `unref`'d so it can never hold your process open, which also means it
may not fire on the way out. Flush explicitly:

```js
const { flush } = require('nohmo/server')
await flush(5000)   // resolves false if anything was dropped — worth checking
```

### Options

| Option | Default | What it does |
| --- | --- | --- |
| `environment` | `'production'` | Tags every event |
| `release` | `''` | Ties errors to a deploy |
| `serverName` | `os.hostname()` | Groups errors per instance |
| `sampleRate` | `1` | Fraction of errors sent |
| `dedupWindow` | `5` | Seconds before an identical error is sent again |
| `queueSize` | `1000` | Bounded — drops rather than growing without limit |
| `batchSize` | `50` | Events per request |
| `flushInterval` | `5` (seconds) | How long a partial batch waits before being sent. **Seconds**, unlike the browser and React Native SDKs, which take milliseconds. |
| `sendDefaultPii` | `false` | Include headers, query strings and user email |
| `debug` | `false` | Verbose logging |

### Privacy

`sendDefaultPii` is **off** by default: no headers, no query strings, no user email leave
your server. Turn it on and everything is still run through a credential scrubber that
redacts `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, and any key containing
`secret`, `password`, `token`, `api_key`, `private_key` or `credential` — at any nesting
depth, in both keys and array members.

`userId` is always sent (it is not PII on its own); the user's **email** only with
`sendDefaultPii: true`.

### Behaviour under load

The queue is bounded and drops the **oldest** events when full — a crash loop can generate
errors faster than any network can ship them, and an unbounded queue there is a memory leak
that ends in an OOM kill, i.e. the SDK becoming the outage. Identical errors are deduplicated
within `dedupWindow`. Failed sends retry with exponential backoff and full jitter, and a
`Retry-After` from the server is honoured.

If the ingest host is unreachable at all — blocked egress, TLS failure, bad DNS — the SDK
warns **once**, and once again on recovery:

```
nohmo: cannot reach https://www.nohmo.in/api/tracker/track/ (…) — events are being dropped.
```

Nothing it does can throw into your request path: `captureException` swallows its own
failures, and `flush()` returns `false` rather than rejecting.

## UTM attribution

UTM parameters are captured automatically on the first page load of each session and sent with every subsequent event. No extra code needed.

```
https://yourapp.com?utm_source=google&utm_medium=cpc&utm_campaign=spring-sale
```

Supported parameters: `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`.

Parameters are stored in `sessionStorage` so they persist across SPA navigations even when the user lands on a clean URL. Attribution is first-touch per session. Results appear in the **Traffic** dashboard.

### Custom attribution parameters

Not everyone uses full UTM strings. Nohmo lets you define short custom parameter names (e.g. `?ref=`, `?from=`, `?via=`) that are treated as attribution when no standard `utm_*` params are present.

**Configure in the dashboard** — go to **Settings → Domains** and add the parameter names you want to track. Changes take effect on the next page load; no code change or SDK rebuild needed.

```
# Examples of URLs that will be attributed automatically
https://yourapp.com?ref=meta_ads          → source: meta_ads, medium: ref
https://yourapp.com?from=newsletter       → source: newsletter, medium: from
https://yourapp.com?via=partner_site      → source: partner_site, medium: via
```

The SDK fetches your configured list from the backend when it initialises, so the same configuration works across every framework (Next.js, React, plain HTML, Django templates) without any local config.

`?ref=` is always supported as a built-in default, even before you add anything in the dashboard.

---

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `flushInterval` | `number` | `3000` (ms) | How long a partial batch waits before being sent. **Milliseconds**, unlike the Node SDK, which takes seconds. |
| `debug` | `boolean` | `false` | Log all events and state to the browser console |
| `autoPageView` | `boolean` | `true` | Send `PAGE_VIEW` on every route change (Next.js only) |
| `autoScrollDepth` | `boolean` | `true` | Track scroll depth at 25 / 50 / 75 / 100% |
| `autoTimeSpent` | `boolean` | `true` | Send `TIME_SPENT` when leaving a page |
| `autoCapture` | `boolean` | `true` | Capture clicks, rage-clicks, form submits, and input changes automatically (field values are never captured) |
| `autoErrors` | `boolean` | `true` | Capture uncaught JS errors, unhandled rejections, failed network requests, and resource 404s as `JS_ERROR` / `HTTP_ERROR`, plus silent failures as `DEAD_CLICK` / `EMPTY_RESPONSE` |
| `release` | `string` | `''` | The build you're running (e.g. `"2.4.1"` or a commit SHA). Builds the deploy timeline metric movements are correlated against |

```tsx
<NohmoNextProvider
  projectId="..."
  apiKey="..."
  options={{
    flushInterval: 5000,
    debug: true,
    autoScrollDepth: false,
  }}
>
  {children}
</NohmoNextProvider>
```

---

## What the dashboard shows

| Dashboard page | What you get |
|----------------|-------------|
| **Overview** | Event volume chart, unique devices, sessions, avg time spent, top pages |
| **Devices** | Every device with browser, OS, screen size, timezone, country, city, last seen, pages visited |
| **Device journey** | Full chronological event history per device, grouped by session |
| **Live feed** | Real-time event stream via WebSocket — see who is on your site right now |
| **Events** | GA4-style top actions ranked by count / users / per-user, an activity breakdown by event type, and a live recent-activity feed |
| **Journeys** | Page flows (which path users take from page to page) plus entry & exit pages with bounce and exit rates |
| **Attribution** | Session breakdown by UTM source, medium, campaign, and custom attribution params |
| **Conversions** | Conversion counts by goal, source, medium, campaign — shows which ads drove results |
| **App analytics** | Installs, DAU/MAU, D1/D7/D30 retention, uninstalls & uninstall rate, reinstalls, crashes, platform split, app versions, top screens, and install attribution |
| **Settings → Webhooks** | Friction triggers — fire an HMAC-signed HTTP webhook in real time on rage clicks, a friction-score threshold, or a matched event |

## How it works

1. On first load, a 128-bit random device ID is generated via the Web Crypto API and stored in `localStorage`. Subsequent visits on the same browser reuse it.
2. The SDK registers the device with the Nohmo backend, recording browser, OS, screen resolution, timezone, and language. The backend resolves GeoIP location from the request IP.
3. UTM parameters are read from the URL and stored in `sessionStorage` for the duration of the session.
4. Events are queued locally and flushed in batches via `navigator.sendBeacon`. Each event carries the device ID, session ID, page, timestamp, and any UTM context.
5. When `linkUser()` is called, the device is associated with a real user identity server-side. All prior anonymous events are attributed to that user retroactively.

## Pricing

One plan: **$49/month per project** — unlimited events, no per-event overages. Every project starts with a free **4-day trial** (no card required).

> **🎉 Free during early access.** While Nohmo is in early access, the full platform is free. Email **webesttechnologies@gmail.com** and we'll unlock your project at no cost.

[See full pricing →](https://www.nohmo.in/pricing)

## License

MIT
