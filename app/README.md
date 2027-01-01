# token-ninja app

Expo (React Native + TypeScript) client for token-ninja. One codebase targets iPhone now, and
the same iOS build runs on Apple Silicon Macs. Android and web can be added later from this code.

## Run it

Start the API first (see `../api/README.md`), then:

```bash
cd app
cp .env.example .env     # set EXPO_PUBLIC_API_URL if the API is not on localhost:8000
npm install
npm run ios              # opens the app in Expo Go in the iOS Simulator (quick dev loop)
# or: npx expo start, then scan the QR code with Expo Go on your iPhone
```

**Xcode 27:** the Simulator app is now called Device Hub, and the Expo CLI can't find it, so
`npm run ios` and `npx expo run:ios` fail with "Can't determine id of Simulator app". Boot a
simulator yourself and build the standalone app instead:

```bash
xcrun simctl boot "iPhone 18 Pro"     # any simulator name from: xcrun simctl list devices
open -a "Device Hub"                 # optional, to see it
npm run ios:sim                      # builds a Release app, installs and launches it (5-10 min first time)
```

On a physical iPhone, `localhost` points at the phone, so set `EXPO_PUBLIC_API_URL` to your
computer's LAN address, for example `http://192.168.1.20:8000`. Add that origin to the API's
`TOKEN_NINJA_CORS_ORIGINS` only if you also run the app in a browser.

## Themes

The app has light and dark themes (`src/theme.tsx`). It follows the device setting until the
user picks System, Light or Dark at the top of the screen, and remembers that choice with
AsyncStorage. Components get colors from `useTheme()` and build styles with
`useThemedStyles(makeStyles)`, so add new colors to both palettes there instead of hard-coding
them.

## Wallet

`src/walletContext.tsx` holds the user's wallet: one account on the API, its balance and its
history. "Create wallet" makes the account and saves its id with AsyncStorage, so the same wallet
opens on the next launch. Once there is a wallet, each quote gets a Buy or Spend button that posts
to the ledger. Every buy or spend sends a fresh `Idempotency-Key`, so the client can safely
resend it after a dropped connection without charging twice. "Download CSV" under History saves
every transaction, with the balance after each, from the API's `ledger.csv` endpoint.

History can show only what was bought or only what was spent (`src/useFilteredHistory.ts`). The API
does the filtering, so older entries that aren't loaded yet are found too. The CSV always has
everything.

"Where your tokens went" (`src/Spending.tsx`) shows the tokens spent at each vendor over the last 7,
30 or 90 days. It counts manual spends and SWP runs, and reloads whenever the ledger gets a new
entry.

There is no sign-in yet, so the saved account id is the only thing that grants access to the
wallet. If the API no longer knows that id (for example, a fresh local database), the app forgets
it and offers to create a new wallet.

## API types

`src/api/schema.ts` is generated from the API's OpenAPI spec, so the app's request and response
types always match the backend. After changing the API, regenerate it (no running server
needed, the spec is built from the code):

```bash
npm run gen:api
```

CI regenerates it too and fails if the committed file is out of date.

## Checks

```bash
npm run typecheck
npm test            # unit tests for the wallet and plan state (node --test)
```

## End-to-end tests

Both suites expect the API on `localhost:8000`. Start it with SQLite (no Postgres needed):

```bash
../scripts/start-api-for-e2e.sh
```

**Web / Mac (Playwright):** builds the web app, serves it on port 8081, and runs `e2e/web`.

```bash
npx playwright install webkit
npm run test:web -- --project=webkit    # or chromium, firefox
```

**iOS (Maestro):** needs a Mac with Xcode and [Maestro](https://maestro.mobile.dev) installed.
The flow drives the standalone app (`com.rachitp.tokenninja`), not Expo Go, so build it first:

```bash
xcrun simctl boot "iPhone 18 Pro"
npm run ios:sim      # build, install and launch in the booted simulator
npm run test:ios     # runs e2e/ios
```

Both suites check the same behaviour, so a change to one should usually be mirrored in the other.
UI elements are found by `testID`, which becomes `data-testid` on web and an accessibility id on iOS.
