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

To enable Facebook, create a Meta app with Facebook Login, then enable the
**Facebook** provider under Firebase **Authentication → Sign-in method** and
enter the Meta App ID and App Secret in Firebase. Add the Firebase OAuth
redirect URI (`https://<project-id>.firebaseapp.com/__/auth/handler`) to the
Meta app's valid OAuth redirect URIs, and add the production site domain to
Firebase's authorized domains. Keep the Meta App Secret in Firebase only; do
not add it to this repository or the client config.

The sign-in dialog also includes Apple, Microsoft, Yahoo, GitHub, X/Twitter,
email/password, and phone/SMS. Each provider must be enabled and configured in
Firebase **Authentication → Sign-in method** before it will work. OAuth
providers may require a developer app and their Firebase callback URL to be
registered with that provider. Email/password requires enabling that provider;
phone requires enabling Phone, configuring authorized domains and SMS regions,
and may incur SMS charges. Do not put third-party OAuth client secrets in this
repository. Test each provider in Firebase before announcing it as available.

For GitHub Pages deployments, add these repository **Variables** (not Secrets):
`FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, and
`FIREBASE_APP_ID`. The deploy workflow creates `firebase-config.js` automatically
from those public Web app values.

The Firebase web config is intended to be visible in the browser; it is not a secret. Do not put service-account keys or other private credentials in this file. Restrict the Firebase API key where appropriate and configure Firebase security rules before adding data storage.

Signing in only authenticates the user. This static preview does not save listings or profiles to a shared database, and the seller PIN flow is not production authentication. A backend must verify Firebase ID tokens before providing protected services.

## Payments

Checkout redirects customers to your Shopify-hosted checkout. To enable it:

1. In Shopify Admin, add the products and variants that PrimeFlip should sell.
2. Create a Shopify app with Storefront API access, enable the cart/storefront permissions required to create carts, and copy its **public Storefront API access token**.
3. Add repository **Variables** `SHOPIFY_STORE_DOMAIN` (for example, `your-store.myshopify.com`) and `SHOPIFY_STOREFRONT_ACCESS_TOKEN`. Never use an Admin API access token here.
4. For each PrimeFlip listing, set the matching Shopify variant ID. Shopify's product data, price, inventory, and checkout are authoritative; the price shown in the preview listing is not used to charge customers.
5. Redeploy and test with Shopify's test payment mode before accepting live payments.

The Storefront API token is public and is delivered to the browser. Restrict its permissions to what the storefront needs. This integration is for one Shopify store; it does not split proceeds between independent marketplace sellers or create seller payouts. Shopify checkout collects payment details on Shopify, not PrimeFlip.
