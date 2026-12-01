/**
 * Worker queue job types and payload definitions.
 *
 * These types describe the jobs that flow through the background worker
 * queue (see `./queue.ts`). Each `JobType` maps to a processor in
 * `./processors.ts` and to a strongly-typed data payload.
 */

// ---------------------------------------------------------------------------
// Job types & priority
// ---------------------------------------------------------------------------

export type JobType =
  | 'product.fetch'
  | 'product.search'
  | 'price.update'
  | 'price.refresh'
  | 'product.validate'
  | 'cache.invalidate'
  | 'data.sync'
  | 'image.process'
  | 'ai.analyze';

export type JobPriority = 'low' | 'normal' | 'high' | 'critical';

// ---------------------------------------------------------------------------
// Generic job definition & result
// ---------------------------------------------------------------------------

/**
 * A job definition submitted to the queue. The `data` field is
 * discriminated by `type` — see the per-type payload interfaces below.
 */
export interface JobDefinition<T = unknown> {
  /** Discriminant: identifies which processor handles this job. */
  type: JobType;
  /** Strongly-typed payload for the job. */
  data: T;
  /** Queue priority. Lower-priority jobs run first when the queue is busy. */
  priority?: JobPriority;
  /** Maximum number of attempts (including the first) before moving to DLQ. */
  attempts?: number;
  /** Base backoff delay (ms) between retries; exponential backoff is applied. */
  backoffMs?: number;
  /** Delay (ms) before the job becomes eligible to run. */
  delayMs?: number;
  /**
   * Idempotency key. When provided, the queue drops duplicate jobs that
   * share the same key, preventing redundant processing.
   */
  idempotencyKey?: string;
}

/**
 * The result returned by a job processor.
 */
export interface JobResult {
  success: boolean;
  /** Number of records/items processed by the job. */
  processed: number;
  /** Non-fatal errors encountered during processing (job may still succeed). */
  errors?: string[];
  /**
   * Phase 3 (G10) — ISO time of the actual provider fetch that
   * produced this result. `price.refresh` sets it to the fetch
   * start of the latest successful source fetch — the same
   * observation time the price-history point carries. Absent when
   * no fetch succeeded. Callers must NEVER substitute the
   * processing time: a result without fetchedAt means "no check
   * time is known", and no verification stamp may be written
   * from it.
   */
  fetchedAt?: string;
  /** Optional provider/processor-specific metadata. */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Per-job-type data payloads
// ---------------------------------------------------------------------------

/** `product.fetch` — search a provider for products matching a query. */
export interface ProductFetchJobData {
  query: string;
  retailerSlug?: string;
  limit?: number;
}

/** `product.search` — search providers for products matching a query. */
export interface ProductSearchJobData {
  query: string;
  retailerSlug?: string;
  limit?: number;
}

/** `price.update` — record a new price point for a product/retailer pair. */
export interface PriceUpdateJobData {
  productId: string;
  retailerId: string;
  price: number;
  currency: string;
  availability?: string;
  url?: string;
}

/** `price.refresh` — re-fetch the current price for a product from its source. */
export interface PriceRefreshJobData {
  productId: string;
  /** Optional retailer filter; when omitted, refreshes all retailers for the product. */
  retailerId?: string;
}

/** `product.validate` — check data freshness and flag stale products. */
export interface ProductValidateJobData {
  /** Product ID to validate. When omitted, a batch of products is validated. */
  productId?: string;
  /** Max batch size when validating multiple products. */
  batchSize?: number;
}

/** `cache.invalidate` — clear cache entries matching a glob-style pattern. */
export interface CacheInvalidateJobData {
  /** Glob-style pattern, e.g. `product:*` or `price-history:*`. */
  pattern: string;
}

/** `data.sync` — full sync from a configured data source. */
export interface DataSyncJobData {
  /** The `data_sources.id` to sync from. */
  dataSourceId: string;
  /** Optional provider key override; otherwise the source's provider is used. */
  providerKey?: string;
}

/** `image.process` — process images for a product (resize, dedupe, validate). */
export interface ImageProcessJobData {
  productId: string;
  /** Optional list of image URLs to process; defaults to the product's stored images. */
  imageUrls?: string[];
}

/**
 * `ai.analyze` — expensive AI visual analysis for one image/caption
 * (Section 19, Phase 8, §12 #12).
 *
 * This is the ONE analysis expensive enough to run as a job: a
 * visual scan is up to two Hugging Face Inference calls (BLIP
 * captioning of the fetched image, then a CLIP/MiniLM embedding)
 * plus two catalog RPCs, each HF call with a 30s timeout — the
 * only AI work that can approach the 60s serverless cap. Every
 * other AI analysis is a deterministic in-memory computation over
 * already-recorded DB rows (summary, deals, prediction,
 * comparison, recommendations) or a single cached HTTP call
 * (SerpAPI web search, 24h/7d cache) and stays inline — see
 * `docs/ai-background-jobs.md` for the full cost table.
 *
 * At least one of `imageUrl` / `caption` is required. The job
 * result's `metadata` carries the outcome (caption, embedding
 * space, matched products); there is no durable results table —
 * no migration is created by this phase — so the result is read
 * back via `getJobResult(jobId)` (last 100 jobs, this instance)
 * and the caption/embedding are left in the §12 #11 visual-search
 * cache, warming the next live request for the same image.
 */
export interface AiAnalyzeJobData {
  /** Public image URL to caption, then embed and match. */
  imageUrl?: string;
  /** Plain-text caption to embed and match directly (no captioning call). */
  caption?: string;
  /** Max catalog matches to return (1–10, default 5). */
  limit?: number;
  /**
   * Prefer the CLIP embedding space when the CLIP table has rows.
   * Defaults to true; the processor falls back to MiniLM when the
   * CLIP table is empty/missing or the CLIP match returns nothing.
   */
  preferClip?: boolean;
}

// ---------------------------------------------------------------------------
// Job data payload union (for typed processors)
// ---------------------------------------------------------------------------

export type JobDataMap = {
  'product.fetch': ProductFetchJobData;
  'product.search': ProductSearchJobData;
  'price.update': PriceUpdateJobData;
  'price.refresh': PriceRefreshJobData;
  'product.validate': ProductValidateJobData;
  'cache.invalidate': CacheInvalidateJobData;
  'data.sync': DataSyncJobData;
  'image.process': ImageProcessJobData;
  'ai.analyze': AiAnalyzeJobData;
};
