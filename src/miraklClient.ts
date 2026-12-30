import * as fs from 'fs';
import * as path from 'path';
import FormData from 'form-data';
import axios, { AxiosInstance, AxiosError } from 'axios';
import { AppConfig } from './config';
import { MiraklImportStatus, MiraklOrder } from './types';
import { logger } from './logger';

// Mirakl import status strings returned by the API
// SENT = delivered to operator, awaiting catalog integration (products only)
type RawStatus = 'WAITING' | 'RUNNING' | 'SENT' | 'COMPLETE' | 'FAILED';

const POLL_INTERVAL_MS = 10_000;   // 10 seconds between polls
const POLL_TIMEOUT_MS  = 7_200_000; // 2 hours max wait (large catalogs can be slow)

// ─── MiraklClient ─────────────────────────────────────────────────────────────

export class MiraklClient {
  private readonly http: AxiosInstance;
  private readonly shopId: string | undefined;
  private readonly reportsDir: string;

  constructor(config: AppConfig) {
    this.shopId = config.mirakl.shopId;
    this.reportsDir = config.paths.reports;

    this.http = axios.create({
      baseURL: config.mirakl.baseUrl,
      headers: {
        // Mirakl uses bare API key, not Bearer
        Authorization: config.mirakl.apiKey,
        Accept: 'application/json',
      },
      timeout: 300_000, // 5 min — large CSV uploads can be slow
    });

    // Log all outgoing requests at debug level
    this.http.interceptors.request.use((req) => {
      logger.debug('Mirakl →', { method: req.method?.toUpperCase(), url: req.url });
      return req;
    });

    // Fail fast on errors — let job retry handle backoff (never block the worker thread)
    this.http.interceptors.response.use(
      (res) => res,
      (err: AxiosError) => {
        const status = err.response?.status;
        const body = JSON.stringify(err.response?.data ?? err.message).slice(0, 500);
        if (status === 429) {
          logger.warn('Mirakl 429 rate limited — job will retry later', { url: err.config?.url });
        } else {
          logger.error('Mirakl API error', { status, body });
        }
        return Promise.reject(err);
      }
    );
  }

  // ─── Shop ID query param ────────────────────────────────────────────────────

  private shopParam(): Record<string, string> {
    return this.shopId ? { shop_id: this.shopId } : {};
  }

  // ─── OF01 – upload offers file ──────────────────────────────────────────────

  /**
   * Upload a CSV file to the Mirakl OF01 (offer import) endpoint.
   * Returns the import_id for tracking.
   */
  async uploadOffersFile(csvPath: string): Promise<string | number> {
    logger.info('Uploading offers file to Mirakl OF01', { file: csvPath });

    const form = new FormData();
    form.append('file', fs.createReadStream(csvPath), {
      filename: path.basename(csvPath),
      contentType: 'text/csv',
    });

    const { data } = await this.http.post<{ import_id: string | number }>(
      '/api/offers/imports',
      form,
      {
        headers: {
          ...form.getHeaders(),
        },
        params: { ...this.shopParam(), import_mode: 'NORMAL' },
      }
    );

    const importId = data.import_id;
    logger.info('Offers upload accepted', { importId });
    return importId;
  }

  // ─── PA01 – upload products file ────────────────────────────────────────────

  /**
   * Upload a CSV file to the Mirakl product (PA01) endpoint.
   * Returns the import_id for tracking.
   */
  async uploadProductsFile(csvPath: string): Promise<string | number> {
    logger.info('Uploading products file to Mirakl PA01', { file: csvPath });

    const form = new FormData();
    form.append('file', fs.createReadStream(csvPath), {
      filename: path.basename(csvPath),
      contentType: 'text/csv',
    });

    const { data } = await this.http.post<{ import_id: string | number }>(
      '/api/products/imports',
      form,
      {
        headers: {
          ...form.getHeaders(),
        },
        params: this.shopParam(),
      }
    );

    const importId = data.import_id;
    logger.info('Products upload accepted', { importId });
    return importId;
  }

  // ─── Check PA01 import status (single call, no polling) ────────────────────

  async getProductImportStatus(importId: string | number): Promise<{
    importStatus: string;
    linesRead: number;
    linesOk: number;
    linesError: number;
    hasTransformationErrorReport: boolean;
    hasErrorReport: boolean;
    integration: {
      synchronized: number;
      rejected: number;
      invalid: number;
      wrongIdentifiers: number;
    } | null;
    raw: any;
  }> {
    const { data } = await this.http.get(`/api/products/imports/${importId}`, {
      params: this.shopParam(),
    });
    const det = data.integration_details;
    return {
      importStatus: data.import_status ?? data.status ?? 'UNKNOWN',
      linesRead:    data.transform_lines_read ?? data.lines_read ?? 0,
      linesOk:      data.transform_lines_in_success ?? data.lines_in_success ?? 0,
      linesError:   data.transform_lines_in_error ?? data.lines_in_error ?? 0,
      hasTransformationErrorReport: data.has_transformation_error_report ?? false,
      hasErrorReport: data.has_error_report ?? false,
      integration: det ? {
        synchronized:     det.products_successfully_synchronized ?? 0,
        rejected:         det.rejected_products ?? 0,
        invalid:          det.invalid_products ?? 0,
        wrongIdentifiers: det.products_with_wrong_identifiers ?? 0,
      } : null,
      raw: data,
    };
  }

  // ─── Fetch PA01 integration error report (per-product rejection reasons) ───

  async getIntegrationErrorReport(importId: string | number): Promise<string> {
    const { data } = await this.http.get<string>(
      `/api/products/imports/${importId}/error_report`,
      { params: this.shopParam(), responseType: 'text' }
    );
    return String(data);
  }

  // ─── Fetch PA01 transformation error report ───────────────────────────────

  async getTransformationErrorReport(importId: string | number): Promise<string> {
    const { data } = await this.http.get<string>(
      `/api/products/imports/${importId}/transformation_error_report`,
      { params: this.shopParam(), responseType: 'text' }
    );
    return String(data);
  }

  // ─── Poll for completion ────────────────────────────────────────────────────

  /**
   * Poll the import status endpoint until COMPLETE or FAILED (or timeout).
   */
  async pollUntilDone(
    importId: string | number,
    endpoint: 'offers' | 'products'
  ): Promise<MiraklImportStatus> {
    const url = `/api/${endpoint}/imports/${importId}`;
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    logger.info('Polling Mirakl import status', { importId, endpoint });

    while (Date.now() < deadline) {
      const { data } = await this.http.get<MiraklImportStatus>(url, {
        params: this.shopParam(),
      });

      // OF01 uses "status", PA01 uses "import_status"
      const status = ((data as any).status ?? (data as any).import_status ?? 'WAITING') as RawStatus;

      logger.info('Import status', {
        importId,
        status,
        linesRead: data.lines_read ?? (data as any).transform_lines_read,
        linesOk: data.lines_in_success ?? (data as any).transform_lines_in_success,
        linesError: data.lines_in_error ?? (data as any).transform_lines_in_error,
      });

      if (status === 'COMPLETE' || status === 'FAILED') {
        return data;
      }

      await sleep(POLL_INTERVAL_MS);
    }

    throw new Error(
      `Mirakl import ${importId} did not finish within ${POLL_TIMEOUT_MS / 1000}s`
    );
  }

  // ─── Download error report ──────────────────────────────────────────────────

  /**
   * Fetch the per-line error report for a completed (or failed) import
   * and save it to /reports/<timestamp>-<importId>-errors.csv
   */
  async downloadErrorReport(
    importId: string | number,
    endpoint: 'offers' | 'products'
  ): Promise<string> {
    const url = `/api/${endpoint}/imports/${importId}/error_report`;
    logger.info('Downloading error report', { importId, url });

    const { data } = await this.http.get<string>(url, {
      params: this.shopParam(),
      responseType: 'text',
    });

    if (!fs.existsSync(this.reportsDir)) {
      fs.mkdirSync(this.reportsDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename  = `${timestamp}-${importId}-${endpoint}-errors.csv`;
    const outPath   = path.join(this.reportsDir, filename);

    fs.writeFileSync(outPath, data, 'utf8');
    logger.info('Error report saved', { path: outPath });
    return outPath;
  }

  // ─── Delete offers (OF01 update-delete=delete) ─────────────────────────────────

  // The value must be the word 'delete': Mirakl reports 'D' as a successful line
  // but deletes nothing (import 72329854, offer_deleted: 0).
  async deleteOffers(skus: string[]): Promise<string | number> {
    const csv = '\uFEFF' + 'offer-sku\tupdate-delete\r\n' + skus.map(s => `${s}\tdelete`).join('\r\n') + '\r\n';
    const form = new FormData();
    form.append('file', Buffer.from(csv, 'utf8'), { filename: `delete-offers-${Date.now()}.csv`, contentType: 'text/csv' });
    const { data } = await this.http.post<{ import_id: string | number }>('/api/offers/imports', form, {
      headers: { ...form.getHeaders() },
      params: { ...this.shopParam(), import_mode: 'NORMAL' },
    });
    logger.info('Offer delete accepted', { importId: data.import_id, count: skus.length });
    return data.import_id;
  }

  // ─── Push a single-SKU stock update (used by inventory webhook) ────────────

  /**
   * Build a minimal OF01 CSV in memory and upload it immediately (single SKU).
   * For bulk corrections, use pushBatchUpdate() instead.
   */
  async pushStockUpdate(sku: string, quantity: number, price?: number, discountPrice?: number): Promise<string | number> {
    logger.info('Pushing stock update to Mirakl', { sku, quantity, price, discountPrice });

    // Build a minimal CSV in memory — include price columns when provided
    let csvContent: string;
    if (price !== undefined) {
      const dpVal = (discountPrice !== undefined && discountPrice > 0) ? discountPrice.toFixed(2) : '';
      csvContent = `offer-sku\tquantity\tprice\tdiscount-price\tupdate-delete\r\n${sku}\t${quantity}\t${price.toFixed(2)}\t${dpVal}\tU\r\n`;
    } else {
      csvContent = `offer-sku\tquantity\tupdate-delete\r\n${sku}\t${quantity}\tU\r\n`;
    }
    const csvBuffer  = Buffer.from('\uFEFF' + csvContent, 'utf8');

    const form = new FormData();
    form.append('file', csvBuffer, {
      filename:    `stock-${sku}-${Date.now()}.csv`,
      contentType: 'text/csv',
    });

    const { data } = await this.http.post<{ import_id: string | number }>(
      '/api/offers/imports',
      form,
      { headers: { ...form.getHeaders() }, params: { ...this.shopParam(), import_mode: 'NORMAL' } }
    );

    logger.info('Stock update accepted by Mirakl', { importId: data.import_id, sku });
    return data.import_id;
  }

  /**
   * Push a batch of stock/price corrections in a single OF01 CSV upload.
   * Much more efficient than individual pushStockUpdate calls.
   */
  async pushBatchUpdate(
    corrections: Array<{ sku: string; quantity: number; price?: number; discountPrice?: number }>
  ): Promise<string | number> {
    if (corrections.length === 0) return 0;

    logger.info('Pushing batch stock/price update to Mirakl', { count: corrections.length });

    const hasPrice = corrections.some(c => c.price !== undefined);
    const header = hasPrice
      ? 'offer-sku\tquantity\tprice\tdiscount-price\tupdate-delete'
      : 'offer-sku\tquantity\tupdate-delete';

    const rows = corrections.map(c => {
      if (hasPrice) {
        const dp = (c.discountPrice !== undefined && c.discountPrice > 0) ? c.discountPrice.toFixed(2) : '';
        // Mirakl requires price on every row when column is present — use 0 placeholder for qty-only
        const p = c.price !== undefined ? c.price.toFixed(2) : '';
        return `${c.sku}\t${c.quantity}\t${p}\t${dp}\tU`;
      }
      return `${c.sku}\t${c.quantity}\tU`;
    });

    const csvContent = '\uFEFF' + header + '\r\n' + rows.join('\r\n') + '\r\n';
    const csvBuffer = Buffer.from(csvContent, 'utf8');

    const form = new FormData();
    form.append('file', csvBuffer, {
      filename: `batch-update-${Date.now()}.csv`,
      contentType: 'text/csv',
    });

    const { data } = await this.http.post<{ import_id: string | number }>(
      '/api/offers/imports',
      form,
      { headers: { ...form.getHeaders() }, params: { ...this.shopParam(), import_mode: 'NORMAL' } }
    );

    logger.info('Batch update accepted by Mirakl', { importId: data.import_id, count: corrections.length });

    // Poll for result to detect silent failures
    try {
      const result = await this.pollUntilDone(data.import_id, 'offers');
      logger.info('Batch update result', {
        importId: data.import_id,
        linesOk: result.lines_in_success,
        linesError: result.lines_in_error,
      });
      if (result.lines_in_error > 0) {
        logger.warn('Batch update had errors', {
          importId: data.import_id,
          linesOk: result.lines_in_success,
          linesError: result.lines_in_error,
          total: corrections.length,
        });
      }
    } catch (err) {
      logger.warn('Could not poll batch update result', { error: err instanceof Error ? err.message : String(err) });
    }

    return data.import_id;
  }

  // ─── Fetch a single Mirakl order by ID (OR11) ────────────────────────────

  async getOrder(orderId: string): Promise<MiraklOrder> {
    const { data } = await this.http.get<{ orders: MiraklOrder[] }>('/api/orders', {
      params: { ...this.shopParam(), order_ids: orderId },
    });

    const order = data.orders?.[0];
    if (!order) throw new Error(`Mirakl order not found: ${orderId}`);
    return order;
  }

  // ─── Fetch all offers via async export (OF52 → OF53 → OF54) ────────────────
  // Replaces synchronous GET /api/offers pagination which triggers 429 rate limits.
  // See: https://help.mirakl.com/docs/sellers/offer-apis-list

  async fetchAllOffers(): Promise<Array<{ sku: string; quantity: number; price: number }>> {
    // OF52 — Request async offer export (POST /api/offers/export/async)
    logger.info('Requesting async offer export (OF52)');
    const { data: exportData } = await this.http.post<{ tracking_id: string }>(
      '/api/offers/export/async',
      {},
      { headers: { 'Content-Type': 'application/json' } }
    );
    const trackingId = exportData.tracking_id;
    logger.info('Offer export requested', { trackingId });

    // OF53 — Poll until export is complete (GET /api/offers/export/async/status/{tracking_id})
    const maxPollMs = 300_000; // 5 min max wait
    const pollIntervalMs = 10_000; // Mirakl max: every 10s, recommended: every 60s
    const startedAt = Date.now();

    let downloadUrls: string[] = [];

    while (true) {
      const { data: status } = await this.http.get<{ status: string; urls?: string[]; error?: { code: string; detail: string } }>(
        `/api/offers/export/async/status/${trackingId}`
      );

      if (status.status === 'COMPLETED') {
        downloadUrls = status.urls ?? [];
        logger.info('Offer export complete', { trackingId, chunks: downloadUrls.length });
        break;
      }

      if (status.status === 'FAILED') {
        throw new Error(`Offer export failed (OF53): ${status.error?.detail ?? 'unknown error'}`);
      }

      if (Date.now() - startedAt > maxPollMs) {
        throw new Error(`Offer export timed out after ${maxPollMs / 1000}s (status: ${status.status})`);
      }

      logger.info('Offer export still processing', { trackingId, status: status.status });
      await new Promise(r => setTimeout(r, pollIntervalMs));
    }

    if (downloadUrls.length === 0) {
      logger.warn('Offer export returned no download URLs', { trackingId });
      return [];
    }

    // OF54 — Download each chunk (URLs returned by OF53)
    const offers: Array<{ sku: string; quantity: number; price: number }> = [];

    for (const url of downloadUrls) {
      logger.info('Downloading offer export chunk (OF54)', { url: url.substring(0, 100) });
      const { data: csvData } = await this.http.get<string>(url, {
        responseType: 'text' as const,
      });

      // Parse CSV (semicolon-delimited, first row is headers)
      const lines = csvData.split(/\r?\n/).filter(l => l.trim());
      if (lines.length < 2) continue;

      const delimiter = lines[0].includes('\t') ? '\t' : ';';
      const headers = lines[0].split(delimiter).map(h => h.replace(/^"|"$/g, '').toLowerCase().trim());
      const skuIdx = headers.findIndex(h => h === 'shop-sku');
      const qtyIdx = headers.findIndex(h => h === 'quantity');
      const priceIdx = headers.findIndex(h => h === 'price');

      if (skuIdx < 0 || priceIdx < 0) {
        logger.error('Offer export CSV missing required columns', { headers: headers.slice(0, 20) });
        throw new Error('Offer export CSV missing shop-sku or price column');
      }

      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(delimiter).map(c => c.replace(/^"|"$/g, ''));
        const sku = cols[skuIdx] ?? '';
        if (!sku) continue;
        offers.push({
          sku,
          quantity: qtyIdx >= 0 ? parseInt(cols[qtyIdx] ?? '0', 10) : 0,
          price: parseFloat(cols[priceIdx] ?? '0'),
        });
      }
    }

    logger.info('Offer export parsed', { trackingId, offerCount: offers.length });
    return offers;
  }

  // ─── CM11 – Export Source Product Data Sheet status ─────────────────────────

  /**
   * Fetch product integration statuses via CM11.
   * Returns per-product LIVE/NOT_LIVE status with rejection details.
   * Use updatedSince for delta exports (recommended every 15 min).
   */
  async fetchProductStatuses(updatedSince?: string): Promise<{
    live: number;
    notLive: number;
    errors: Record<string, number>;
    products: Array<{ sku: string; ean: string; status: string; error?: string }>;
  }> {
    const params: Record<string, string | number> = { max: 100 };
    if (updatedSince) params.updated_since = updatedSince;

    let live = 0, notLive = 0;
    const errorCounts: Record<string, number> = {};
    const products: Array<{ sku: string; ean: string; status: string; error?: string }> = [];
    let offset = 0;

    while (true) {
      params.offset = offset;
      const { data } = await this.http.get('/api/mcm/products/sources/status/export', { params });

      const items = Object.values(data).filter(
        (x): x is Record<string, unknown> => typeof x === 'object' && x !== null && 'status' in x
      );
      if (items.length === 0) break;

      for (const p of items) {
        const sku = String(p.provider_unique_identifier ?? '');
        const ean = (p.unique_identifiers as Array<{ code: string; value: string }> | undefined)
          ?.find(u => u.code === 'EAN')?.value ?? '';
        const status = String(p.status ?? '');

        if (status === 'LIVE') {
          live++;
          products.push({ sku, ean, status });
        } else {
          notLive++;
          const errors = p.errors as Array<{ rejection_details?: { message?: string }; message?: string }> | undefined;
          const detail = errors?.[0]?.rejection_details?.message ?? errors?.[0]?.message ?? 'unknown';
          // Group by first 80 chars of error
          const key = detail.substring(0, 80);
          errorCounts[key] = (errorCounts[key] ?? 0) + 1;
          products.push({ sku, ean, status, error: detail.substring(0, 200) });
        }
      }

      if (items.length < 100) break;
      offset += 100;

      // Rate limit: pause between pages
      await new Promise(r => setTimeout(r, 2000));
    }

    return { live, notLive, errors: errorCounts, products };
  }

  // ─── Fetch recent orders (paginated) ─────────────────────────────────────────

  async fetchRecentOrders(since: string): Promise<MiraklOrder[]> {
    const orders: MiraklOrder[] = [];
    let offset = 0;
    const max = 50;
    const orderStates = 'WAITING_DEBIT_PAYMENT,WAITING_ACCEPTANCE,SHIPPING,SHIPPED,TO_COLLECT,RECEIVED';

    while (true) {
      const { data } = await this.http.get('/api/orders', {
        params: { ...this.shopParam(), max, offset, start_date: since, order_state_codes: orderStates },
      });
      const batch = data.orders ?? [];
      orders.push(...batch);
      if (batch.length < max) break;
      offset += max;
    }

    return orders;
  }

  // ─── OR23 – Update tracking info for a shipment ─────────────────────────────

  /**
   * Send tracking information to Mirakl for an order.
   * PUT /api/orders/{order_id}/tracking
   */
  async updateTracking(
    orderId: string,
    orderLineId: string,
    trackingNumber: string,
    carrierCode: string,
    carrierName: string,
    carrierUrl: string
  ): Promise<void> {
    logger.info('OR23 – Sending tracking to Mirakl', { orderId, trackingNumber, carrierCode });
    await this.http.put(`/api/orders/${orderId}/tracking`, {
      carrier_code:    carrierCode,
      carrier_name:    carrierName,
      tracking_number: trackingNumber,
      tracking_url:    carrierUrl,
    });
    logger.info('OR23 – Tracking sent successfully', { orderId });
  }

  // ─── OR24 – Confirm shipment ───────────────────────────────────────────────

  /**
   * Confirm that an order has been shipped on Mirakl.
   * PUT /api/orders/{order_id}/ship
   */
  async confirmShipment(orderId: string): Promise<void> {
    logger.info('OR24 – Confirming shipment on Mirakl', { orderId });
    try {
      await this.http.put(`/api/orders/${orderId}/ship`, {});
      logger.info('OR24 – Shipment confirmed', { orderId });
    } catch (err) {
      // Idempotent: if the order is already SHIPPED on Mirakl (e.g. operator
      // marked it shipped manually, or OR23 tracking auto-progressed it),
      // treat as success rather than dead-lettering. Mirakl returns:
      //   "Cannot mark the order with id 'X' to the new status. Current status
      //    is 'SHIPPED', expected is one of '[SHIPPING]'."
      const e = err as { isAxiosError?: boolean; response?: { status?: number; data?: { message?: string } } };
      const msg = e?.response?.data?.message ?? '';
      if (e?.response?.status === 400 && /current status is 'shipped'/i.test(msg)) {
        logger.info('OR24 – Order already SHIPPED on Mirakl, treating as success', { orderId });
        return;
      }
      throw err;
    }
  }

  // ─── OR29 – Create refunds on order lines ─────────────────────────────────

  /**
   * Request refunds on Mirakl. Replaces the deprecated OR28 POST
   * /api/orders/{order_id}/refund (returns 410 Gone). OR29 is the current
   * multi-order refund endpoint: PUT /api/orders/refund.
   */
  async requestRefund(
    orderId: string,
    lines: Array<{
      orderLineId: string;
      quantity: number;
      amount: number;
      currencyIsoCode: string;
      reasonCode?: string;
      shippingAmount?: number;
    }>
  ): Promise<void> {
    logger.info('OR29 – Requesting refund on Mirakl', { orderId, lineCount: lines.length });
    // Mirakl OR29 requires shipping_amount on every refund line, even when
    // refunding line-only — omitting it returns 400 "Invalid value for field
    // 'refunds[0].shippingAmount'. The field cannot be empty." Default to 0.
    await this.http.put('/api/orders/refund', {
      refunds: lines.map(l => ({
        order_line_id:     l.orderLineId,
        quantity:          l.quantity,
        amount:            l.amount,
        currency_iso_code: l.currencyIsoCode,
        reason_code:       l.reasonCode ?? '17',
        shipping_amount:   l.shippingAmount ?? 0,
      })),
    });
    logger.info('OR29 – Refund requested successfully', { orderId });
  }

  // ─── Convenience: upload + wait + handle errors ────────────────────────────

  async importAndWait(
    csvPath: string,
    type: 'offers' | 'products'
  ): Promise<MiraklImportStatus> {
    const importId =
      type === 'offers'
        ? await this.uploadOffersFile(csvPath)
        : await this.uploadProductsFile(csvPath);

    const status = await this.pollUntilDone(importId, type);

    if (status.lines_in_error > 0 || status.status === 'FAILED') {
      logger.warn('Import completed with errors – fetching error report', {
        importId,
        linesInError: status.lines_in_error,
      });
      try {
        const reportPath = await this.downloadErrorReport(importId, type);
        logger.warn('Review error report', { reportPath });
      } catch (err) {
        logger.error('Could not download error report', { error: String(err) });
      }
    }

    return status;
  }
}

// ─── Utility ──────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
