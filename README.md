# PrimeFlip

PrimeFlip is a static HTML storefront deployed to GitHub Pages. It is not a
Hydrogen application. The existing page and design are kept in place; Shopify
products, variants, inventory availability, cart totals, and checkout are
loaded from the Shopify Storefront API by `primeflip-shopify.js`.

## Build and tests

```sh
npm run build
npm test
```

GitHub Pages publishes `dist/`. The deployment workflow builds
`shopify-config.js` and `firebase-config.js` from repository **Variables** and
the Storefront token Actions **Secret**. The Storefront token is public and
will be included in the browser bundle; never provide an Admin API token to
the Pages build.

## Connect the Shopify storefront

1. In Shopify Admin, create/enable a storefront app or Headless sales channel
   and generate a **public Storefront API access token**. Give it product-list
   and inventory-read access and permission to create/read carts and checkout.
   Shopify's permission labels can vary by app type; do not use an Admin API
   token for the storefront.
2. Publish products to the sales channel used by the Storefront API. Products
   need variants and prices in Shopify; Shopify remains authoritative for
   product data, availability, cart totals, and checkout.
3. Add these GitHub repository **Variables** for the Pages deployment:
   - `SHOPIFY_STORE_DOMAIN`: `primeflip-15.myshopify.com` (already configured),
     without a scheme or path.
   - `PRIMEFLIP_LISTING_API_URL`: HTTPS origin of the seller API described
     below, for example `https://primeflip-api.example.com`. Leave it blank
     until that API is deployed.
   Add `SHOPIFY_STOREFRONT_ACCESS_TOKEN` under repository **Settings →
   Secrets and variables → Actions → New repository secret**. The Pages
   workflow reads it from `secrets` when it builds. The Storefront token is a
   public browser token and will be included in the deployed JavaScript; using
   an Actions secret keeps it out of repository config and workflow source,
   but does not make the token private after deployment. Never use an Admin
   API token here. The workflow fails before deployment if the store domain or
   Storefront token is missing.
4. Redeploy Pages. Product queries refresh when shoppers return to the page;
   product search, variants, cart quantities, availability, and checkout use
   current Storefront API responses. The cart ID is kept in this browser's
   local storage.

## Shopify payments and order confirmation

PrimeFlip never handles card details or records a payment itself. Customers
are redirected to the cart's Shopify-generated checkout URL; Shopify calculates
the final order amount, processes the payment, and presents its Thank you / Order
status page after a successful purchase. A canceled or failed checkout is
handled by Shopify checkout, and PrimeFlip does not display its own success
receipt because it has no verified order event.

To enable payments, open Shopify Admin → **Settings → Payments**. Activate and
complete setup for Shopify Payments where available, or configure a payment
provider supported by the store. Enable test mode there before test purchases.
Apple Pay, Google Pay, and other accelerated methods are shown by Shopify only
when the store, buyer, device, and region are eligible. No payment credentials
or card fields belong in PrimeFlip configuration.

## Account settings and payment history

The Settings page retains its local appearance and notification preferences
and includes six payment sections. Shopify checkout remains the only payment
processor; PrimeFlip never collects card numbers or CVV. Checkout methods vary
with the store's enabled providers, region, device, and customer eligibility.
The Shopify account link is a provider handoff for eligible saved methods and
customer detail changes; PrimeFlip does not store those credentials.

Purchase, refund, and billing history is fetched from Shopify by the secure API
for the signed-in Firebase account's **verified email only**. Configure
`PRIMEFLIP_LISTING_API_URL` in the Pages deployment and deploy the API service.
Grant its private Shopify Admin API app the `read_orders` scope (plus
`read_all_orders` approval to access orders older than 60 days) and Shopify
protected customer data access required for order and billing-address fields.
The API returns only paid, partially refunded, or refunded orders, with
Shopify-provided payment/refund statuses; it stores no copy of this history.
Without that scope, protected-data approval, verified Firebase email, or a
deployed API, the Settings page reports an unavailable/error state instead of
inventing records.

Seller payout onboarding and payout status remain unavailable because PrimeFlip
does not have an integrated marketplace payout provider. Shopify checkout
does not split marketplace orders or pay independent sellers. The Settings
page does not collect bank, tax, or identity data and does not claim that seller
payouts are supported. Account data export/deletion, two-factor authentication,
session controls, blocking, contact-detail changes, and support/report intake
are also not connected in this static storefront. Admin moderation, listing
approvals, refunds, commissions, announcements, analytics, and role management
require separate server-side authorization and audit logging.

## Seller submissions and secure credentials

GitHub Pages cannot accept uploads or safely call Shopify's Admin API. Seller
submissions therefore use the separate Node service in `api/server.mjs`.
Deploy it to a Node.js 20+ HTTPS host and set its server-side environment
variables from `.env.example`:

- `FIREBASE_PROJECT_ID`: the Firebase project used for PrimeFlip sign-in.
- `SHOPIFY_STORE_DOMAIN`: `primeflip-15.myshopify.com`.
- `SHOPIFY_ADMIN_ACCESS_TOKEN`: a **private Admin API token**, stored only in
  the API host's secret manager; never put it in `shopify-config.js`, GitHub
  Pages variables, or browser code.
- `SHOPIFY_ADMIN_API_VERSION`: supported Shopify Admin GraphQL API version
  (default `2026-10`).
- `SHOPIFY_PUBLICATION_ID`: optional Shopify publication ID for the PrimeFlip
  storefront. If omitted, the API selects a unique Headless publication, or
  falls back to Online Store. Set this when your storefront uses another
  channel or Shopify has multiple matching channels.
- `ALLOWED_ORIGINS`: comma-separated exact HTTPS PrimeFlip website origins.
- `PORT`: supplied by the API host (defaults to `3000`).

Create/install a Shopify custom app with Admin API access for reading and
writing products, uploading files, reading locations and orders, and setting
inventory (typically `read_products`, `write_products`, `write_files`,
`read_locations`, `write_inventory`, `read_publications`, `write_publications`,
and `read_orders`). Request `read_all_orders` access if the account history
should include orders older than Shopify's standard 60-day window. Request
Shopify protected customer data access for the order email and billing-address
fields used by buyer history. Enable at least one active Shopify inventory
location. In Shopify Admin, update the custom app's Admin API scopes under
**Settings → Apps and sales channels → Develop apps → [your app] →
Configuration**; save and reinstall or reauthorize the app, then make sure the
API host has the currently authorized Admin token.
The selected publication must be the channel used by the PrimeFlip Storefront
API.
The service verifies Firebase ID-token signatures, validates listing fields and
image bytes, uploads photos to Shopify, creates the product and priced variant,
sets its inventory to one, activates the product, and publishes it to the
selected storefront channel. It only reports success after Shopify confirms
the product is active and publication succeeds. The Node service must be
redeployed with these permissions for automatic publication to work.

### Deploy the seller service on Render

The storefront is currently on GitHub Pages, which cannot run this private
Node API. The repository includes `render.yaml` to create the service:

1. Sign in to Render and choose **New → Blueprint**. Connect
   `simplyjustjax-lab/PrimeFlip` and deploy the repository's `render.yaml`.
2. When Render prompts for `SHOPIFY_ADMIN_ACCESS_TOKEN`, enter the private
   token for the Shopify app with the scopes above. This goes into Render's
   encrypted environment settings, not GitHub or the browser.
3. Wait until the service is healthy, then open its `/health` URL; it should
   return `{"status":"ok"}`. Copy the service's HTTPS origin, for example
   `https://primeflip-listing-api.onrender.com`.
4. In GitHub, open **PrimeFlip → Settings → Secrets and variables → Actions →
   Variables** and create `PRIMEFLIP_LISTING_API_URL` with that HTTPS origin
   only (no `/health` or `/api/listings` path).
5. Rerun **Deploy PrimeFlip to GitHub Pages**. The Sell form will then connect
   to the API and submit authenticated listings for automatic publication.

The free Render plan may spin down when idle, so the first listing request
after a quiet period can take longer. If your Headless publication does not
appear under that name in Shopify, set `SHOPIFY_PUBLICATION_ID` in the Render
service environment to the correct publication ID and redeploy the service.

Set up Firebase Authentication for the website before sellers submit:

1. Create a Firebase project and Web app. Enable at least one sign-in provider
   (for example Google or email/password) under **Authentication → Sign-in
   method**.
2. Add the deployed PrimeFlip hostname to **Authentication → Settings →
   Authorized domains**.
3. For GitHub Pages sign-in, add repository **Variables**
   `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, and
   `FIREBASE_APP_ID`.
4. Set the same `FIREBASE_PROJECT_ID` in the seller API environment and set
   `ALLOWED_ORIGINS` to the exact deployed website origin.

For local API development, copy `.env.example` to `.env`, fill in credentials
locally, and run:

```sh
npm run start:api
```

The `.env` file is ignored by Git. Never commit credentials or paste the Admin
token into a browser setting.

## Scope and live-store status

The storefront connection has passed the deployment workflow's real
Storefront API check. Seller submissions remain unavailable until the Node
service is deployed and `PRIMEFLIP_LISTING_API_URL` is configured; GitHub
Pages does not deploy this API service.
The seller workflow creates single-store Shopify products; it does not
calculate marketplace commissions, split orders, or pay independent sellers.
