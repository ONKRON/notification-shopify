const { createHash, timingSafeEqual } = require("node:crypto");
const { getShopifyConfig, supportedCountries } = require("../config/shopify");
const { hasShopifyCredentials } = require("../services/shopifyAccessToken");
const {
  getShopifyGallery,
  ShopifyGalleryError,
} = require("../services/shopifyGallery");

function hashKey(key) {
  return createHash("sha256").update(key).digest();
}

async function datasheetGallery(req, res) {
  res.set("Cache-Control", "no-store");
  const expectedKey = process.env.DATASHEET_SERVICE_KEY;
  if (!expectedKey) {
    return res.status(503).json({ message: "Datasheet service key is not configured" });
  }

  const key = req.get("X-Datasheet-Service-Key");
  if (!key || !timingSafeEqual(hashKey(key), hashKey(expectedKey))) {
    return res.status(401).json({ message: "Invalid or missing datasheet service key" });
  }

  const { shop, sku } = req.query;
  const country = typeof shop === "string" ? shop.trim().toUpperCase() : "";
  if (!supportedCountries.includes(country)) {
    return res.status(400).json({ message: "Invalid or missing shop" });
  }
  if (typeof sku !== "string" || !sku.trim() || /[\u0000-\u001f\u007f]/.test(sku)) {
    return res.status(400).json({ message: "Invalid or missing sku" });
  }

  const config = getShopifyConfig(country);
  if (!config.shopifyStore || !hasShopifyCredentials(config)) {
    return res.status(503).json({ message: "Shopify access is not configured for this shop" });
  }

  try {
    return res.json({ shop: country.toLowerCase(), sku, ...await getShopifyGallery(config, sku) });
  } catch (error) {
    if (error instanceof ShopifyGalleryError) {
      if (error.retryAfter !== undefined) res.set("Retry-After", String(error.retryAfter));
      return res.status(error.status).json({ message: error.message });
    }

    console.error("Shopify datasheet gallery request failed", {
      country,
      upstreamStatus: error.response?.status,
    });
    return res.status(502).json({ message: "Failed to fetch the Shopify gallery" });
  }
}

module.exports = { datasheetGallery };
