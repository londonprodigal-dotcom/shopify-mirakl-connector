import { loadConfig } from '../../config';
import { MiraklClient } from '../../miraklClient';
import { query } from '../../db/pool';
import { loadRemapCache } from '../../utils/skuRemap';
import { logger } from '../../logger';

const MAX_SKUS = 50;

/**
 * One-shot: delete an explicit list of Mirakl offers (OF01 update-delete=delete).
 *
 * An offer stays bound to the EAN it was created with, so when a Shopify
 * barcode is corrected afterwards the offer keeps selling on the old product's
 * page. The only fix is to delete it and let batch_sync create a fresh one.
 *
 * Payload: { skus: string[] (exact Mirakl offer SKUs, incl. any -V2 suffix),
 *            clearRemap?: string[] (Shopify SKUs whose sku_remap row goes too),
 *            dryRun?: boolean (default TRUE) }
 *
 * Refuses the whole run if any listed offer still has stock.
 */
export async function handleDeleteOffers(payload: Record<string, unknown>): Promise<void> {
  const skus = parseSkuList(payload.skus, 'skus');
  const clearRemap = payload.clearRemap === undefined ? [] : parseSkuList(payload.clearRemap, 'clearRemap');
  const dryRun = payload.dryRun !== false;
  if (skus.length === 0) throw new Error('delete_offers requires a non-empty skus array');
  if (skus.length > MAX_SKUS) throw new Error(`delete_offers takes at most ${MAX_SKUS} SKUs, got ${skus.length}`);

  const mirakl = new MiraklClient(loadConfig());

  const offers = await mirakl.fetchAllOffers();
  if (offers.length === 0) throw new Error('delete_offers: offer export came back empty, cannot check stock');
  const listed = new Set(skus);
  const inStock = offers.filter(o => listed.has(o.sku) && o.quantity > 0);
  if (inStock.length > 0) {
    throw new Error(`delete_offers refused: still in stock: ${inStock.map(o => `${o.sku}=${o.quantity}`).join(', ')}`);
  }

  const summary: Record<string, unknown> = { at: new Date().toISOString(), dryRun, skus, clearRemap };
  if (!dryRun) {
    const importId = await mirakl.deleteOffers(skus);
    const result = await mirakl.pollUntilDone(importId, 'offers');
    summary.importId = importId;
    summary.linesOk = result.lines_in_success ?? 0;
    summary.linesError = result.lines_in_error ?? 0;
    summary.offersDeleted = result.offer_deleted ?? 0;

    // Trust Mirakl's deleted count, not the line count. Keep the remap unless
    // every offer went: the suffixed offer may still exist.
    const allDeleted = summary.offersDeleted === skus.length;
    summary.allDeleted = allDeleted;
    if (allDeleted && clearRemap.length > 0) {
      const removed = await query(`DELETE FROM sku_remap WHERE shopify_sku = ANY($1)`, [clearRemap]);
      summary.remapRemoved = removed.rowCount;
      await loadRemapCache();
    }
  }

  logger.info('[delete_offers] Done', summary);
  await query(
    `INSERT INTO sync_state (key, value) VALUES ('last_delete_offers', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
    [JSON.stringify(summary)]
  );
}

function parseSkuList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some(s => typeof s !== 'string' || !/^[\w.-]+$/.test(s))) {
    throw new Error(`delete_offers: ${name} must be an array of plain SKUs`);
  }
  return [...new Set(value as string[])];
}
