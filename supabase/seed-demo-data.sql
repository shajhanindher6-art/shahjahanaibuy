-- SmartBuy AI — demo seed data for the 10 existing products
-- =====================================================================
-- HOW TO RUN (once only):
--   Supabase Dashboard -> your project -> SQL Editor -> New query ->
--   paste this whole file -> Run.
--   No keys or secrets are needed; this only inserts public demo rows.
--
-- WHAT IT FILLS:
--   merchants AND retailers (Amazon, Best Buy — note: price_history
--   links to retailers, while merchant_products links to merchants;
--   the two tables are separate in this schema, so both are seeded),
--   merchant_products (2 merchants per product), price_history (4
--   recent points per product, so the Price History chart, price
--   tracking and the compare "Retailers" count stop showing empty),
--   deals (6 active deals, so /deals stops showing "No deals found"),
--   coupons and per-product cashback offers (so the Savings tab has
--   content).
--
-- IMPORTANT — READ BEFORE RUNNING:
--   * The prices below are DEMO/placeholder launch prices, not live
--     retailer prices. Replace them with a real merchant feed (or
--     manual updates) before presenting them as live prices.
--   * Merchants and merchant_products are idempotent (ON CONFLICT).
--     price_history, deals and cashback rows are deduplicated with
--     NOT EXISTS guards (Section 20, #11): re-running this file
--     inserts zero new rows for them (a matching row already
--     exists), so the seed is safe to re-run — it will not
--     duplicate price points, deals, or cashback offers. Coupons
--     are idempotent via ON CONFLICT (code). Run it once, then
--     check the counts at the bottom; a second run must change
--     nothing.
--   * Product rows are looked up by slug, so this works with the
--     existing seeded catalog regardless of its UUIDs.
-- =====================================================================

-- 1. Merchants and retailers -------------------------------------------
INSERT INTO merchants (name, slug, website_url, status, active)
VALUES
  ('Amazon', 'amazon', 'https://www.amazon.com', 'active', true),
  ('Best Buy', 'best-buy', 'https://www.bestbuy.com', 'active', true)
ON CONFLICT (slug) DO NOTHING;

-- Retailers is a separate table from merchants, and price_history
-- references retailers(id) — so seed the same two names here too.
INSERT INTO retailers (name, slug, website_url, active, country)
VALUES
  ('Amazon', 'amazon', 'https://www.amazon.com', true, 'US'),
  ('Best Buy', 'best-buy', 'https://www.bestbuy.com', true, 'US')
ON CONFLICT (slug) DO NOTHING;

-- Pre-flight guard (Phase 2, 2026-11-24, orphan prevention): FAIL
-- LOUDLY unless all 10 catalog slugs exist as live (not
-- soft-deleted) products. The merchant_products inserts below
-- resolve product IDs by slug join, so a missing or partial
-- catalog would silently match fewer products — and, after a
-- product regeneration, ON CONFLICT (merchant_id, product_id)
-- would insert a second set of rows under the new UUIDs instead
-- of updating the old ones (the exact 31-Oct → 2-Nov failure:
-- 20 rows became 40). Run seed-products.sql first; never run
-- this seed against a different product generation.
DO $$
DECLARE
  matched int;
BEGIN
  SELECT count(*) INTO matched FROM products
  WHERE deleted_at IS NULL
    AND slug IN ('macbook-air-13','galaxy-s24-ultra','sony-wh-1000xm5','dell-xps-13',
                 'lenovo-thinkpad-x1','bose-quietcomfort-ultra','canon-eos-r10',
                 'gopro-hero12','garmin-venu-3','logitech-mx-master-3s');
  IF matched <> 10 THEN
    RAISE EXCEPTION 'seed pre-flight failed: expected 10 live catalog products, found % — run seed-products.sql first and do not run this seed against a different product generation', matched;
  END IF;
END $$;

-- 2. Merchant products --------------------------------------------------
-- Base demo prices: MacBook 999, Galaxy 1199, Sony 399, Dell 1099,
-- Lenovo 1399, Bose 429, Canon 979, GoPro 399, Garmin 449, Logitech 99.
-- Best Buy is priced ~2% above Amazon for comparison purposes.
INSERT INTO merchant_products
  (product_id, merchant_id, price, compare_at_price, availability, in_stock, last_synced_at)
SELECT p.id, m.id,
  CASE p.slug
    WHEN 'macbook-air-13' THEN 999
    WHEN 'galaxy-s24-ultra' THEN 1199
    WHEN 'sony-wh-1000xm5' THEN 399
    WHEN 'dell-xps-13' THEN 1099
    WHEN 'lenovo-thinkpad-x1' THEN 1399
    WHEN 'bose-quietcomfort-ultra' THEN 429
    WHEN 'canon-eos-r10' THEN 979
    WHEN 'gopro-hero12' THEN 399
    WHEN 'garmin-venu-3' THEN 449
    WHEN 'logitech-mx-master-3s' THEN 99
  END,
  CASE p.slug
    WHEN 'macbook-air-13' THEN 1099
    WHEN 'galaxy-s24-ultra' THEN 1299
    WHEN 'sony-wh-1000xm5' THEN 449
    WHEN 'dell-xps-13' THEN 1199
    WHEN 'lenovo-thinkpad-x1' THEN 1499
    WHEN 'bose-quietcomfort-ultra' THEN 479
    WHEN 'canon-eos-r10' THEN 1079
    WHEN 'gopro-hero12' THEN 449
    WHEN 'garmin-venu-3' THEN 499
    WHEN 'logitech-mx-master-3s' THEN 119
  END,
  'in_stock', true, now()
FROM products p
CROSS JOIN merchants m
WHERE m.slug = 'amazon'
  AND p.slug IN ('macbook-air-13','galaxy-s24-ultra','sony-wh-1000xm5','dell-xps-13',
                 'lenovo-thinkpad-x1','bose-quietcomfort-ultra','canon-eos-r10',
                 'gopro-hero12','garmin-venu-3','logitech-mx-master-3s')
ON CONFLICT (merchant_id, product_id) DO UPDATE
  SET price = EXCLUDED.price,
      compare_at_price = EXCLUDED.compare_at_price,
      availability = 'in_stock', in_stock = true, last_synced_at = now();

INSERT INTO merchant_products
  (product_id, merchant_id, price, compare_at_price, availability, in_stock, last_synced_at)
SELECT p.id, m.id,
  ROUND(CASE p.slug
    WHEN 'macbook-air-13' THEN 999
    WHEN 'galaxy-s24-ultra' THEN 1199
    WHEN 'sony-wh-1000xm5' THEN 399
    WHEN 'dell-xps-13' THEN 1099
    WHEN 'lenovo-thinkpad-x1' THEN 1399
    WHEN 'bose-quietcomfort-ultra' THEN 429
    WHEN 'canon-eos-r10' THEN 979
    WHEN 'gopro-hero12' THEN 399
    WHEN 'garmin-venu-3' THEN 449
    WHEN 'logitech-mx-master-3s' THEN 99
  END * 1.02, 2),
  CASE p.slug
    WHEN 'macbook-air-13' THEN 1099
    WHEN 'galaxy-s24-ultra' THEN 1299
    WHEN 'sony-wh-1000xm5' THEN 449
    WHEN 'dell-xps-13' THEN 1199
    WHEN 'lenovo-thinkpad-x1' THEN 1499
    WHEN 'bose-quietcomfort-ultra' THEN 479
    WHEN 'canon-eos-r10' THEN 1079
    WHEN 'gopro-hero12' THEN 449
    WHEN 'garmin-venu-3' THEN 499
    WHEN 'logitech-mx-master-3s' THEN 119
  END,
  'in_stock', true, now()
FROM products p
CROSS JOIN merchants m
WHERE m.slug = 'best-buy'
  AND p.slug IN ('macbook-air-13','galaxy-s24-ultra','sony-wh-1000xm5','dell-xps-13',
                 'lenovo-thinkpad-x1','bose-quietcomfort-ultra','canon-eos-r10',
                 'gopro-hero12','garmin-venu-3','logitech-mx-master-3s')
ON CONFLICT (merchant_id, product_id) DO UPDATE
  SET price = EXCLUDED.price,
      compare_at_price = EXCLUDED.compare_at_price,
      availability = 'in_stock', in_stock = true, last_synced_at = now();

-- 3. Price history (Amazon, 4 recent points per product) ---------------
-- 30 days ago: base +5%, 14 days ago: base +2%, 7 days ago: base,
-- today: base. This gives the 30-day chart real points to draw.
INSERT INTO price_history (product_id, retailer_id, price, currency, availability, recorded_at)
SELECT p.id, r.id,
  ROUND(base.price * f.factor, 2), 'USD', 'in_stock', now() - f.ago
FROM (
  SELECT slug, price FROM (VALUES
    ('macbook-air-13', 999), ('galaxy-s24-ultra', 1199), ('sony-wh-1000xm5', 399),
    ('dell-xps-13', 1099), ('lenovo-thinkpad-x1', 1399), ('bose-quietcomfort-ultra', 429),
    ('canon-eos-r10', 979), ('gopro-hero12', 399), ('garmin-venu-3', 449),
    ('logitech-mx-master-3s', 99)
  ) AS v(slug, price)
) AS base
JOIN products p ON p.slug = base.slug
CROSS JOIN retailers r
CROSS JOIN (VALUES
  (interval '30 days', 1.05), (interval '14 days', 1.02),
  (interval '7 days', 1.00), (interval '0 days', 1.00)
) AS f(ago, factor)
WHERE r.slug = 'amazon'
  -- Section 20, #11: idempotency guard — a re-run inserts nothing.
  -- A matching (product, retailer, price) row already exists after
  -- the first run (the two factor-1.00 points share a price, so the
  -- guard keys on price, not recorded_at — recorded_at differs on
  -- every run because it is computed from now()). Within one run
  -- the SELECT snapshot does not see the rows the same statement
  -- inserts, so the first run still writes all 40 points.
  AND NOT EXISTS (
    SELECT 1 FROM price_history ph
    WHERE ph.product_id = p.id
      AND ph.retailer_id = r.id
      AND ph.price = ROUND(base.price * f.factor, 2)
  );

-- 4. Deals (active, end in 30 days) ------------------------------------
INSERT INTO deals
  (product_id, merchant_id, title, description, deal_type, discount_type, discount_value, start_at, end_at, active)
SELECT p.id, m.id, d.title, d.description, d.deal_type, 'percentage', d.discount_value,
       now() - interval '7 days', now() + interval '30 days', true
FROM (
  VALUES
    ('macbook-air-13', 'MacBook Air 13 — 10% off', 'Demo launch deal on the MacBook Air 13.', 'seasonal', 10),
    ('dell-xps-13', 'Dell XPS 13 — 15% off', 'Demo launch deal on the Dell XPS 13.', 'seasonal', 15),
    ('sony-wh-1000xm5', 'Sony WH-1000XM5 — 20% off', 'Demo launch deal on the Sony headphones.', 'flash', 20),
    ('galaxy-s24-ultra', 'Galaxy S24 Ultra — 12% off', 'Demo launch deal on the Galaxy S24 Ultra.', 'seasonal', 12),
    ('canon-eos-r10', 'Canon EOS R10 — 10% off', 'Demo launch deal on the Canon EOS R10.', 'seasonal', 10),
    ('bose-quietcomfort-ultra', 'Bose QuietComfort Ultra — 15% off', 'Demo launch deal on the Bose headphones.', 'flash', 15)
) AS d(slug, title, description, deal_type, discount_value)
JOIN products p ON p.slug = d.slug
CROSS JOIN merchants m
WHERE m.slug = 'amazon'
  -- Section 20, #11: idempotency guard — a re-run inserts nothing.
  AND NOT EXISTS (
    SELECT 1 FROM deals x
    WHERE x.product_id = p.id
      AND x.merchant_id = m.id
      AND x.title = d.title
  );

-- 5. Coupons (merchant-wide; the coupons API shows these on all products)
INSERT INTO coupons (code, merchant_id, description, discount_type, discount_value, valid_until, active)
SELECT 'SAVE10', m.id, 'Demo coupon: 10% off at Amazon.', 'percentage', 10, now() + interval '90 days', true
FROM merchants m WHERE m.slug = 'amazon'
ON CONFLICT (code) DO NOTHING;

INSERT INTO coupons (code, merchant_id, description, discount_type, discount_value, valid_until, active)
SELECT 'BESTBUY15', m.id, 'Demo coupon: $15 off at Best Buy.', 'fixed', 15, now() + interval '90 days', true
FROM merchants m WHERE m.slug = 'best-buy'
ON CONFLICT (code) DO NOTHING;

-- 6. Cashback offers (per product, so the Savings tab fills in) --------
INSERT INTO cashback_offers
  (merchant_id, product_id, title, description, cashback_type, cashback_value, end_at, active)
SELECT m.id, p.id, '5% cashback at Amazon', 'Demo cashback offer.', 'percentage', 5,
       now() + interval '90 days', true
FROM products p
CROSS JOIN merchants m
WHERE m.slug = 'amazon'
  AND p.slug IN ('macbook-air-13','galaxy-s24-ultra','sony-wh-1000xm5','dell-xps-13',
                 'lenovo-thinkpad-x1','bose-quietcomfort-ultra','canon-eos-r10',
                 'gopro-hero12','garmin-venu-3','logitech-mx-master-3s')
  -- Section 20, #11: idempotency guard — a re-run inserts nothing.
  AND NOT EXISTS (
    SELECT 1 FROM cashback_offers x
    WHERE x.merchant_id = m.id
      AND x.product_id = p.id
      AND x.title = '5% cashback at Amazon'
  );

-- 7. Verify counts (run these after the inserts) -----------------------
-- SELECT 'merchants', count(*) FROM merchants;
-- SELECT 'retailers', count(*) FROM retailers;
-- SELECT 'merchant_products', count(*) FROM merchant_products;
-- SELECT 'price_history', count(*) FROM price_history;
-- SELECT 'deals (active)', count(*) FROM deals WHERE active = true AND end_at > now();
-- SELECT 'coupons', count(*) FROM coupons WHERE active = true;
-- SELECT 'cashback_offers', count(*) FROM cashback_offers WHERE active = true;
