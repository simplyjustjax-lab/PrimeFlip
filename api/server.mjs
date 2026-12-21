import { createServer } from "node:http";
import { createVerify } from "node:crypto";
import { pathToFileURL } from "node:url";

const BODY_LIMIT = 12 * 1024 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const SHOPIFY_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || "2026-10";
const SHOPIFY_PUBLICATION_ID = process.env.SHOPIFY_PUBLICATION_ID?.trim() || "";
const ALLOWED_CATEGORIES = new Set(["Mens", "Womens", "Kids", "Teens"]);
const ALLOWED_ITEM_TYPES = new Set([
  "Electronics",
  "Shorts",
  "Jeans",
  "Shoes",
  "Shirts",
  "Accessories",
  "Other",
]);
const IMAGE_TYPES = {
  "image/jpeg": { extension: ".jpg", magic: (bytes) => bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9 },
  "image/png": { extension: ".png", magic: (bytes) =>
    bytes.length >= 33 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.toString("ascii", 12, 16) === "IHDR" &&
    bytes.subarray(-12).equals(Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130])) },
  "image/webp": { extension: ".webp", magic: (bytes) =>
    bytes.length >= 20 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) + 8 === bytes.length &&
    bytes.toString("ascii", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("ascii", 12, 16)) },
};

let signingKeys = null;
let signingKeysExpiresAt = 0;

export class HttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function boundedText(value, field, maxLength, required = true) {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return "";
    throw new HttpError(400, `${field} is required.`);
  }
  const text = value.trim();
  if ((!text && required) || text.length > maxLength) {
    throw new HttpError(400, `${field} must be ${required ? "non-empty and " : ""}at most ${maxLength} characters.`);
  }
  return text;
}

export function validateListingInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "A listing object is required.");
  }
  const title = boundedText(input.title, "Title", 70);
  if (title.length < 3) throw new HttpError(400, "Title must be at least 3 characters.");
  const description = boundedText(input.description, "Description", 2000);
  if (description.length < 5) throw new HttpError(400, "Description must be at least 5 characters.");
  const sellerName = boundedText(input.sellerName, "Seller name", 60);
  const category = boundedText(input.category, "Category", 20);
  const itemType = boundedText(input.itemType, "Item type", 30);
  if (!ALLOWED_CATEGORIES.has(category)) throw new HttpError(400, "Choose a valid product category.");
  if (!ALLOWED_ITEM_TYPES.has(itemType)) throw new HttpError(400, "Choose a valid item type.");
  if (typeof input.price !== "string" && typeof input.price !== "number") {
    throw new HttpError(400, "A valid price is required.");
  }
  const priceText = String(input.price).trim();
  if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(priceText)) {
    throw new HttpError(400, "Price must be a positive amount with no more than two decimal places.");
  }
  const price = Number(priceText);
  if (!Number.isFinite(price) || price <= 0 || price > 999999.99) {
    throw new HttpError(400, "Price must be between 0.01 and 999,999.99.");
  }
  const image = decodeImage(input.imageDataUrl);
  return { title, description, sellerName, category, itemType, price: price.toFixed(2), image };
}

function decodeImage(dataUrl) {
  if (typeof dataUrl !== "string") throw new HttpError(400, "A product photo is required.");
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) throw new HttpError(400, "Upload a valid JPEG, PNG, or WebP product photo.");
  const [, mimeType, encoded] = match;
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > IMAGE_LIMIT) throw new HttpError(400, "Product photos must be smaller than 8 MB.");
  const type = IMAGE_TYPES[mimeType];
  if (!type.magic(bytes)) throw new HttpError(400, "The uploaded photo contents do not match its image format.");
  return { bytes, mimeType, filename: `primeflip-${Date.now()}${type.extension}` };
}

function config() {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const storeDomain = process.env.SHOPIFY_STORE_DOMAIN?.trim().toLowerCase();
  const adminToken = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN?.trim();
  if (!projectId || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(storeDomain || "") || !adminToken) {
    throw new HttpError(503, "The secure listing service is not configured.");
  }
  if (!/^20\d{2}-(01|04|07|10)$/.test(SHOPIFY_VERSION)) {
    throw new HttpError(503, "The configured Shopify Admin API version is invalid.");
  }
  return { projectId, storeDomain, adminToken };
}

function decodeJwtPart(part) {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw new HttpError(401, "Sign in again to continue.");
  }
}

async function getFirebaseSigningKeys() {
  if (signingKeys && Date.now() < signingKeysExpiresAt) return signingKeys;
  const response = await fetch("https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com");
  if (!response.ok) throw new HttpError(503, "Sign-in verification is temporarily unavailable.");
  const keys = await response.json();
  const maxAge = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] || 300);
  signingKeys = keys;
  signingKeysExpiresAt = Date.now() + Math.min(maxAge, 21600) * 1000;
  return keys;
}

export async function verifyFirebaseIdToken(token, projectId, now = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 8192) throw new HttpError(401, "Sign in to continue.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(401, "Sign in again to continue.");
  const header = decodeJwtPart(parts[0]);
  const claims = decodeJwtPart(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new HttpError(401, "Sign in again to continue.");
  const issuer = `https://securetoken.google.com/${projectId}`;
  if (claims.aud !== projectId || claims.iss !== issuer ||
      typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128 ||
      !Number.isInteger(claims.exp) || claims.exp <= now ||
      !Number.isInteger(claims.iat) || claims.iat > now + 60 ||
      !Number.isInteger(claims.auth_time) || claims.auth_time > now + 60) {
    throw new HttpError(401, "Your sign-in is invalid or expired. Sign in again.");
  }
  const keys = await getFirebaseSigningKeys();
  const certificate = keys[header.kid];
  if (!certificate) {
    signingKeysExpiresAt = 0;
    throw new HttpError(401, "Your sign-in could not be verified. Sign in again.");
  }
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  if (!verifier.verify(certificate, Buffer.from(parts[2], "base64url"))) {
    throw new HttpError(401, "Your sign-in could not be verified. Sign in again.");
  }
  return {
    uid: claims.sub,
    email: typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "",
    emailVerified: claims.email_verified === true,
  };
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > BODY_LIMIT) throw new HttpError(413, "The listing request is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The listing request is not valid JSON.");
  }
}

function shopifyOperationName(query) {
  return query.match(/\b(?:query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/)?.[1] || "ShopifyAdminAPI";
}

function normalizedShopifyErrors(errors) {
  return errors.map((error) => {
    const candidateCode = error?.extensions?.code || error?.code;
    const code = typeof candidateCode === "string" && /^[A-Z0-9_]+$/.test(candidateCode)
      ? candidateCode
      : "SHOPIFY_ERROR";
    return {
      code,
      message: typeof error?.message === "string" ? error.message : "Shopify returned an error without a message.",
    };
  });
}

function throwShopifyUserErrors(operation, errors) {
  if (!Array.isArray(errors) || !errors.length) return;
  const details = normalizedShopifyErrors(errors);
  console.error("Shopify Admin API mutation was rejected.", { operation, errors: details });
  const first = details[0];
  throw new HttpError(502, `Shopify ${operation} rejected the request (${first.code}): ${first.message}`, first.code);
}

export async function shopifyRequest(query, variables) {
  const { storeDomain, adminToken } = config();
  const operation = shopifyOperationName(query);
  let response;
  try {
    response = await fetch(`https://${storeDomain}/admin/api/${SHOPIFY_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": adminToken,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (error) {
    const code = error?.cause?.code || "NETWORK_ERROR";
    const message = error instanceof Error ? error.message : "Shopify request failed.";
    console.error("Shopify Admin API transport failed.", { operation, code, message });
    throw new HttpError(502, `Shopify ${operation} failed (${code}): ${message}`, code);
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.errors?.length || !payload?.data) {
    const errors = normalizedShopifyErrors(Array.isArray(payload?.errors) ? payload.errors : []);
    const first = errors[0];
    const code = first?.code || (response.ok ? "INVALID_RESPONSE" : `HTTP_${response.status}`);
    const message = first?.message || (response.ok
      ? "Shopify returned no GraphQL data."
      : `Shopify returned HTTP ${response.status}.`);
    console.error("Shopify Admin API request failed.", {
      operation,
      status: response.status,
      requestId: response.headers.get("x-request-id") || "",
      errors,
    });
    throw new HttpError(502, `Shopify ${operation} failed (${code}): ${message}`, code);
  }
  return payload.data;
}

async function uploadProductImage(image, title) {
  const data = await shopifyRequest(
    `mutation PrimeFlipStageImage($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { field message }
      }
    }`,
    {
      input: [{
        resource: "IMAGE",
        filename: image.filename,
        mimeType: image.mimeType,
        httpMethod: "POST",
        fileSize: String(image.bytes.length),
      }],
    },
  );
  const result = data.stagedUploadsCreate;
  throwShopifyUserErrors("PrimeFlipStageImage", result.userErrors);
  if (!result.stagedTargets?.[0]) {
    console.error("Shopify staged image upload returned no target.", { operation: "PrimeFlipStageImage" });
    throw new HttpError(502, "Shopify did not return a product photo upload target.", "SHOPIFY_STAGED_UPLOAD_NO_TARGET");
  }
  const target = result.stagedTargets[0];
  const uploadUrl = new URL(target.url);
  if (uploadUrl.protocol !== "https:" || !Array.isArray(target.parameters) || !target.resourceUrl) {
    throw new HttpError(502, "Shopify returned an invalid image upload target.", "SHOPIFY_STAGED_UPLOAD_INVALID_TARGET");
  }
  const form = new FormData();
  for (const parameter of target.parameters) form.append(parameter.name, parameter.value);
  form.append("file", new Blob([image.bytes], { type: image.mimeType }), image.filename);
  let uploaded;
  try {
    uploaded = await fetch(uploadUrl, { method: "POST", body: form });
  } catch (error) {
    const code = error?.cause?.code || "NETWORK_ERROR";
    console.error("Shopify staged image upload transport failed.", { operation: "PrimeFlipStageImageUpload", code });
    throw new HttpError(502, `Shopify image upload failed (${code}).`, code);
  }
  if (!uploaded.ok) {
    const code = `IMAGE_UPLOAD_HTTP_${uploaded.status}`;
    console.error("Shopify staged image upload failed.", {
      operation: "PrimeFlipStageImageUpload",
      status: uploaded.status,
      requestId: uploaded.headers.get("x-request-id") || "",
    });
    throw new HttpError(502, `Shopify image upload failed (${code}).`, code);
  }
  return { originalSource: target.resourceUrl, mediaContentType: "IMAGE", alt: title };
}

async function findActiveLocation() {
  const data = await shopifyRequest(
    `query PrimeFlipLocation { locations(first: 50) { nodes { id isActive } } }`,
    {},
  );
  const location = data.locations.nodes.find((item) => item.isActive);
  if (!location) throw new HttpError(503, "Activate a Shopify inventory location before accepting listings.");
  return location.id;
}

export function selectStorefrontPublication(publications, configuredId = SHOPIFY_PUBLICATION_ID) {
  if (!Array.isArray(publications)) {
    throw new HttpError(503, "Shopify could not return the storefront sales channels.");
  }
  if (configuredId) {
    const configured = publications.find((publication) => publication.id === configuredId);
    if (!configured) {
      throw new HttpError(503, "SHOPIFY_PUBLICATION_ID does not match a Shopify sales channel.");
    }
    return configured;
  }
  const headless = publications.filter((publication) => /headless/i.test(publication.name || ""));
  if (headless.length === 1) return headless[0];
  if (headless.length > 1) {
    throw new HttpError(503, "Set SHOPIFY_PUBLICATION_ID to select the PrimeFlip storefront sales channel.");
  }
  const onlineStore = publications.filter((publication) => /^online store$/i.test(publication.name || ""));
  if (onlineStore.length === 1) return onlineStore[0];
  throw new HttpError(
    503,
    "Shopify could not identify a Headless or Online Store publication. Set SHOPIFY_PUBLICATION_ID to the PrimeFlip storefront channel.",
  );
}

async function findStorefrontPublication() {
  const data = await shopifyRequest(
    `query PrimeFlipPublications { publications(first: 50) { nodes { id name } } }`,
    {},
  );
  return selectStorefrontPublication(data.publications?.nodes);
}

async function rollbackProduct(productId) {
  try {
    const data = await shopifyRequest(
      `mutation PrimeFlipRollback($id: ID!) {
        productDelete(input: {id: $id}) { deletedProductId userErrors { message } }
      }`,
      { id: productId },
    );
    return Boolean(data.productDelete.deletedProductId) && !data.productDelete.userErrors?.length;
  } catch (error) {
    console.error("A partially created Shopify product could not be removed.", error);
    return false;
  }
}

async function createShopifyListing(listing, seller) {
  const locationId = await findActiveLocation();
  const publication = await findStorefrontPublication();
  const media = await uploadProductImage(listing.image, listing.title);
  const productData = await shopifyRequest(
    `mutation PrimeFlipCreateProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
      productCreate(product: $product, media: $media) {
        product { id title status variants(first: 1) { nodes { id inventoryItem { id } } } }
        userErrors { field message }
      }
    }`,
    {
      product: {
        title: listing.title,
        descriptionHtml: listing.description.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;").replaceAll("\n", "<br>"),
        vendor: listing.sellerName,
        productType: listing.itemType,
        status: "DRAFT",
        tags: ["primeflip-listing", `audience:${listing.category}`, `item-type:${listing.itemType}`],
        metafields: [
          { namespace: "primeflip", key: "seller_uid", type: "single_line_text_field", value: seller.uid },
          { namespace: "primeflip", key: "seller_name", type: "single_line_text_field", value: listing.sellerName },
          { namespace: "primeflip", key: "category", type: "single_line_text_field", value: listing.category },
        ],
      },
      media: [media],
    },
  );
  const result = productData.productCreate;
  throwShopifyUserErrors("PrimeFlipCreateProduct", result.userErrors);
  if (!result.product?.id || !result.product.variants?.nodes?.[0]) {
    console.error("Shopify productCreate returned no product or default variant.", {
      operation: "PrimeFlipCreateProduct",
      productReturned: Boolean(result.product?.id),
      variantReturned: Boolean(result.product?.variants?.nodes?.[0]),
    });
    throw new HttpError(502, "Shopify did not confirm that the product was created.", "SHOPIFY_PRODUCT_CREATE_UNCONFIRMED");
  }
  const product = result.product;
  try {
    const variantData = await shopifyRequest(
      `mutation PrimeFlipSetVariant($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
        productVariantsBulkUpdate(productId: $productId, variants: $variants) {
          productVariants { id inventoryItem { id } }
          userErrors { field message }
        }
      }`,
      {
        productId: product.id,
        variants: [{
          id: product.variants.nodes[0].id,
          price: listing.price,
          inventoryPolicy: "DENY",
          inventoryItem: { tracked: true },
        }],
      },
    );
    const variantResult = variantData.productVariantsBulkUpdate;
    const inventoryItemId = variantResult.productVariants?.[0]?.inventoryItem?.id;
    throwShopifyUserErrors("PrimeFlipSetVariant", variantResult.userErrors);
    if (!inventoryItemId) throw new HttpError(502, "Shopify did not return the listing inventory item.", "SHOPIFY_INVENTORY_ITEM_MISSING");
    const inventoryData = await shopifyRequest(
      `mutation PrimeFlipSetInventory($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          userErrors { field message }
        }
      }`,
      {
        input: {
          name: "available",
          reason: "correction",
          quantities: [{ inventoryItemId, locationId, quantity: 1 }],
        },
      },
    );
    throwShopifyUserErrors("PrimeFlipSetInventory", inventoryData.inventorySetQuantities.userErrors);
    const activationData = await shopifyRequest(
      `mutation PrimeFlipActivateListing($product: ProductUpdateInput!) {
        productUpdate(product: $product) {
          product { id status }
          userErrors { field message }
        }
      }`,
      { product: { id: product.id, status: "ACTIVE" } },
    );
    throwShopifyUserErrors("PrimeFlipActivateListing", activationData.productUpdate.userErrors);
    if (activationData.productUpdate.product?.status !== "ACTIVE") {
      throw new HttpError(502, "Shopify did not confirm that the product was active.", "SHOPIFY_PRODUCT_NOT_ACTIVE");
    }
    const publicationData = await shopifyRequest(
      `mutation PrimeFlipPublishListing($id: ID!, $input: [PublicationInput!]!) {
        publishablePublish(id: $id, input: $input) {
          publishable { availablePublicationsCount resourcePublicationsCount }
          userErrors { field message }
        }
      }`,
      { id: product.id, input: [{ publicationId: publication.id }] },
    );
    const publicationResult = publicationData.publishablePublish;
    throwShopifyUserErrors("PrimeFlipPublishListing", publicationResult.userErrors);
    if (!publicationResult.publishable) {
      throw new HttpError(502, "Shopify did not confirm storefront publication.", "SHOPIFY_PUBLICATION_UNCONFIRMED");
    }
  } catch (error) {
    const rolledBack = await rollbackProduct(product.id);
    const code = error instanceof HttpError ? error.code : "SHOPIFY_LISTING_SETUP_FAILED";
    const message = error instanceof Error ? error.message : "Shopify listing setup failed.";
    console.error("Shopify listing setup or publication failed.", { productId: product.id, code, message });
    throw new HttpError(
      502,
      rolledBack
        ? `${message} The incomplete product was removed; no listing was saved.`
        : `${message} Shopify could not remove the incomplete product. Review Shopify Admin before retrying.`,
      code,
    );
  }
  return { id: product.id, title: product.title, status: "ACTIVE" };
}

async function getSellerListings(uid) {
  const data = await shopifyRequest(
    `query PrimeFlipSellerListings($query: String!) {
      shop { currencyCode }
      products(first: 100, query: $query, sortKey: UPDATED_AT, reverse: true) {
        nodes {
          id title status productType
          metafield(namespace: "primeflip", key: "seller_uid") { value }
          featuredMedia { preview { image { url } } }
          variants(first: 1) { nodes { price } }
        }
      }
    }`,
    { query: "tag:primeflip-listing" },
  );
  return data.products.nodes
    .filter((product) => product.metafield?.value === uid)
    .map((product) => ({
      id: product.id,
      title: product.title,
      status: product.status,
      productType: product.productType,
      price: product.variants.nodes[0]?.price || "0.00",
      currencyCode: data.shop.currencyCode,
      image: product.featuredMedia?.preview?.image?.url || "",
    }));
}

async function getBuyerPayments(email, after) {
  const escapedEmail = email.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const data = await shopifyRequest(
    `query PrimeFlipBuyerPayments($query: String!, $after: String) {
      shop { currencyCode }
      orders(first: 50, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
        edges {
          cursor
          node {
            id name createdAt displayFinancialStatus
            currentTotalPriceSet { shopMoney { amount currencyCode } }
            billingAddress { name address1 address2 city provinceCode zip countryCodeV2 }
            lineItems(first: 20) { nodes { title quantity } }
            refunds {
              id createdAt totalRefundedSet { shopMoney { amount currencyCode } }
              transactions { status kind }
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }`,
    { query: `email:"${escapedEmail}"`, after: after || null },
  );
  const orders = data.orders.edges.map(({ node }) => ({
    id: node.id,
    orderNumber: node.name,
    date: node.createdAt,
    status: node.displayFinancialStatus,
    amount: node.currentTotalPriceSet?.shopMoney?.amount || "0.00",
    currencyCode: node.currentTotalPriceSet?.shopMoney?.currencyCode || data.shop.currencyCode,
    billingAddress: node.billingAddress || null,
    items: node.lineItems?.nodes?.map(({ title, quantity }) => ({ title, quantity })) || [],
    refunds: (node.refunds || []).map((refund) => {
      const statuses = (refund.transactions || []).map(({ status }) => status);
      const status = statuses.length && statuses.every((item) => item === "SUCCESS")
        ? "completed"
        : statuses.includes("FAILURE")
          ? "failed"
          : statuses.includes("PENDING")
            ? "pending"
            : "unknown";
      return {
        id: refund.id,
        date: refund.createdAt,
        amount: refund.totalRefundedSet?.shopMoney?.amount || "0.00",
        currencyCode: refund.totalRefundedSet?.shopMoney?.currencyCode || data.shop.currencyCode,
        status,
      };
    }),
  })).filter((order) => ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order.status));
  const latestBillingAddress = orders.find((order) => order.billingAddress)?.billingAddress || null;
  const refunds = orders.flatMap(({ orderNumber, refunds: orderRefunds }) =>
    orderRefunds.map((refund) => ({ ...refund, orderNumber })));
  return {
    orders,
    refunds,
    latestBillingAddress,
    hasNextPage: data.orders.pageInfo.hasNextPage,
    nextCursor: data.orders.pageInfo.endCursor || null,
  };
}

function parseAllowedOrigins() {
  return new Set((process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      try {
        const url = new URL(origin);
        if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) return "";
        return url.origin;
      } catch {
        return "";
      }
    })
    .filter(Boolean));
}

function respond(response, status, value, origin = "") {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "600";
  }
  response.writeHead(status, headers);
  response.end(status === 204 ? undefined : JSON.stringify(value));
}

export function createListingServer({ origins = parseAllowedOrigins() } = {}) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") {
      try {
        config();
        if (!origins.size) throw new HttpError(503, "Seller API website origins are not configured.");
        respond(response, 200, { status: "ok" });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        respond(response, 503, { status: "not_ready" });
      }
      return;
    }
    const origin = request.headers.origin || "";
    if (!origin || !origins.has(origin)) {
      respond(response, 403, { error: "This website is not allowed to use the seller service." });
      return;
    }
    if (request.method === "OPTIONS") {
      respond(response, 204, {}, origin);
      return;
    }
    if (url.pathname !== "/api/listings" && url.pathname !== "/api/payments") {
      respond(response, 404, { error: "Not found." }, origin);
      return;
    }
    if (url.pathname === "/api/payments" && request.method !== "GET") {
      respond(response, 405, { error: "Payment history is read-only." }, origin);
      return;
    }
    if (url.pathname === "/api/listings" && !["GET", "POST"].includes(request.method)) {
      respond(response, 405, { error: "Method not allowed." }, origin);
      return;
    }
    try {
      const { projectId } = config();
      const authorization = request.headers.authorization || "";
      const match = /^Bearer ([^\s]+)$/.exec(authorization);
      if (!match) throw new HttpError(401, "Sign in to continue.");
      const seller = await verifyFirebaseIdToken(match[1], projectId);
      if (url.pathname === "/api/payments") {
        if (!seller.emailVerified || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(seller.email)) {
          throw new HttpError(403, "Verify your account email before viewing Shopify purchase history.");
        }
        const after = url.searchParams.get("after") || "";
        if (after.length > 512 || (after && !/^[A-Za-z0-9+/_=-]+$/.test(after))) {
          throw new HttpError(400, "The payment history cursor is invalid.");
        }
        const payments = await getBuyerPayments(seller.email, after);
        respond(response, 200, payments, origin);
        return;
      }
      if (request.method === "GET") {
        const listings = await getSellerListings(seller.uid);
        respond(response, 200, { listings }, origin);
        return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
        throw new HttpError(415, "Submit the listing as JSON.");
      }
      const input = validateListingInput(await readJson(request));
      const listing = await createShopifyListing(input, seller);
      respond(response, 201, { listing }, origin);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) console.error("Seller listing request failed.", error);
      respond(response, status, {
        error: error instanceof HttpError ? error.message : "The listing could not be saved. Try again later.",
        ...(error instanceof HttpError && error.code ? { code: error.code } : {}),
      }, origin);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const server = createListingServer();
  server.listen(port, () => console.log(`PrimeFlip seller API listening on port ${port}.`));
}
