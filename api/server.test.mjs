import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createListingServer,
  HttpError,
  selectStorefrontPublication,
  shopifyRequest,
  validateListingInput,
  verifyFirebaseIdToken,
} from "./server.mjs";

function listing(overrides = {}) {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  return {
    title: "Used hiking boots",
    description: "A clean pair of gently used hiking boots.",
    sellerName: "PrimeFlip seller",
    price: "49.95",
    category: "Mens",
    itemType: "Shoes",
    imageDataUrl: `data:image/jpeg;base64,${image}`,
    ...overrides,
  };
}

test("settings exposes six safe and interactive payment sections", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const shopifyScript = readFileSync(new URL("../primeflip-shopify.js", import.meta.url), "utf8");
  const sectionIds = [
    "paymentMethodsTitle",
    "billingInformationTitle",
    "transactionHistoryTitle",
    "refundHistoryTitle",
    "sellerPayoutInformationTitle",
    "payoutStatusTitle",
  ];
  for (const id of sectionIds) assert.match(html, new RegExp(`aria-labelledby="${id}"`));
  for (const id of ["billingInformation", "transactionHistory", "refundHistory", "payoutStatus"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /onclick="startSecureCheckout\(\)"/);
  assert.match(html, /onclick="loadPaymentSettings\(\)"/);
  assert.match(html, /onclick="loadMorePaymentHistory\(\)"/);
  assert.match(html, /no marketplace payout provider is integrated/);
  assert.match(shopifyScript, /settings:\s*"settingsPage"/);
  const settings = html.slice(html.indexOf('<section class="settings-page"'), html.indexOf("</main>"));
  assert.doesNotMatch(settings, /name=["'](?:cardNumber|cvv|bankAccount|routingNumber)|autocomplete=["']cc-(?:number|csc)/i);
});

test("validates and normalizes a Shopify listing", () => {
  const result = validateListingInput(listing());
  assert.equal(result.title, "Used hiking boots");
  assert.equal(result.price, "49.95");
  assert.equal(result.image.mimeType, "image/jpeg");
  assert.equal(result.image.bytes.length, 4);
});

test("rejects invalid listing fields and unsafe image formats", () => {
  for (const invalid of [
    listing({ title: "a" }),
    listing({ description: "" }),
    listing({ price: "-1" }),
    listing({ price: "1.999" }),
    listing({ category: "Unknown" }),
    listing({ itemType: "Unknown" }),
    listing({ imageDataUrl: "data:image/svg+xml;base64,PHN2Zz4=" }),
    listing({ imageDataUrl: `data:image/png;base64,${Buffer.from("not png").toString("base64")}` }),
  ]) {
    assert.throws(() => validateListingInput(invalid), HttpError);
  }
});

test("selects the storefront publication for automatic listing publication", () => {
  const publications = [
    { id: "gid://shopify/Publication/1", name: "Online Store" },
    { id: "gid://shopify/Publication/2", name: "Headless" },
  ];
  assert.equal(selectStorefrontPublication(publications).id, publications[1].id);
  assert.equal(selectStorefrontPublication(publications, publications[0].id).id, publications[0].id);
  assert.throws(() => selectStorefrontPublication([], "gid://shopify/Publication/9"), HttpError);
  assert.throws(() => selectStorefrontPublication([{ id: "1", name: "Shop" }]), HttpError);
});

test("rejects a Firebase token whose audience does not match the project", async () => {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "not-needed" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    aud: "another-project",
    iss: "https://securetoken.google.com/primeflip",
    sub: "seller-123",
    exp: 2_000_000_000,
    iat: 1_900_000_000,
    auth_time: 1_900_000_000,
  })).toString("base64url");
  await assert.rejects(
    verifyFirebaseIdToken(`${header}.${claims}.signature`, "primeflip", 1_950_000_000),
    (error) => error instanceof HttpError && error.status === 401,
  );
});

test("verifies the Firebase ID token signature, issuer, and project", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const projectId = "primeflip-project";
  const now = 1_950_000_000;
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: "seller-123",
    email: "seller@example.com",
    email_verified: true,
    exp: now + 3600,
    iat: now - 60,
    auth_time: now - 60,
  })).toString("base64url");
  const signingInput = `${header}.${claims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey).toString("base64url");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    "test-key": publicKey.export({ type: "spki", format: "pem" }),
  }), {
    status: 200,
    headers: { "Cache-Control": "public, max-age=3600" },
  });
  try {
    const result = await verifyFirebaseIdToken(`${signingInput}.${signature}`, projectId, now);
    assert.deepEqual(result, { uid: "seller-123", email: "seller@example.com", emailVerified: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("serves only the verified buyer's real Shopify purchase and refund history", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const projectId = "primeflip-payments-project";
  const previousEnvironment = {
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    SHOPIFY_STORE_DOMAIN: process.env.SHOPIFY_STORE_DOMAIN,
    SHOPIFY_ADMIN_ACCESS_TOKEN: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
  };
  process.env.FIREBASE_PROJECT_ID = projectId;
  process.env.SHOPIFY_STORE_DOMAIN = "primeflip-15.myshopify.com";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "private-payments-test-token";
  const createToken = (emailVerified, kid = "payments-test-key") => {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: "buyer-123",
      email: "buyer@example.com",
      email_verified: emailVerified,
      exp: now + 3600,
      iat: now,
      auth_time: now,
    })).toString("base64url");
    const signingInput = `${header}.${claims}`;
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    return `${signingInput}.${signer.sign(privateKey).toString("base64url")}`;
  };
  const originalFetch = globalThis.fetch;
  let shopifyRequests = 0;
  let shopifyVariables;
  globalThis.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    if (requestUrl.includes("securetoken@system.gserviceaccount.com")) {
      return new Response(JSON.stringify({
        "payments-test-key": publicKey.export({ type: "spki", format: "pem" }),
      }), { status: 200, headers: { "Cache-Control": "public, max-age=3600" } });
    }
    if (requestUrl.includes("/admin/api/")) {
      shopifyRequests += 1;
      shopifyVariables = JSON.parse(options.body).variables;
      if (shopifyVariables.after) {
        return new Response(JSON.stringify({
          data: {
            shop: { currencyCode: "USD" },
            orders: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        }));
      }
      return new Response(JSON.stringify({
        data: {
          shop: { currencyCode: "USD" },
          orders: {
            edges: [{
              cursor: "order-cursor",
              node: {
                id: "gid://shopify/Order/1",
                name: "#1001",
                createdAt: "2026-12-01T10:00:00Z",
                displayFinancialStatus: "PARTIALLY_REFUNDED",
                currentTotalPriceSet: { shopMoney: { amount: "42.50", currencyCode: "USD" } },
                billingAddress: { name: "Buyer", address1: "1 Main St", address2: null, city: "Town", provinceCode: "CA", zip: "90000", countryCodeV2: "US" },
                lineItems: { nodes: [{ title: "Used hiking boots", quantity: 1 }] },
                refunds: [{
                  id: "gid://shopify/Refund/1",
                  createdAt: "2026-12-02T10:00:00Z",
                  totalRefundedSet: { shopMoney: { amount: "7.50", currencyCode: "USD" } },
                  transactions: [{ status: "SUCCESS", kind: "REFUND" }],
                }],
              },
            }, {
              cursor: "pending-cursor",
              node: { id: "pending-order", displayFinancialStatus: "PENDING", refunds: [] },
            }],
            pageInfo: { hasNextPage: true, endCursor: "order-cursor" },
          },
        },
      }));
    }
    throw new Error(`Unexpected mocked request: ${requestUrl}`);
  };
  await assert.rejects(
    verifyFirebaseIdToken(createToken(true, "payments-cache-reset"), projectId),
    (error) => error instanceof HttpError && error.status === 401,
  );
  const server = createListingServer({ origins: new Set(["https://primeflip.example"]) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const endpoint = `http://127.0.0.1:${address.port}/api/payments`;
    const denied = await fetch(endpoint, {
      headers: { Origin: "https://primeflip.example", Authorization: `Bearer ${createToken(false)}` },
    });
    assert.equal(denied.status, 403);
    assert.equal(shopifyRequests, 0);

    const response = await fetch(endpoint, {
      headers: { Origin: "https://primeflip.example", Authorization: `Bearer ${createToken(true)}` },
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.orders.length, 1);
    assert.equal(result.orders[0].orderNumber, "#1001");
    assert.equal(result.orders[0].amount, "42.50");
    assert.equal(result.orders[0].items[0].title, "Used hiking boots");
    assert.equal(result.refunds[0].amount, "7.50");
    assert.equal(result.refunds[0].status, "completed");
    assert.deepEqual(result.latestBillingAddress, {
      name: "Buyer", address1: "1 Main St", address2: null, city: "Town",
      provinceCode: "CA", zip: "90000", countryCodeV2: "US",
    });
    assert.equal(result.hasNextPage, true);
    assert.equal(result.nextCursor, "order-cursor");
    assert.equal(shopifyVariables.query, 'email:"buyer@example.com"');
    assert.equal(shopifyVariables.after, null);
    assert.doesNotMatch(JSON.stringify(result), /private-payments-test-token|cardNumber|cvv/i);

    const nextPage = await fetch(`${endpoint}?after=order-cursor`, {
      headers: { Origin: "https://primeflip.example", Authorization: `Bearer ${createToken(true)}` },
    });
    assert.equal(nextPage.status, 200);
    const nextPageResult = await nextPage.json();
    assert.deepEqual(nextPageResult.orders, []);
    assert.equal(nextPageResult.hasNextPage, false);
    assert.equal(shopifyVariables.after, "order-cursor");

    const invalidCursor = await fetch(`${endpoint}?after=unsafe%20cursor`, {
      headers: { Origin: "https://primeflip.example", Authorization: `Bearer ${createToken(true)}` },
    });
    assert.equal(invalidCursor.status, 400);
    const writeAttempt = await fetch(endpoint, {
      method: "POST",
      headers: { Origin: "https://primeflip.example", Authorization: `Bearer ${createToken(true)}` },
    });
    assert.equal(writeAttempt.status, 405);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("preserves Shopify GraphQL error code and message without logging credentials", async () => {
  const previousEnvironment = {
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    SHOPIFY_STORE_DOMAIN: process.env.SHOPIFY_STORE_DOMAIN,
    SHOPIFY_ADMIN_ACCESS_TOKEN: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
  };
  process.env.FIREBASE_PROJECT_ID = "primeflip-error-test";
  process.env.SHOPIFY_STORE_DOMAIN = "primeflip-15.myshopify.com";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "private-test-token";
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const logEntries = [];
  let requestUrl = "";
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestOptions = options;
    return new Response(JSON.stringify({
      errors: [{
        message: "Access denied for stagedUploadsCreate. Required access: write_files.",
        extensions: { code: "ACCESS_DENIED" },
      }],
    }), {
      status: 200,
      headers: { "x-request-id": "shopify-request-123" },
    });
  };
  console.error = (...values) => logEntries.push(values);
  try {
    await assert.rejects(
      shopifyRequest("mutation PrimeFlipStageImage { stagedUploadsCreate(input: []) { userErrors { message } } }", {}),
      (error) => error instanceof HttpError &&
        error.status === 502 &&
        error.code === "ACCESS_DENIED" &&
        error.message.includes("Access denied for stagedUploadsCreate. Required access: write_files."),
    );
    assert.equal(requestUrl, "https://primeflip-15.myshopify.com/admin/api/2026-10/graphql.json");
    assert.equal(requestOptions.headers["X-Shopify-Access-Token"], "private-test-token");
    assert.match(JSON.stringify(logEntries), /shopify-request-123/);
    assert.match(JSON.stringify(logEntries), /ACCESS_DENIED/);
    assert.doesNotMatch(JSON.stringify(logEntries), /private-test-token/);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("publishes a validated seller listing to the storefront before confirming success", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const projectId = "primeflip-publishing-project";
  const previousEnvironment = {
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    SHOPIFY_STORE_DOMAIN: process.env.SHOPIFY_STORE_DOMAIN,
    SHOPIFY_ADMIN_ACCESS_TOKEN: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
  };
  process.env.FIREBASE_PROJECT_ID = projectId;
  process.env.SHOPIFY_STORE_DOMAIN = "primeflip-15.myshopify.com";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "test-admin-token";
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "auto-publish-key" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: "seller-publish-123",
    exp: now + 3600,
    iat: now,
    auth_time: now,
  })).toString("base64url");
  const signingInput = `${header}.${claims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const token = `${signingInput}.${signer.sign(privateKey).toString("base64url")}`;
  const originalFetch = globalThis.fetch;
  const operations = [];
  let uploadedImage;
  let rejectProductCreation = false;
  globalThis.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.startsWith("http://127.0.0.1:")) return originalFetch(url, options);
    if (requestUrl.includes("securetoken@system.gserviceaccount.com")) {
      return new Response(JSON.stringify({
        "auto-publish-key": publicKey.export({ type: "spki", format: "pem" }),
      }), { status: 200, headers: { "Cache-Control": "public, max-age=0" } });
    }
    if (requestUrl.includes("/admin/api/")) {
      const { query } = JSON.parse(options.body);
      if (query.includes("PrimeFlipLocation")) {
        return new Response(JSON.stringify({ data: { locations: { nodes: [{ id: "gid://shopify/Location/1", isActive: true }] } } }));
      }
      if (query.includes("PrimeFlipPublications")) {
        return new Response(JSON.stringify({ data: { publications: { nodes: [{ id: "gid://shopify/Publication/1", name: "Headless" }] } } }));
      }
      operations.push(query.match(/PrimeFlip\w+/)?.[0]);
      if (query.includes("PrimeFlipStageImage")) {
        return new Response(JSON.stringify({ data: { stagedUploadsCreate: {
          stagedTargets: [{
            url: "https://uploads.example.test/stage",
            resourceUrl: "https://cdn.shopify.com/test.jpg",
            parameters: [{ name: "key", value: "staged-key" }],
          }],
          userErrors: [],
        } } }));
      }
      if (query.includes("PrimeFlipCreateProduct")) {
        if (rejectProductCreation) {
          return new Response(JSON.stringify({ data: { productCreate: {
            product: null,
            userErrors: [{ code: "PRODUCT_INPUT_INVALID", field: ["title"], message: "Shopify rejected this product title." }],
          } } }));
        }
        return new Response(JSON.stringify({ data: { productCreate: {
          product: { id: "gid://shopify/Product/1", title: "Used hiking boots", status: "DRAFT", variants: { nodes: [{ id: "gid://shopify/ProductVariant/1", inventoryItem: { id: "gid://shopify/InventoryItem/1" } }] } },
          userErrors: [],
        } } }));
      }
      if (query.includes("PrimeFlipSetVariant")) {
        return new Response(JSON.stringify({ data: { productVariantsBulkUpdate: {
          productVariants: [{ id: "gid://shopify/ProductVariant/1", inventoryItem: { id: "gid://shopify/InventoryItem/1" } }],
          userErrors: [],
        } } }));
      }
      if (query.includes("PrimeFlipSetInventory")) {
        return new Response(JSON.stringify({ data: { inventorySetQuantities: { userErrors: [] } } }));
      }
      if (query.includes("PrimeFlipActivateListing")) {
        return new Response(JSON.stringify({ data: { productUpdate: {
          product: { id: "gid://shopify/Product/1", status: "ACTIVE" },
          userErrors: [],
        } } }));
      }
      if (query.includes("PrimeFlipPublishListing")) {
        return new Response(JSON.stringify({ data: { publishablePublish: {
          publishable: { availablePublicationsCount: 1, resourcePublicationsCount: 1 },
          userErrors: [],
        } } }));
      }
      throw new Error("Unexpected Shopify Admin API operation.");
    }
    if (requestUrl.startsWith("https://uploads.example.test/")) {
      assert.equal(options.method, "POST");
      const file = options.body.get("file");
      uploadedImage = {
        key: options.body.get("key"),
        type: file.type,
        name: file.name,
        bytes: Buffer.from(await file.arrayBuffer()),
      };
      return new Response("", { status: 200 });
    }
    throw new Error(`Unexpected mocked request: ${requestUrl}`);
  };

  const cacheInvalidationHeader = Buffer.from(JSON.stringify({ alg: "RS256", kid: "expire-cached-test-key" })).toString("base64url");
  await assert.rejects(
    verifyFirebaseIdToken(`${cacheInvalidationHeader}.${claims}.${token.split(".")[2]}`, projectId, now),
    (error) => error instanceof HttpError && error.status === 401,
  );
  const server = createListingServer({ origins: new Set(["https://primeflip.example"]) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    rejectProductCreation = true;
    const failedResponse = await fetch(`http://127.0.0.1:${address.port}/api/listings`, {
      method: "POST",
      headers: {
        Origin: "https://primeflip.example",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(listing()),
    });
    const failure = await failedResponse.json();
    assert.equal(failedResponse.status, 502);
    assert.equal(failure.code, "PRODUCT_INPUT_INVALID");
    assert.match(failure.error, /PrimeFlipCreateProduct rejected the request/);
    assert.match(failure.error, /Shopify rejected this product title/);

    rejectProductCreation = false;
    operations.length = 0;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/listings`, {
      method: "POST",
      headers: {
        Origin: "https://primeflip.example",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(listing()),
    });
    assert.equal(response.status, 201);
    const payload = await response.json();
    assert.equal(payload.listing.status, "ACTIVE");
    assert.equal(uploadedImage.key, "staged-key");
    assert.equal(uploadedImage.type, "image/jpeg");
    assert.match(uploadedImage.name, /^primeflip-\d+\.jpg$/);
    assert.deepEqual(uploadedImage.bytes, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.deepEqual(operations, [
      "PrimeFlipStageImage",
      "PrimeFlipCreateProduct",
      "PrimeFlipSetVariant",
      "PrimeFlipSetInventory",
      "PrimeFlipActivateListing",
      "PrimeFlipPublishListing",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("rejects seller API requests from unconfigured website origins", async () => {
  const server = createListingServer({ origins: new Set(["https://primeflip.example"]) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/listings`, {
      headers: { Origin: "https://not-primeflip.example" },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("reports the seller API ready only when required configuration is present", async () => {
  const keys = ["FIREBASE_PROJECT_ID", "SHOPIFY_STORE_DOMAIN", "SHOPIFY_ADMIN_ACCESS_TOKEN"];
  const previousEnvironment = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.FIREBASE_PROJECT_ID = "primeflip-health-project";
  process.env.SHOPIFY_STORE_DOMAIN = "primeflip-15.myshopify.com";
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = "test-admin-token";
  const server = createListingServer({ origins: new Set(["https://primeflip.example"]) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok" });
  } finally {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
