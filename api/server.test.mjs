import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { createListingServer, HttpError, validateListingInput, verifyFirebaseIdToken } from "./server.mjs";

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
    assert.deepEqual(result, { uid: "seller-123" });
  } finally {
    globalThis.fetch = originalFetch;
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
