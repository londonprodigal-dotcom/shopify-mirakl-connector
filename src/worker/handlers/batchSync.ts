import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, loadMappingConfig } from '../../config';
import { ShopifyClient } from '../../shopifyClient';
import { MiraklClient } from '../../miraklClient';
import { loadTemplates } from '../../templates/templateReader';
import { mapProductToRows, normaliseHeaderKey } from '../../mappers/productMapper';
import { mapOfferToRows } from '../../mappers/offerMapper';
import { writeCsv } from '../../exporters/csvExporter';
import { MiraklRow } from '../../types';
import { query } from '../../db/pool';
import { logger } from '../../logger';
import { toMiraklSku } from '../../utils/skuRemap';

/**
 * Full PA01 + OF01 sync running entirely on Railway.
 * Fetches all Shopify products, maps to Mirakl templates, uploads PA01,
 * polls until complete, then uploads OF01.
 *
 * Triggered via: admin endpoint or scheduled job.
 *
 * Accepts optional `payload.skuFilter: string[]` — when present, restricts the
 * PA01 batch to products that contain at least one variant SKU in the filter.
 * Used by `admin bulk-resubmit-broken-listings` to surgically re-submit the
 * broken-listings set without resubmitting the entire Louche catalogue.
 *
 * With `payload.exactSkus: true`, offers (price + stock) go out ONLY for the SKUs
 * in the filter, not their sister sizes. Product rows still cover the whole style.
 */
export async function handleBatchSync(payload: Record<string, unknown>): Promise<void> {
  const skuFilter = Array.isArray(payload.skuFilter)
    ? new Set((payload.skuFilter as unknown[]).filter((s): s is string => typeof s === 'string'))
    : null;
  const exactSkus = payload.exactSkus === true;
  if (exactSkus && !skuFilter?.size) throw new Error('[batch_sync] exactSkus needs a non-empty skuFilter');
  const config = loadConfig();
  const mapping = loadMappingConfig();
  const shopify = new ShopifyClient(config);
  const mirakl = new MiraklClient(config);

  // Use temp dir on Railway (not local PC)
  const tmpDir = path.join(os.tmpdir(), 'mirakl-sync-' + Date.now());
  fs.mkdirSync(tmpDir, { recursive: true });

  logger.info('[batch_sync] Starting full resync on Railway', { tmpDir });

  try {
    // ─── Load templates ───────────────────────────────────────────────────
    const templatesPath = process.env.TEMPLATES_PATH ?? config.paths.templates;
    const templates = await loadTemplates(templatesPath);
    const isCombined = templates.combined !== null;

    if (!templates.products && !templates.offers && !templates.combined) {
      throw new Error(`No valid templates in: ${templatesPath}`);
    }

    let outputHeaders: string[];
    if (isCombined && templates.combined) {
      outputHeaders = templates.combined.headers;
    } else if (templates.products) {
      outputHeaders = templates.products.headers;
    } else {
      throw new Error('No product template headers available');
    }

    const skuIdx = outputHeaders.findIndex(h => h.toLowerCase() === 'sku');
    const productHeaders = skuIdx > 0 ? outputHeaders.slice(0, skuIdx) : outputHeaders;
    const offerHeaders = skuIdx > 0 ? outputHeaders.slice(skuIdx) : (templates.offers?.headers ?? []);

    // ─── Fetch all Shopify products ───────────────────────────────────────
    let products = await shopify.fetchAllProducts();
    logger.info(`[batch_sync] Fetched ${products.length} products`);

    if (skuFilter) {
      const before = products.length;
      products = products.filter(p => p.variants.some(v => v.sku && skuFilter.has(v.sku)));
      logger.info(`[batch_sync] skuFilter active — ${before} → ${products.length} products`, {
        filterSize: skuFilter.size,
      });
    }

    if (products.length === 0) {
      logger.info('[batch_sync] No products to sync');
      return;
    }

    // ─── Map to Mirakl rows ──────────────────────────────────────────────
    const allProductRows: MiraklRow[] = [];
    let allOfferRows: MiraklRow[] = [];
    let skipped = 0;
    let failed = 0;

    for (const product of products) {
      try {
        const pRows = mapProductToRows(product, productHeaders, mapping, config.imageProxyBaseUrl);
        const oRows = offerHeaders.length > 0 ? mapOfferToRows(product, offerHeaders, mapping, false) : [];

        if (pRows.length === 0) { skipped++; continue; }

        allProductRows.push(...pRows);
        allOfferRows.push(...oRows);
      } catch (err) {
        failed++;
        logger.error('[batch_sync] Failed to map product', {
          title: product.title,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (exactSkus && skuFilter) {
      allOfferRows = keepExactOffers(allOfferRows, offerHeaders, skuFilter);
    }

    logger.info('[batch_sync] Mapping complete', {
      productRows: allProductRows.length,
      offerRows: allOfferRows.length,
      skipped,
      failed,
    });

    // ─── Write CSVs to temp dir ──────────────────────────────────────────
    const productCsvPath = writeCsv(productHeaders, allProductRows, {
      outputDir: tmpDir,
      filename: 'products',
      delimiter: ';',
    });

    let offerCsvPath: string | null = null;
    if (offerHeaders.length > 0 && allOfferRows.length > 0) {
      offerCsvPath = writeCsv(offerHeaders, allOfferRows, {
        outputDir: tmpDir,
        filename: 'offers',
        delimiter: ';',
      });
    }

    // ─── Upload PA01 ─────────────────────────────────────────────────────
    logger.info('[batch_sync] Uploading PA01 products...');
    const pa01ImportId = await mirakl.uploadProductsFile(productCsvPath);
    logger.info('[batch_sync] PA01 accepted', { importId: pa01ImportId });

    // Store offers CSV content in Postgres as JSON string (value column is jsonb)
    if (offerCsvPath) {
      const offersCsvContent = fs.readFileSync(offerCsvPath, 'utf8');
      await query(
        `INSERT INTO sync_state (key, value) VALUES ('pending_offers_csv', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
        [JSON.stringify(offersCsvContent)]
      );
      logger.info('[batch_sync] Offers CSV stored in DB for check_import', { bytes: offersCsvContent.length });
    }

    // Save pending import state to DB (for check_import worker to pick up)
    await query(
      `INSERT INTO sync_state (key, value) VALUES ('pending_product_import', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify({
        importId: pa01ImportId,
        offersCsvPath: '__DB__', // Marker: read from pending_offers_csv in sync_state
        uploadedAt: new Date().toISOString(),
      })]
    );

    logger.info('[batch_sync] PA01 import saved to DB — check_import worker will poll and upload OF01 when ready', {
      importId: pa01ImportId,
    });

    // Record sync run
    await query(
      `INSERT INTO sync_state (key, value) VALUES ('last_batch_sync', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify({
        at: new Date().toISOString(),
        products: products.length,
        productRows: allProductRows.length,
        offerRows: allOfferRows.length,
        pa01ImportId,
        skipped,
        failed,
      })]
    );
  } finally {
    // Clean up temp files
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* ignore cleanup errors */ }
  }
}

/** Offer rows for exactly the listed Shopify SKUs; throws if any is missing. */
export function keepExactOffers(rows: MiraklRow[], headers: string[], skus: Set<string>): MiraklRow[] {
  const skuKey = headers.find(h => normaliseHeaderKey(h) === 'sku');
  if (!skuKey) throw new Error('[batch_sync] exactSkus: offer template has no sku column');
  const wanted = new Set([...skus].map(toMiraklSku));
  const kept = rows.filter(r => wanted.has(String(r[skuKey] ?? '')));
  if (kept.length !== wanted.size) {
    throw new Error(`[batch_sync] exactSkus: expected ${wanted.size} offers, mapped ${kept.length}`);
  }
  return kept;
}
