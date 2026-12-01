const axios = require("axios");
const { setTimeout: delay } = require("node:timers/promises");
const { withShopifyAccessToken } = require("./shopifyAccessToken");

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 1000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 5000;
const galleryCache = new Map();
const pendingGalleries = new Map();

const FIND_VARIANTS = `
  query DatasheetVariants($query: String!, $after: String) {
    productVariants(first: 50, query: $query, after: $after) {
      nodes { sku product { id } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

const GET_PRODUCT_MEDIA = `
  query DatasheetProductMedia($id: ID!, $after: String) {
    product(id: $id) {
      media(first: 50, after: $after, sortKey: POSITION) {
        nodes { ... on MediaImage { image { url } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

class ShopifyGalleryError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function throttleDelay(response, attempt) {
  const retryAfter = response.headers?.["retry-after"];
  const retryAfterMs = retryAfter == null ? NaN : Number(retryAfter) * 1000;
  const headerDelay = Number.isFinite(retryAfterMs)
    ? retryAfterMs
    : Date.parse(retryAfter) - Date.now();
  const { requestedQueryCost, throttleStatus } = response.data?.extensions?.cost || {};
  const costDelay = throttleStatus?.restoreRate > 0
    ? 1000 * (requestedQueryCost - throttleStatus.currentlyAvailable) / throttleStatus.restoreRate
    : 0;
  return Math.ceil(Math.max(1000 * 2 ** attempt, headerDelay || 0, costDelay || 0));
}

async function queryShopify(config, query, variables) {
  const url = `https://${config.shopifyStore}/admin/api/${config.shopifyApiVersion}/graphql.json`;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let response;
    try {
      response = await withShopifyAccessToken(config, (token) =>
        axios.post(url, { query, variables }, {
          headers: { "X-Shopify-Access-Token": token },
          timeout: 8000,
          maxRedirects: 0,
        }),
      );
    } catch (error) {
      if (error.response?.status !== 429) throw error;
      response = error.response;
    }

    const body = response.data;
    const throttled = response.status === 429 ||
      body?.errors?.some((error) => error.extensions?.code === "THROTTLED");
    if (!throttled) {
      if (body?.errors?.some((error) => error.extensions?.code === "ACCESS_DENIED")) {
        throw new ShopifyGalleryError(502, "Shopify product access denied. Check read_products.");
      }
      if (!body?.data || body.errors?.length) {
        throw new ShopifyGalleryError(502, "Failed to fetch the Shopify gallery");
      }
      return body.data;
    }

    const waitMs = throttleDelay(response, attempt);
    if (attempt + 1 === MAX_ATTEMPTS || waitMs > MAX_RETRY_WAIT_MS) {
      throw new ShopifyGalleryError(503, "Shopify rate limit reached", Math.ceil(waitMs / 1000));
    }
    await delay(waitMs);
  }
}

async function findProductId(config, sku) {
  const escapedSku = sku.replace(/[\\":()*]/g, "\\$&");
  const query = `sku:"${escapedSku}"`;
  let after = null;
  let productId = null;

  do {
    const { productVariants } = await queryShopify(config, FIND_VARIANTS, { query, after });
    for (const variant of productVariants.nodes) {
      if (variant.sku !== sku) continue;
      if (productId && productId !== variant.product.id) {
        throw new ShopifyGalleryError(409, "SKU matches multiple Shopify products");
      }
      productId = variant.product.id;
    }
    after = productVariants.pageInfo.hasNextPage ? productVariants.pageInfo.endCursor : null;
  } while (after);

  if (!productId) throw new ShopifyGalleryError(404, "Shopify product not found");
  return productId;
}

async function fetchGallery(config, sku) {
  const id = await findProductId(config, sku);
  let imagesCount = 0;
  let firstImageUrl = null;
  let lastImageUrl = null;
  let after = null;

  do {
    const { product } = await queryShopify(config, GET_PRODUCT_MEDIA, { id, after });
    if (!product) throw new ShopifyGalleryError(404, "Shopify product not found");
    for (const media of product.media.nodes) {
      const url = media.image?.url;
      if (!url) continue;
      imagesCount++;
      firstImageUrl ??= url;
      lastImageUrl = url;
    }
    after = product.media.pageInfo.hasNextPage ? product.media.pageInfo.endCursor : null;
  } while (after);

  return { imagesCount, firstImageUrl, lastImageUrl };
}

async function getShopifyGallery(config, sku) {
  const key = JSON.stringify([config.country, config.shopifyStore, config.shopifyApiVersion, sku]);
  const cached = galleryCache.get(key);
  if (cached?.expiresAt > Date.now()) return cached.gallery;
  galleryCache.delete(key);

  if (pendingGalleries.has(key)) return pendingGalleries.get(key);
  const pending = fetchGallery(config, sku);
  pendingGalleries.set(key, pending);

  try {
    const gallery = await pending;
    if (galleryCache.size >= CACHE_MAX_ENTRIES) {
      galleryCache.delete(galleryCache.keys().next().value);
    }
    galleryCache.set(key, { gallery, expiresAt: Date.now() + CACHE_TTL_MS });
    return gallery;
  } finally {
    pendingGalleries.delete(key);
  }
}

module.exports = { getShopifyGallery, ShopifyGalleryError };
