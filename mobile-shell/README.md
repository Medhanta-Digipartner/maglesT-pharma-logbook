# Medhanta phone apps: LEAD Entries and CLEAR Audit

Two thin apps from one shell (Capacitor 8). Each only opens one page of the customer's own Medhanta site; every screen,
rule and signature is the web app's, so a fix on the site reaches the app at once (no store update).

| App | App id | Opens |
|---|---|---|
| LEAD Entries | `com.medhanta.lead.entries` | `https://logbook.<site>/entries` (Logbook, D-109) |
| CLEAR Audit | `com.medhanta.clear.audit` | `https://audit.<site>/field` (CLEAR field mode) |

**First launch** asks the site address (https only, for example `https://plant.example.com`) and keeps it on the
phone; nothing is built in. Later launches open the page directly. **Back** on the page's first screen returns to the
start page: open again or **change the site address**. Sign-in, the session time-out (app lock) and e-signatures are
the site's: LEAD's e-signature window (password again) opens over the page inside the app. The camera is asked once, for
the QR label scan.

## Files
- `www/`: the start page (site address). `www/site.js` holds the address rules (tested: `npm test`).
- `android/`: two product flavours, `lead` and `clear` (`android/app/build.gradle`): app id, name, icon and
  `src/<flavour>/assets/public/flavor.js`. `MainActivity.java`: sign windows, https only, Back to the start page.
- `ios/`: the iPhone project; `node scripts/use-app.mjs lead|clear` makes it one of the two apps.
- `icons/`: the 1024 px app icons.

## Build the Android apps (on the build server)
Needs JDK 21 and the Android SDK (platform 36, build tools 36). The release key and its password stay outside the
repository; the build reads them from the environment (`MEDHANTA_KEYSTORE`, `MEDHANTA_KEYSTORE_PASSWORD`,
`MEDHANTA_KEY_ALIAS`), for example from a root-only file:

```sh
npm ci
npx cap sync android
cd android
set -a; . /path/to/keystore.env; set +a
./gradlew assembleLeadRelease assembleClearRelease
# app/build/outputs/apk/lead/release/app-lead-release.apk, app/build/outputs/apk/clear/release/app-clear-release.apk
```

Keep the same key for every update: Android installs an update only when it is signed with the same key.

## Install on an Android phone (sideload)
1. Copy the APK to the phone (USB, e-mail to yourself, or a shared drive).
2. Open it on the phone. Android asks to allow installing from this source (Files, Chrome or Gmail): allow it once.
3. Install, open the app, type the site address, sign in.
For many phones use the company's device management (MDM / managed Google Play, private app) instead of sideloading.

## Build for iPhone (on a Mac, later)
Needs a Mac with Xcode 16 or newer.
1. `npm ci`
2. `node scripts/use-app.mjs lead` (or `clear`), then `npx cap sync ios`, then `npx cap open ios`.
3. In Xcode, select the App target, Signing & Capabilities: choose your Team.
   - A free Apple ID is enough to run it on your own iPhone (the app works for 7 days, then install again from Xcode).
   - An Apple Developer account (paid, yearly) is needed for TestFlight and for giving it to other people (App Store,
     or Apple Business Manager / MDM as a private app).
4. Choose your iPhone (or a simulator) and Run. For TestFlight: Product > Archive, then Distribute App.
5. For the other app: run `node scripts/use-app.mjs clear`, `npx cap sync ios` again and build again.
Until then, an iPhone can use the page itself: open it in Safari, Share > Add to Home Screen (LEAD's `/entries`
installs as "LEAD Entries").
