# PRIMEFLIP

Static marketplace preview. Google sign-in can be enabled with Firebase Authentication; listings, profiles, and cart data are still temporary browser previews.

## Build

```sh
npm run build
```

The build copies the site and Firebase config to `dist/`. For Cloudflare Pages,
use `npm run build` as the build command and `dist` as the build output directory.

## Enable Google sign-in

Google sign-in uses Firebase Authentication's free Google provider. To activate it:

1. Create a Firebase project and register a Web app in the Firebase console.
2. In **Authentication → Sign-in method**, enable **Google**.
3. Copy the Web app's `apiKey`, `authDomain`, `projectId`, and `appId` into `firebase-config.js`.
4. In **Authentication → Settings → Authorized domains**, add the production hostname. Verify ownership of your custom domain with Google if prompted, and configure the OAuth consent/branding details in Google Cloud.
5. Deploy over HTTPS and test Google sign-in on the production hostname.

For GitHub Pages deployments, add these repository **Variables** (not Secrets):
`FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, and
`FIREBASE_APP_ID`. The deploy workflow creates `firebase-config.js` automatically
from those public Web app values.

The Firebase web config is intended to be visible in the browser; it is not a secret. Do not put service-account keys or other private credentials in this file. Restrict the Firebase API key where appropriate and configure Firebase security rules before adding data storage.

Signing in only authenticates the user. This static preview does not save listings or profiles to a shared database, and the seller PIN flow is not production authentication. A backend must verify Firebase ID tokens before providing protected services.

## Payments

Checkout intentionally remains a non-functional preview and does not collect card details. Real marketplace payments require a payment provider account, server-side order creation and webhook handling, seller onboarding/verification, and payout configuration. Provider test mode may be free, but real transactions and some seller/payout services carry fees; do not enable live payments until those pieces and the business policies are ready.
