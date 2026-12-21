(() => {
  const config = window.PRIMEFLIP_SHOPIFY_CONFIG || {};
  const API_VERSION = "2026-10";
  const CART_STORAGE_KEY = "primeflip_shopify_cart_id";
  const SAVED_STORAGE_KEY = "primeflip_shopify_saved";
  const PAGE_SIZE = 250;
  const VARIANT_FIELDS = `nodes {
    id title availableForSale quantityAvailable
    price { amount currencyCode }
    selectedOptions { name value }
  }
  pageInfo { hasNextPage endCursor }`;
  const selectedVariants = new Map();
  let shopifyCart = null;
  let cartLoading = false;
  let checkoutLoading = false;
  let cartError = "";
  let checkoutError = "";
  let productLoading = false;
  let productError = "";
  let sellerListings = [];
  let sellerListingsLoading = false;
  let sellerListingsError = "";

  function getStoreDomain() {
    const domain = String(config.storeDomain || "").trim().toLowerCase();
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.myshopify\.com$/.test(domain)
      ? domain
      : "";
  }

  function money(amount, currencyCode = "USD") {
    const value = Number(amount);
    if (!Number.isFinite(value)) return "Price unavailable";
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: currencyCode,
      }).format(value);
    } catch {
      return `${currencyCode} ${value.toFixed(2)}`;
    }
  }

  function readSaved() {
    try {
      const saved = JSON.parse(localStorage.getItem(SAVED_STORAGE_KEY) || "[]");
      return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
    } catch (error) {
      console.error("Saved products could not be read.", error);
      return [];
    }
  }

  function escape(value) {
    return window.escapeHTML(String(value ?? ""));
  }

  function storefrontEndpoint() {
    const domain = getStoreDomain();
    if (!domain || typeof config.storefrontAccessToken !== "string" || !config.storefrontAccessToken.trim()) {
      throw new Error("Shopify Storefront API is not configured.");
    }
    return `https://${domain}/api/${API_VERSION}/graphql.json`;
  }

  async function storefrontRequest(query, variables = {}) {
    const response = await fetch(storefrontEndpoint(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Storefront-Access-Token": config.storefrontAccessToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Shopify returned HTTP ${response.status}.`);
    if (payload?.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message).join("; "));
    }
    if (!payload?.data) throw new Error("Shopify returned an invalid response.");
    return payload.data;
  }

  function categoryFor(product) {
    const tag = product.tags.find((item) => item.toLowerCase().startsWith("audience:"));
    if (tag) return tag.slice(tag.indexOf(":") + 1);
    const legacy = product.tags.find((item) => ["mens", "womens", "kids", "teens"].includes(item.toLowerCase()));
    return legacy || "All";
  }

  function itemTypeFor(product) {
    const tag = product.tags.find((item) => item.toLowerCase().startsWith("item-type:"));
    if (tag) return tag.slice(tag.indexOf(":") + 1);
    const legacy = product.tags.find((item) =>
      ["electronics", "shorts", "jeans", "shoes", "shirts", "accessories", "other"].includes(item.toLowerCase()),
    );
    return legacy || product.productType || "Other";
  }

  function normalizeProduct(product) {
    const tags = Array.isArray(product.tags) ? product.tags : [];
    return {
      id: product.id,
      name: product.title,
      description: product.description || "",
      cat: categoryFor({ ...product, tags }),
      type: itemTypeFor({ ...product, tags }),
      seller: product.vendor || "Shopify seller",
      tags,
      image: product.featuredImage?.url || "",
      imageAlt: product.featuredImage?.altText || product.title,
      images: product.images?.nodes || [],
      variants: (product.variants?.nodes || []).map((variant) => ({
        id: variant.id,
        title: variant.title,
        available: Boolean(variant.availableForSale),
        quantityAvailable: variant.quantityAvailable,
        price: variant.price?.amount,
        currencyCode: variant.price?.currencyCode || "USD",
        selectedOptions: variant.selectedOptions || [],
      })),
    };
  }

  async function loadProducts() {
    if (productLoading) return;
    const products = [];
    let cursor = null;
    let hasNextPage = true;
    productLoading = true;
    productError = "";
    render();
    try {
      while (hasNextPage) {
        const data = await storefrontRequest(
          `query PrimeFlipProducts($first: Int!, $after: String) {
            products(first: $first, after: $after, sortKey: UPDATED_AT) {
              nodes {
                id title description productType vendor tags availableForSale
                featuredImage { url altText }
                images(first: 20) { nodes { url altText } }
                variants(first: 250) { ${VARIANT_FIELDS} }
              }
              pageInfo { hasNextPage endCursor }
            }
          }`,
          { first: PAGE_SIZE, after: cursor },
        );
        const connection = data.products;
        for (const product of connection.nodes) {
          const variants = [...product.variants.nodes];
          let variantPage = product.variants.pageInfo;
          while (variantPage.hasNextPage && variantPage.endCursor) {
            const nextPage = await storefrontRequest(
              `query PrimeFlipProductVariants($id: ID!, $first: Int!, $after: String) {
                product(id: $id) { variants(first: $first, after: $after) { ${VARIANT_FIELDS} } }
              }`,
              { id: product.id, first: 250, after: variantPage.endCursor },
            );
            const connection = nextPage.product?.variants;
            if (!connection) throw new Error(`Shopify could not load all variants for ${product.title}.`);
            variants.push(...connection.nodes);
            variantPage = connection.pageInfo;
          }
          product.variants.nodes = variants;
        }
        products.push(...connection.nodes.map(normalizeProduct));
        hasNextPage = connection.pageInfo.hasNextPage && Boolean(connection.pageInfo.endCursor);
        cursor = connection.pageInfo.endCursor;
      }
      items = products.filter((product) => product.variants.length);
      window.items = items;
    } catch (error) {
      productError = error.message || "Shopify products could not be loaded.";
      console.error("Shopify products could not be loaded.", error);
    } finally {
      productLoading = false;
      render();
    }
  }

  const CART_LINE_FIELDS = `nodes {
    id quantity
    cost { totalAmount { amount currencyCode } }
    merchandise {
      ... on ProductVariant {
        id title availableForSale quantityAvailable
        price { amount currencyCode }
        product {
          id title vendor
          featuredImage { url altText }
        }
      }
    }
  }
  pageInfo { hasNextPage endCursor }`;
  const CART_FIELDS = `id checkoutUrl totalQuantity
    cost { subtotalAmount { amount currencyCode } }
    lines(first: 250) { ${CART_LINE_FIELDS} }`;

  async function hydrateCart(cartData) {
    if (!cartData) return cartData;
    const lines = [...(cartData.lines?.nodes || [])];
    let page = cartData.lines?.pageInfo;
    while (page?.hasNextPage && page.endCursor) {
      const data = await storefrontRequest(
        `query PrimeFlipCartLines($id: ID!, $first: Int!, $after: String) {
          cart(id: $id) { lines(first: $first, after: $after) { ${CART_LINE_FIELDS} } }
        }`,
        { id: cartData.id, first: 250, after: page.endCursor },
      );
      const connection = data.cart?.lines;
      if (!connection) throw new Error("Shopify could not load every cart item.");
      lines.push(...connection.nodes);
      page = connection.pageInfo;
    }
    cartData.lines.nodes = lines;
    return cartData;
  }

  function setCart(shopifyCartData) {
    shopifyCart = shopifyCartData;
    cartError = "";
    checkoutError = "";
    cart = shopifyCartData?.lines?.nodes || [];
    window.cart = cart;
    document.getElementById("cartCount").textContent = String(shopifyCartData?.totalQuantity || 0);
    render();
  }

  async function loadCart() {
    if (cartLoading) return;
    const cartId = localStorage.getItem(CART_STORAGE_KEY);
    if (!cartId || !config.storefrontAccessToken || !getStoreDomain()) {
      setCart(null);
      return;
    }
    cartLoading = true;
    cartError = "";
    render();
    try {
      const data = await storefrontRequest(
        `query PrimeFlipCart($id: ID!) { cart(id: $id) { ${CART_FIELDS} } }`,
        { id: cartId },
      );
      if (!data.cart) {
        localStorage.removeItem(CART_STORAGE_KEY);
        setCart(null);
        return;
      }
      setCart(await hydrateCart(data.cart));
    } catch (error) {
      console.error("Shopify cart could not be loaded.", error);
      cartError = "Your Shopify cart could not be refreshed. Try again before checkout.";
      render();
    } finally {
      cartLoading = false;
      render();
    }
  }

  async function addCart(productId, quantity = 1) {
    const product = window.items.find((item) => item.id === productId);
    if (!product) return;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      window.showMessage("Choose a quantity between 1 and 99.");
      return;
    }
    const variantId = selectedVariants.get(productId) || product.variants.find((variant) => variant.available)?.id;
    const variant = product.variants.find((item) => item.id === variantId);
    if (!variant?.available) {
      window.showMessage("That variant is not currently available. Choose an available option.");
      return;
    }
    try {
      const cartId = localStorage.getItem(CART_STORAGE_KEY);
      const data = cartId
        ? await storefrontRequest(
            `mutation PrimeFlipAdd($cartId: ID!, $lines: [CartLineInput!]!) {
              cartLinesAdd(cartId: $cartId, lines: $lines) {
                cart { ${CART_FIELDS} }
                userErrors { message }
              }
            }`,
            { cartId, lines: [{ merchandiseId: variant.id, quantity }] },
          )
        : await storefrontRequest(
            `mutation PrimeFlipCreateCart($input: CartInput!) {
              cartCreate(input: $input) {
                cart { ${CART_FIELDS} }
                userErrors { message }
              }
            }`,
            { input: { lines: [{ merchandiseId: variant.id, quantity }] } },
          );
      const result = data.cartLinesAdd || data.cartCreate;
      if (result.userErrors?.length) throw new Error(result.userErrors.map((item) => item.message).join("; "));
      if (!result.cart) throw new Error("Shopify did not return the updated cart.");
      localStorage.setItem(CART_STORAGE_KEY, result.cart.id);
      setCart(await hydrateCart(result.cart));
      window.showMessage(`${product.name} was added to your Shopify cart.`);
    } catch (error) {
      console.error("Product could not be added to the Shopify cart.", error);
      window.showMessage(`Could not add this item to your Shopify cart: ${error.message}`);
    }
  }

  async function changeCartQuantity(lineId, quantity) {
    if (!shopifyCart) return;
    const line = shopifyCart.lines.nodes.find((item) => item.id === lineId);
    if (!line) return;
    const quantityText = String(quantity).trim();
    const nextQuantity = Number(quantityText);
    if (!/^(?:0|[1-9]\d*)$/.test(quantityText) || !Number.isInteger(nextQuantity) || nextQuantity < 0 || nextQuantity > 99) {
      render();
      window.showMessage("Choose a quantity between 1 and 99, or remove the item.");
      return;
    }
    try {
      const data = nextQuantity === 0
        ? await storefrontRequest(
            `mutation PrimeFlipRemove($cartId: ID!, $lineIds: [ID!]!) {
              cartLinesRemove(cartId: $cartId, lineIds: $lineIds) {
                cart { ${CART_FIELDS} }
                userErrors { message }
              }
            }`,
            { cartId: shopifyCart.id, lineIds: [lineId] },
          )
        : await storefrontRequest(
            `mutation PrimeFlipUpdate($cartId: ID!, $lines: [CartLineUpdateInput!]!) {
              cartLinesUpdate(cartId: $cartId, lines: $lines) {
                cart { ${CART_FIELDS} }
                userErrors { message }
              }
            }`,
            { cartId: shopifyCart.id, lines: [{ id: lineId, quantity: nextQuantity }] },
          );
      const result = data.cartLinesRemove || data.cartLinesUpdate;
      if (result.userErrors?.length) throw new Error(result.userErrors.map((item) => item.message).join("; "));
      if (!result.cart) throw new Error("Shopify did not return the updated cart.");
      setCart(await hydrateCart(result.cart));
    } catch (error) {
      console.error("Shopify cart could not be updated.", error);
      render();
      window.showMessage(`Could not update your Shopify cart: ${error.message}`);
    }
  }

  function listingApiBase() {
    const value = String(config.listingApiUrl || "").trim();
    if (!value) return "";
    try {
      const url = new URL(value);
      const local = ["localhost", "127.0.0.1"].includes(url.hostname);
      if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return "";
      if (url.username || url.password || url.search || url.hash) return "";
      return url.href.replace(/\/+$/, "");
    } catch {
      return "";
    }
  }

  async function listingRequest(path, options = {}) {
    if (!listingApiBase()) throw new Error("The secure seller service is not configured.");
    if (!signedInUser) throw new Error("Sign in before managing seller listings.");
    const token = await signedInUser.getIdToken();
    const response = await fetch(`${listingApiBase()}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload.error || `Seller service returned HTTP ${response.status}.`;
      const code = payload.code && !message.includes(payload.code) ? ` [${payload.code}]` : "";
      throw new Error(`${message}${code}`);
    }
    return payload;
  }

  function renderVariantOptions(product, selectedId) {
    const variants = product.variants;
    if (variants.length < 2) return "";
    return `<label class="variant-label" for="variant-${escape(product.id)}">Options</label>
      <select class="variant-select" id="variant-${escape(product.id)}" data-product-id="${escape(product.id)}">
      ${variants.map((variant) => `<option value="${escape(variant.id)}" ${variant.id === selectedId ? "selected" : ""} ${variant.available ? "" : "disabled"}>
        ${escape(variant.title)} — ${escape(money(variant.price, variant.currencyCode))}${variant.available ? "" : " (Sold out)"}
      </option>`).join("")}</select>`;
  }

  function productCard(product) {
    const selected = selectedVariants.get(product.id) || product.variants.find((variant) => variant.available)?.id;
    const selectedVariant = product.variants.find((variant) => variant.id === selected);
    const available = product.variants.some((variant) => variant.available);
    const saved = readSaved().includes(product.id);
    const image = product.image
      ? `<img class="product-photo" src="${escape(product.image)}" alt="${escape(product.imageAlt)}" loading="lazy">`
      : `<span class="product-no-image" aria-label="No product image">No image</span>`;
    return `<article class="product">
      <div class="product-art">
        <button class="product-open" type="button" data-action="details" data-id="${escape(product.id)}" aria-label="View ${escape(product.name)}">${image}</button>
        <button class="heart ${saved ? "saved" : ""}" type="button" data-action="save" data-id="${escape(product.id)}" aria-label="${saved ? "Remove from" : "Save to"} favorites">${saved ? "♥" : "♡"}</button>
      </div>
      <div class="product-info">
        <small>${escape(product.cat)} · ${escape(product.type)} · ${escape(product.seller)}</small>
        <h3><button class="product-title" type="button" data-action="details" data-id="${escape(product.id)}">${escape(product.name)}</button></h3>
        <div class="price-row"><span class="price">${escape(money(selectedVariant?.price, selectedVariant?.currencyCode))}</span>
          <button class="add" type="button" data-action="add" data-id="${escape(product.id)}" ${available ? "" : "disabled"}>${available ? "Add to cart" : "Sold out"}</button>
        </div>
        ${renderVariantOptions(product, selected)}
      </div>
    </article>`;
  }

  function displayError(message) {
    if (productLoading) return "Loading products from Shopify…";
    if (productError) return escape(productError);
    if (message) return escape(message);
    return "No Shopify products are available yet.";
  }

  function productMatches(product, query) {
    const categoryMatch = category === "All"
      || product.cat.toLowerCase() === category.toLowerCase()
      || product.tags.some((tag) => tag.toLowerCase() === category.toLowerCase() || tag.toLowerCase() === `audience:${category.toLowerCase()}`);
    const typeMatch = typeCategory === "All"
      || product.type.toLowerCase() === typeCategory.toLowerCase()
      || product.tags.some((tag) => tag.toLowerCase() === typeCategory.toLowerCase() || tag.toLowerCase() === `item-type:${typeCategory.toLowerCase()}`);
    const searchMatch = !query || [product.name, product.description, product.cat, product.type, product.seller, ...product.tags]
      .some((value) => String(value || "").toLowerCase().includes(query));
    return categoryMatch && typeMatch && searchMatch;
  }

  function renderShop() {
    const query = document.getElementById("searchInput").value.trim().toLowerCase();
    const savedView = view === "saved";
    const results = items.filter((product) =>
      productMatches(product, query) &&
      (!savedView || readSaved().includes(product.id)) &&
      (view !== "sellerProducts" || product.seller === window.selectedSeller),
    );
    const sort = document.getElementById("searchSort")?.value || "newest";
    results.sort((first, second) => {
      const firstPrice = Math.min(...first.variants.filter((variant) => variant.available).map((variant) => Number(variant.price) || 0));
      const secondPrice = Math.min(...second.variants.filter((variant) => variant.available).map((variant) => Number(variant.price) || 0));
      if (sort === "low") return firstPrice - secondPrice;
      if (sort === "high") return secondPrice - firstPrice;
      return 0;
    });
    const grid = document.getElementById(savedView ? "savedProducts" : "shopProducts");
    const notice = document.getElementById("shopNotice");
    if (productError) {
      notice.innerHTML = `<b>Shopify sync issue:</b> ${escape(productError)}${items.length ? " Previously loaded products remain visible; Shopify revalidates availability at checkout." : ""}`;
    } else {
      notice.innerHTML = "<b>Shopify storefront:</b> Product details, availability, cart totals, and checkout are provided by Shopify.";
    }
    grid.innerHTML = results.length
      ? results.map(productCard).join("")
      : `<div class="empty">${displayError(savedView ? "You have not saved any Shopify products yet." : "")}</div>`;
  }

  function renderCart() {
    const list = document.getElementById("cartItems");
    const lines = shopifyCart?.lines?.nodes || [];
    list.innerHTML = cartLoading
      ? '<div class="cart-empty">Refreshing your Shopify cart…</div>'
      : cartError
        ? `<div class="cart-empty">${escape(cartError)}</div>`
      : lines.length
        ? lines.map((line) => {
            const variant = line.merchandise;
            const product = variant.product;
            const image = product.featuredImage?.url
              ? `<img src="${escape(product.featuredImage.url)}" alt="${escape(product.featuredImage.altText || product.title)}">`
              : '<span class="product-no-image">No image</span>';
            return `<article class="cart-line">
              <div class="cart-thumb">${image}</div>
              <div><h3>${escape(product.title)}</h3><small>${escape(product.vendor || "")} · ${escape(variant.title)}</small>
                <div class="price" style="margin-top:7px">${escape(money(line.cost.totalAmount.amount, line.cost.totalAmount.currencyCode))}</div>
                ${variant.availableForSale ? "" : '<small class="cart-warning">This variant is no longer available.</small>'}
              </div>
              <div class="cart-quantity">
                <label for="quantity-${escape(line.id)}">Quantity</label>
                <input id="quantity-${escape(line.id)}" class="cart-quantity-input" data-line-id="${escape(line.id)}" type="number" min="1" max="99" step="1" value="${line.quantity}">
                <button class="cart-remove" type="button" data-action="remove-line" data-line-id="${escape(line.id)}">Remove</button>
              </div>
            </article>`;
          }).join("")
        : '<div class="cart-empty"><strong>Your Shopify cart is empty.</strong>Add a product from the shop to get started.</div>';
    document.getElementById("cartItemCount").textContent = cartError ? "Unavailable" : String(shopifyCart?.totalQuantity || 0);
    const subtotal = shopifyCart?.cost?.subtotalAmount;
    document.getElementById("cartSubtotal").textContent = cartError
      ? "Unavailable"
      : subtotal
      ? money(subtotal.amount, subtotal.currencyCode)
      : money(0);
    const checkout = document.getElementById("checkoutButton");
    const unavailableLine = lines.find((line) => !line.merchandise.availableForSale ||
      (Number.isInteger(line.merchandise.quantityAvailable) && line.merchandise.quantityAvailable < line.quantity));
    const checkoutNote = document.getElementById("checkoutStatus");
    checkoutNote.textContent = checkoutError ||
      (unavailableLine ? `${unavailableLine.merchandise.product.title} has insufficient available inventory.` : "");
    checkoutNote.hidden = !checkoutNote.textContent;
    checkout.disabled = cartLoading || checkoutLoading || Boolean(cartError) || Boolean(unavailableLine);
  }

  function renderSellerDirectory() {
    const host = document.getElementById("sellerDirectory");
    const sellers = [...new Set(items.map((product) => product.seller).filter(Boolean))].sort();
    host.innerHTML = sellers.length
      ? sellers.map((seller) => {
          const products = items.filter((product) => product.seller === seller);
          const productTiles = products.slice(0, 8).map((product) => `
            <article class="product">
              <button class="product-art product-open" type="button" data-action="details" data-id="${escape(product.id)}" aria-label="View ${escape(product.name)}">
                ${product.image ? `<img class="product-photo" src="${escape(product.image)}" alt="${escape(product.imageAlt)}" loading="lazy">` : '<span class="product-no-image">No image</span>'}
              </button>
              <div class="product-info"><small>${escape(product.type)}</small><h3>${escape(product.name)}</h3>
                <div class="price">${escape(money(product.variants[0]?.price, product.variants[0]?.currencyCode))}</div>
              </div>
            </article>`).join("");
          return `<article class="seller-row"><div class="seller-row-head"><div class="seller-row-avatar">♙</div>
            <div class="seller-row-info"><h3>${escape(seller)}</h3><p>${products.length} Shopify ${products.length === 1 ? "product" : "products"}</p></div>
            <button type="button" data-action="seller" data-seller="${escape(seller)}">View products →</button></div>
            <div class="seller-product-rail">${productTiles}</div></article>`;
        }).join("")
      : `<div class="profile-empty">${displayError("Shopify sellers will appear here with their products.")}</div>`;
  }

  function renderMyListings() {
    const host = document.getElementById("myListingProducts");
    const count = document.getElementById("myListingCount");
    count.textContent = sellerListingsLoading ? "Loading your listings…" : `${sellerListings.length} Shopify ${sellerListings.length === 1 ? "listing" : "listings"}`;
    host.innerHTML = sellerListingsLoading
      ? '<div class="profile-empty">Loading your Shopify listings…</div>'
      : sellerListings.length
        ? sellerListings.map((product) => `<article class="private-listing-row">
            <div class="private-listing-thumb">${product.image ? `<img src="${escape(product.image)}" alt="${escape(product.title)}">` : "No image"}</div>
            <div class="private-listing-details"><h3>${escape(product.title)}</h3><p>${escape(product.productType || "")} · ${escape(product.status)}</p>
            <strong>${escape(money(product.price, product.currencyCode))}</strong></div>
            <div class="private-listing-actions"><span class="listing-status">${escape(product.status === "ACTIVE" ? "Published" : product.status)}</span></div>
          </article>`).join("")
        : `<div class="profile-empty">${sellerListingsError ? escape(sellerListingsError) : "You have not submitted any Shopify listings yet."}</div>`;
  }

  function render() {
    const pages = {
      home: "homePage",
      shop: "shopPage",
      sellers: "sellersPage",
      saved: "savedPage",
      myListings: "myListingsPage",
      cart: "cartPage",
      profile: "profilePage",
      settings: "settingsPage",
    };
    Object.entries(pages).forEach(([name, id]) => {
      const page = document.getElementById(id);
      if (page) page.style.display = view === name || (name === "shop" && view === "sellerProducts") ? "block" : "none";
    });
    document.getElementById("clearSearch").style.display = document.getElementById("searchInput").value.trim() ? "block" : "none";
    document.querySelectorAll(".nav").forEach((nav) => nav.classList.toggle("active", nav.dataset.view === view || (view === "sellerProducts" && nav.dataset.view === "sellers")));
    if (view === "shop" || view === "saved" || view === "sellerProducts") renderShop();
    if (view === "sellers") renderSellerDirectory();
    if (view === "myListings") renderMyListings();
    if (view === "cart") renderCart();
    if (view === "profile") renderProfilePage();
    document.getElementById("cartCount").textContent = String(shopifyCart?.totalQuantity || 0);
  }

  function renderProfilePage() {
    const seller = publicProfileSeller || window.selectedSeller || signedInUser?.displayName || "";
    const products = items.filter((product) => product.seller === seller);
    document.getElementById("profileDisplayName").textContent = seller || "Shopify seller";
    document.getElementById("profileBio").textContent = "Products and prices are provided by the connected Shopify store.";
    document.getElementById("profileProductCount").textContent = `${products.length} Shopify ${products.length === 1 ? "product" : "products"}`;
    document.getElementById("profileContactSeller").style.display = "none";
    document.querySelectorAll("#profilePage .section-head button,#profilePage .profile-actions").forEach((element) => {
      element.style.display = "none";
    });
    document.getElementById("profileProducts").innerHTML = products.length
      ? products.map(productCard).join("")
      : '<div class="profile-empty">No published Shopify products are available for this seller.</div>';
  }

  function setView(nextView) {
    if (nextView === "sell") {
      openSell();
      return;
    }
    if (nextView === "myListings") {
      openSellerLogin();
      return;
    }
    if (nextView === "shop") {
      const menu = document.getElementById("shopSubmenu");
      const toggle = document.querySelector(".shop-toggle");
      const opening = !menu.classList.contains("open");
      menu.classList.toggle("open", opening);
      toggle?.setAttribute("aria-expanded", String(opening));
      category = "All";
      typeCategory = "All";
    } else if (nextView !== "sellerProducts") {
      category = "All";
      typeCategory = "All";
    }
    view = nextView;
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function setCategory(value) {
    category = value;
    typeCategory = "All";
    view = "shop";
    render();
    document.getElementById("productsHeading").scrollIntoView({ behavior: "smooth" });
  }

  function setTypeCategory(value) {
    typeCategory = value;
    category = "All";
    view = "shop";
    render();
    document.getElementById("productsHeading").scrollIntoView({ behavior: "smooth" });
  }

  function toggleSave(id) {
    const currentSaved = readSaved();
    const next = currentSaved.includes(id) ? currentSaved.filter((item) => item !== id) : [...currentSaved, id];
    localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
    saved = next;
    window.saved = next;
    render();
  }

  function openProduct(id) {
    const product = items.find((item) => item.id === id);
    if (!product) return;
    const selected = selectedVariants.get(id) || product.variants.find((variant) => variant.available)?.id;
    const gallery = product.images.length
      ? `<div class="product-gallery">${product.images.map((image) => `<img src="${escape(image.url)}" alt="${escape(image.altText || product.name)}" loading="lazy">`).join("")}</div>`
      : '<div class="product-no-image">No product image provided by Shopify</div>';
    document.getElementById("modalTitle").textContent = product.name;
    document.getElementById("modalText").textContent = `${product.seller} · ${product.type}`;
    document.getElementById("modalFields").innerHTML = `${gallery}
      <p class="product-description">${escape(product.description || "No description provided.")}</p>
      <label for="detail-variant" style="display:block;font-size:12px;font-weight:800">Variant</label>
      <select id="detail-variant">${product.variants.map((variant) => `<option value="${escape(variant.id)}" ${variant.id === selected ? "selected" : ""} ${variant.available ? "" : "disabled"}>
        ${escape(variant.title)} — ${escape(money(variant.price, variant.currencyCode))}${variant.available ? "" : " (Sold out)"}
      </option>`).join("")}</select>
      <label for="detail-quantity" style="display:block;font-size:12px;font-weight:800">Quantity</label>
      <input id="detail-quantity" type="number" min="1" max="99" step="1" value="1">`;
    document.getElementById("modalAction").textContent = product.variants.some((variant) => variant.available) ? "Add to cart" : "Sold out";
    document.getElementById("modalAction").disabled = !product.variants.some((variant) => variant.available);
    document.getElementById("modalAction").onclick = async () => {
      const variantId = document.getElementById("detail-variant").value;
      const quantity = Number(document.getElementById("detail-quantity").value);
      selectedVariants.set(product.id, variantId);
      await addCart(product.id, quantity);
      window.closeModal();
    };
    document.getElementById("overlay").style.display = "flex";
  }

  function showSellForm() {
    document.getElementById("modalTitle").textContent = "List an item";
    document.getElementById("modalText").textContent = listingApiBase()
      ? "Your item and photo are securely submitted to Shopify and published to the store automatically."
      : "Seller listings are temporarily unavailable while the secure listing service is being connected.";
    document.getElementById("modalFields").innerHTML = `
      ${!listingApiBase() ? '<div class="safety-box">The secure Shopify listing service is not connected, so listings cannot be saved right now.</div>' : ""}
      <label for="sellName" style="display:block;font-size:12px;font-weight:800">Product title (required)</label>
      <input id="sellName" maxlength="70" required placeholder="Item name">
      <label for="sellDescription" style="display:block;font-size:12px;font-weight:800">Description (required)</label>
      <textarea id="sellDescription" maxlength="2000" rows="4" required placeholder="Describe the condition and details"></textarea>
      <label for="sellSeller" style="display:block;font-size:12px;font-weight:800">Seller or shop name (required)</label>
      <input id="sellSeller" maxlength="60" required value="${escape(signedInUser?.displayName || "")}" placeholder="Your shop name">
      <label for="sellPrice" style="display:block;font-size:12px;font-weight:800">Price in store currency (required)</label>
      <input id="sellPrice" type="number" min="0.01" max="999999.99" step="0.01" required placeholder="0.00">
      <label for="sellCat" style="display:block;font-size:12px;font-weight:800">Category (required)</label>
      <select id="sellCat" required><option value="">Choose a category</option><option value="Mens">Men’s</option><option value="Womens">Women’s</option><option value="Kids">Kids</option><option value="Teens">Teens</option></select>
      <label for="sellType" style="display:block;font-size:12px;font-weight:800">Item type (required)</label>
      <select id="sellType" required><option value="">Choose an item type</option><option>Electronics</option><option>Shorts</option><option>Jeans</option><option>Shoes</option><option>Shirts</option><option>Accessories</option><option>Other</option></select>
      <label for="sellPhoto" style="display:block;font-size:12px;font-weight:800">Product photo (required)</label>
      <input id="sellPhoto" type="file" accept="image/jpeg,image/png,image/webp" required>
      <div class="upload-help">JPEG, PNG, or WebP only; maximum 8 MB. The server verifies the file format and size.</div>
      <div id="photoPreview" style="display:none;margin:8px 0 12px"><img id="photoPreviewImg" alt="Product image preview" style="width:100%;max-height:160px;object-fit:contain;border:1px solid #ddd;border-radius:9px"></div>
      <div class="safety-box">After Shopify validates your listing details, it is published to the PrimeFlip storefront automatically.</div>`;
    const action = document.getElementById("modalAction");
    action.textContent = "Submit listing";
    action.disabled = false;
    document.getElementById("sellPhoto").addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
        window.showMessage("Choose a JPEG, PNG, or WebP image smaller than 8 MB.");
        event.target.value = "";
        return;
      }
      const preview = document.getElementById("photoPreviewImg");
      preview.src = URL.createObjectURL(file);
      document.getElementById("photoPreview").style.display = "block";
    });
    action.onclick = submitListing;
    document.getElementById("overlay").style.display = "flex";
  }

  async function submitListing() {
    if (!signedInUser) {
      window.closeModal();
      window.openAuth();
      return;
    }
    if (!listingApiBase()) {
      window.showMessage("The secure Shopify listing service is not connected yet. Your listing has not been submitted.");
      return;
    }
    const name = document.getElementById("sellName").value.trim();
    const description = document.getElementById("sellDescription").value.trim();
    const sellerName = document.getElementById("sellSeller").value.trim();
    const price = document.getElementById("sellPrice").value;
    const category = document.getElementById("sellCat").value;
    const itemType = document.getElementById("sellType").value;
    const file = document.getElementById("sellPhoto").files?.[0];
    if (!name || !description || !sellerName || !price || !category || !itemType || !file) {
      window.showMessage("Complete every required field and upload a product photo.");
      return;
    }
    if (file.size > 8 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      window.showMessage("Choose a JPEG, PNG, or WebP image smaller than 8 MB.");
      return;
    }
    if (!Number.isFinite(Number(price)) || Number(price) <= 0 || Number(price) > 999999.99) {
      window.showMessage("Enter a price greater than $0 and no more than $999,999.99.");
      return;
    }
    const action = document.getElementById("modalAction");
    action.disabled = true;
    action.textContent = "Saving to Shopify…";
    try {
      const imageDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("The image could not be read."));
        reader.readAsDataURL(file);
      });
      const result = await listingRequest("/api/listings", {
        method: "POST",
        body: JSON.stringify({ title: name, description, sellerName, price, category, itemType, imageDataUrl }),
      });
      if (!result.listing?.id || result.listing.status !== "ACTIVE") {
        throw new Error("The seller service did not confirm that Shopify published the listing.");
      }
      window.closeModal();
      window.showMessage(`Your listing “${result.listing.title}” is now published in the PrimeFlip shop.`);
      if (view === "myListings") loadSellerListings();
    } catch (error) {
      console.error("Listing submission failed.", error);
      action.disabled = false;
      action.textContent = "Submit listing";
      window.showMessage(`The listing was not confirmed as saved: ${error.message}`);
    }
  }

  async function loadSellerListings() {
    sellerListingsLoading = true;
    sellerListingsError = "";
    render();
    try {
      const result = await listingRequest("/api/listings");
      sellerListings = Array.isArray(result.listings) ? result.listings : [];
    } catch (error) {
      console.error("Seller listings could not be loaded.", error);
      sellerListingsError = error.message || "Your Shopify listings could not be loaded.";
      sellerListings = [];
    } finally {
      sellerListingsLoading = false;
      render();
    }
  }

  function openSell() {
    if (!signedInUser) {
      window.showMessage("Please sign in to your account before submitting a seller listing.");
      return;
    }
    showSellForm();
  }

  function openSellerLogin() {
    if (!signedInUser) {
      window.openAuth();
      return;
    }
    view = "myListings";
    sellerListings = [];
    render();
    loadSellerListings();
  }

  async function startSecureCheckout() {
    if (checkoutLoading) return;
    const cartId = localStorage.getItem(CART_STORAGE_KEY);
    if (!cartId || !shopifyCart?.lines?.nodes?.length) {
      window.showMessage("Your Shopify cart is empty. Add an available product before checkout.");
      return;
    }
    checkoutLoading = true;
    const button = document.getElementById("checkoutButton");
    button.disabled = true;
    button.textContent = "Verifying cart…";
    try {
      const data = await storefrontRequest(
        `query PrimeFlipCheckoutCart($id: ID!) { cart(id: $id) { ${CART_FIELDS} } }`,
        { id: cartId },
      );
      if (!data.cart) {
        localStorage.removeItem(CART_STORAGE_KEY);
        setCart(null);
        throw new Error("Shopify could not find this cart. Add the products again before checkout.");
      }
      const latestCart = await hydrateCart(data.cart);
      setCart(latestCart);
      const unavailableLine = latestCart.lines.nodes.find((line) => {
        const variant = line.merchandise;
        return !variant.availableForSale ||
          (Number.isInteger(variant.quantityAvailable) && variant.quantityAvailable < line.quantity);
      });
      if (unavailableLine) {
        const productName = unavailableLine.merchandise.product?.title || unavailableLine.merchandise.title;
        checkoutError = `${productName} no longer has enough inventory for the selected quantity. Update your cart and try again.`;
        render();
        window.showMessage(checkoutError);
        return;
      }
      if (!latestCart.checkoutUrl) {
        throw new Error("Shopify did not provide a checkout URL for this cart.");
      }
      const destination = new URL(latestCart.checkoutUrl);
      const shopDomain = getStoreDomain();
      if (destination.protocol !== "https:" || destination.hostname !== shopDomain ||
          destination.username || destination.password) {
        throw new Error("Shopify returned an unexpected checkout address.");
      }
      window.location.assign(destination.href);
    } catch (error) {
      console.error("Shopify checkout URL could not be validated.", error);
      checkoutError = error.message || "Shopify could not verify your cart.";
      render();
      window.showMessage(`Checkout could not start: ${checkoutError}`);
    } finally {
      checkoutLoading = false;
      button.textContent = "Continue To Checkout";
      render();
    }
  }

  function addProductEventHandlers() {
    document.addEventListener("click", (event) => {
      const target = event.target.closest("[data-action]");
      if (!target) return;
      const { action, id } = target.dataset;
      if (action === "details") openProduct(id);
      if (action === "add") addCart(id);
      if (action === "save") toggleSave(id);
      if (action === "seller") window.viewSeller(target.dataset.seller);
      if (action === "remove-line") changeCartQuantity(target.dataset.lineId, 0);
    });
    document.addEventListener("change", (event) => {
      const select = event.target.closest(".variant-select");
      if (select) {
        selectedVariants.set(select.dataset.productId, select.value);
        render();
        return;
      }
      const quantity = event.target.closest(".cart-quantity-input");
      if (quantity) changeCartQuantity(quantity.dataset.lineId, quantity.value);
    });
  }

  Object.assign(window, {
    money,
    render,
    setView,
    setCategory,
    setTypeCategory,
    addCart,
    removeFromCart: (lineId) => changeCartQuantity(lineId, 0),
    changeCartQuantity,
    toggleSave,
    openSell,
    openSellerLogin,
    startSecureCheckout,
    closeModal: () => {
      document.getElementById("overlay").style.display = "none";
      document.querySelector("#overlay .modal").classList.remove("auth-modal");
      const action = document.getElementById("modalAction");
      action.disabled = false;
      action.onclick = window.closeModal;
    },
    viewSeller: (seller) => {
      window.selectedSeller = seller;
      view = "sellerProducts";
      render();
    },
    renderAuthActions: () => {
      const host = document.getElementById("authActions");
      if (!host) return;
      host.replaceChildren();
      if (signedInUser) {
        const label = document.createElement("span");
        label.className = "auth-user";
        label.textContent = signedInUser.displayName || signedInUser.email || "Signed in";
        const button = document.createElement("button");
        button.className = "plain";
        button.type = "button";
        button.textContent = "Sign out";
        button.addEventListener("click", window.signOutUser);
        host.append(label, button);
      } else {
        for (const [label, className] of [["Log in", "plain"], ["Sign up", "primary"]]) {
          const button = document.createElement("button");
          button.className = className;
          button.type = "button";
          button.textContent = label;
          button.addEventListener("click", window.openAuth);
          host.append(button);
        }
      }
    },
  });
  window.PrimeFlipShopify = Object.freeze({
    loadProducts,
    loadCart,
    normalizeProduct,
  });

  saved = readSaved();
  window.saved = saved;
  items = [];
  window.items = items;
  window.cart = [];
  addProductEventHandlers();
  if (!getStoreDomain() || !String(config.storefrontAccessToken || "").trim()) {
    productError = "Connect a Shopify store domain and public Storefront API token to load products.";
    render();
  } else {
    loadProducts();
    loadCart();
    const refreshShopData = () => {
      if (document.visibilityState !== "visible") return;
      loadProducts();
      if (localStorage.getItem(CART_STORAGE_KEY)) loadCart();
    };
    window.addEventListener("focus", refreshShopData);
    window.setInterval(refreshShopData, 60_000);
  }
})();
