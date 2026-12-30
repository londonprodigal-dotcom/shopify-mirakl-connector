import { query } from '../db/pool';
import { logger } from '../logger';

// In-memory cache: shopifySku ↔ miraklSku
let forwardMap = new Map<string, string>();  // shopify → mirakl
let reverseMap = new Map<string, string>();  // mirakl → shopify

export async function loadRemapCache(): Promise<void> {
  try {
    const result = await query<{ shopify_sku: string; mirakl_sku: string }>(
      `SELECT shopify_sku, mirakl_sku FROM sku_remap WHERE new_offer_created = TRUE`
    );
    const fwd = new Map<string, string>();
    const rev = new Map<string, string>();
    for (const row of result.rows) {
      fwd.set(row.shopify_sku, row.mirakl_sku);
      rev.set(row.mirakl_sku, row.shopify_sku);
    }
    forwardMap = fwd;
    reverseMap = rev;
    if (fwd.size > 0) {
      logger.info('SKU remap cache loaded', { count: fwd.size });
    }
  } catch (err) {
    // Table may not exist yet (migration hasn't run) — ignore
    logger.debug('SKU remap cache load skipped', { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Shopify SKU → Mirakl SKU (appends suffix if remapped) */
export function toMiraklSku(shopifySku: string): string {
  return forwardMap.get(shopifySku) ?? shopifySku;
}

/** Mirakl SKU → Shopify SKU (strips suffix if remapped) */
export function toShopifySku(miraklSku: string): string {
  return reverseMap.get(miraklSku) ?? miraklSku;
}

/**
 * Renames that every sync path honours (stock updates, reconcile delist,
 * resurrection poll, refunds). Older suffixes such as -V2 are deliberately left
 * out: some of those offers sit on the wrong product page, and honouring them
 * would put stock back on sale there.
 */
const SYNCED_SUFFIX = '-V3';

/** Shopify SKU → Mirakl SKU, for synced renames only. */
export function toSyncedMiraklSku(shopifySku: string): string {
  const mapped = forwardMap.get(shopifySku);
  return mapped?.endsWith(SYNCED_SUFFIX) ? mapped : shopifySku;
}

/** Mirakl SKU → Shopify SKU, for synced renames only. */
export function fromSyncedMiraklSku(miraklSku: string): string {
  return miraklSku.endsWith(SYNCED_SUFFIX) ? toShopifySku(miraklSku) : miraklSku;
}

export function getRemapCount(): number {
  return forwardMap.size;
}
