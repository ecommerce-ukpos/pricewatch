"""
scraper/scrape.py
─────────────────
Automated price scraper — runs every 3 days via GitHub Actions.

ONLY visits URLs already confirmed in competitor_matches
(match_status = 'matched' OR 'amended'). Never calls a search engine.
Fast, reliable, and free of CAPTCHA risk.

'amended' rows are URLs manually corrected by a reviewer — they get scraped
on the next run and, on success, transition to 'matched'. On any price
result (even OOS), awaiting_scrape is reset to false.

Per confirmed URL:
  - Scrapes price, VAT basis, availability, pack qty
  - Writes to price_snapshots
  - Raises alerts if diff > threshold
  - Refreshes competitor product image quarterly

Discount Displays special handling:
  - Parses the initConfigurableOptions JSON blob directly from raw HTML
  - Matches the correct child variant using size/colour tokens from UKPOS title
  - Persists the canonical variant URL (with super_attribute params) back to
    competitor_matches so future runs use the exact child page (Case A fast path)

Alplas special handling:
  - Parses the WooCommerce data-product_variations JSON blob directly from raw HTML
  - Matches the correct variation using dimension/orientation tokens from UKPOS title
  - Persists the canonical variation URL (with variation_id param) back to
    competitor_matches so future runs use the exact variation page (Case A fast path)

DisplayWizard special handling:
  - Shopify headless storefront (Gatsby SSG frontend)
  - Parses variant data from embedded Shopify JSON in the Gatsby page HTML
  - Falls back to /products/<handle>.json Shopify endpoint
  - Variant URLs use ?variant=ID format
  - Prices are inc-VAT (competitor vat_status='inc' handles normalisation)
  - Persists the canonical variant URL back to competitor_matches (Case A fast path)

Visual Displays special handling:
  - The whole catalogue is read ONCE per run from /products.json (~10 requests,
    paced, HTTP 429 retried then given up) — no per-SKU page loads, which is
    what got us rate-limited. If the catalogue can't be read, Visual Displays
    rows are skipped this run (error, no price) — never a guessed price.
  - Price = the variant whose SKU == our sku_id, wherever it is listed.
  - Stored URL points at a different variant/page than our SKU's variant:
      auto-matched  → URL corrected to our SKU's ?variant= URL
      user-matched  → URL kept; note "Query this" with the correct variant,
                      shown on the SKU page with "Use this variant" / "Edit URL"
  - Product page no longer in a complete catalogue → match archived as
    'unavailable' with a dated note; no snapshot written
  - Each run re-checks archived Visual Displays matches; one that is back moves
    to 'review' in Match Manager with the note "Back in Visual Displays catalogue"

Snap Frames Warehouse special handling:
  - Custom OpenCart theme with no standard price class
  - Prices are in <h2> elements inside .list-unstyled, before #product
  - First <h2> is the single-unit price; subsequent ones are tier prices
  - Scoped extraction avoids related-product prices elsewhere on the page

Environment variables:
    SUPABASE_URL
    SUPABASE_SERVICE_KEY
    SCRAPER_WORKERS          (default: 5)
    SCRAPER_PAGE_TIMEOUT_MS  (default: 30000)
    SCRAPER_DELAY_MIN        (default: 3)
    SCRAPER_DELAY_MAX        (default: 7)
    SCRAPER_COMPETITOR_LIMIT (default: 23)
    SCRAPER_SKUS             comma-separated SKU IDs (optional — scrape specific SKUs only)
    IMAGE_REFRESH_DAYS       (default: 90)
    LOG_LEVEL                (default: INFO)
"""

import asyncio
import json
import logging
import os
import random
import re
import time
import uuid
from datetime import datetime, timezone, timedelta
from typing import Optional
from urllib.parse import quote_plus

import httpx
from playwright.async_api import async_playwright, Browser, BrowserContext, Page
from supabase import create_client, Client

from common import (
    build_search_query,
    detect_vat,
    detect_oos,
    diff_pct,
    extract_pack_qty,
    fuzzy_confidence,
    is_category_url,
    launch_browser,
    new_stealth_context,
    normalise_price,
    parse_price,
    per_unit_price,
    BIGCOMMERCE_DOMAINS,
    DISCOUNT_DISPLAYS_DOMAIN,
)
from discount_displays import (
    scrape_dd_page,
    parse_configurable_blob,
    match_variant,
    variant_url,
    price_from_blob,
)
from alplas import (
    scrape_alplas_page,
    ALPLAS_DOMAIN,
)
from display_wizard import (
    scrape_dw_page,
    DISPLAY_WIZARD_DOMAIN,
)
from indigo_displays import INDIGO_DOMAIN, scrape_indigo_page
from display_pro import (
    DISPLAY_PRO_DOMAIN,
    pick_dp_variant,
    js_url as dp_js_url,
)
from visual_displays import (
    VISUAL_DISPLAYS_DOMAIN,
    NOTE_ARCHIVED,
    NOTE_BACK,
    NOTE_NOT_ON_PAGE,
    NOTE_QUERY,
    VDCatalogue,
    fetch_vd_catalogue,
    handle_from_url as vd_handle_from_url,
    add_vd_note,
    strip_vd_notes,
    vd_get,
    match_vd_variant,
    js_url as vd_js_url,
)

# ── Config ─────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s — %(message)s",
)
log = logging.getLogger("pricewatch.scrape")

SUPABASE_URL      = os.environ["SUPABASE_URL"]
SUPABASE_KEY      = os.environ["SUPABASE_SERVICE_KEY"]
CF_PROXY_URL      = os.getenv("CF_PROXY_URL", "")  # Cloudflare Worker proxy URL
WORKERS           = int(os.getenv("SCRAPER_WORKERS", "5"))
TIMEOUT_MS        = int(os.getenv("SCRAPER_PAGE_TIMEOUT_MS", "30000"))
DELAY_MIN         = float(os.getenv("SCRAPER_DELAY_MIN", "3"))
DELAY_MAX         = float(os.getenv("SCRAPER_DELAY_MAX", "7"))
# 0 = no limit. Was 23 with an unordered query, which silently dropped
# 6 of the 29 active competitors (incl. Chalkboards UK, Gadsby, Blu Display
# Systems, which all have confirmed matches) from every scheduled run.
COMPETITOR_LIMIT  = int(os.getenv("SCRAPER_COMPETITOR_LIMIT", "0"))
# Indicative pass: after the confirmed scrape, also price 'review' matches
# and store them in indicative_prices (never price_snapshots / alerts).
SCRAPE_INDICATIVE = os.getenv("SCRAPE_INDICATIVE", "true").lower() in ("1", "true", "yes")
IMAGE_REFRESH_DAYS = int(os.getenv("IMAGE_REFRESH_DAYS", "90"))

SNAP_FRAMES_WAREHOUSE_DOMAIN = "snapframeswarehouse.co.uk"

# Domains blocked from GitHub Actions / Codespaces IPs — routed via CF Worker
CF_PROXY_DOMAINS = {
    "vkf-renzel.co.uk",
    "displaypro.co.uk",
    "shopfittingwarehouse.co.uk",
    "signwaves.co.uk",
    "sign-holders.co.uk",
    "signholdersdirect.co.uk",
    "snapframeswarehouse.co.uk",
    "topregal.co.uk",
    "luminati.co.uk",
}


# ── Cloudflare Worker proxy ───────────────────────────────────────────────────
# Used for domains that block GitHub Actions / Codespaces IPs.
# The Worker fetches the page from Cloudflare edge and returns raw HTML.

def _domain_needs_proxy(domain: str) -> bool:
    clean = domain.lstrip("www.")
    return any(clean == d or clean.endswith("." + d) for d in CF_PROXY_DOMAINS)


def _fetch_via_worker(url: str) -> dict:
    """
    Fetch a product page via the Cloudflare Worker proxy.
    Returns dict with keys: html, status, url, error.
    """
    if not CF_PROXY_URL:
        return {"html": None, "status": None, "url": url, "error": "CF_PROXY_URL not set"}
    try:
        r = httpx.post(
            CF_PROXY_URL,
            json={"url": url},
            timeout=30,
            headers={"Content-Type": "application/json"},
        )
        data = r.json()
        if "error" in data:
            return {"html": None, "status": None, "url": url, "error": data["error"]}
        return {
            "html":   data.get("html", ""),
            "status": data.get("status"),
            "url":    data.get("url", url),
            "error":  None,
        }
    except Exception as e:
        return {"html": None, "status": None, "url": url, "error": str(e)[:200]}


# ── Image refresh helper ───────────────────────────────────────────────────────

def image_needs_refresh(match: Optional[dict]) -> bool:
    if not match or not match.get("competitor_image_url"):
        return True
    updated = match.get("updated_at")
    if not updated:
        return True
    try:
        last = datetime.fromisoformat(updated.replace("Z", "+00:00"))
        return (datetime.now(timezone.utc) - last).days >= IMAGE_REFRESH_DAYS
    except Exception:
        return True


# ── Price extraction methods ───────────────────────────────────────────────────

async def _extract_shopify_json_price(url: str, context: BrowserContext) -> Optional[float]:
    try:
        base = url.split("?")[0].rstrip("/")
        if "/products/" not in base:
            return None
        page = await context.new_page()
        try:
            await page.goto(base + ".js", wait_until="domcontentloaded", timeout=10000)
            text = await page.inner_text("body")
            await page.close()
            data = json.loads(text)
            variants = data.get("variants", [])
            if variants:
                p = variants[0].get("price")
                if p: return round(float(p) / 100, 2)
            p = data.get("price")
            if p: return round(float(p) / 100, 2)
        except Exception:
            try: await page.close()
            except Exception: pass
    except Exception:
        pass
    return None


async def _fetch_shopify_product_js(js_endpoint: str, context: BrowserContext) -> Optional[dict]:
    """Fetch a Shopify /products/<handle>.js payload (all variants, with SKUs)."""
    page = await context.new_page()
    try:
        await page.goto(js_endpoint, wait_until="domcontentloaded", timeout=10000)
        return json.loads(await page.inner_text("body"))
    except Exception:
        return None
    finally:
        try: await page.close()
        except Exception: pass


async def _fetch_vd_product_js(js_endpoint: str, context: BrowserContext):
    """Visual Displays /products/<handle>.js → (payload or None, HTTP status or None).
    The status lets the caller tell a removed product (404) from a passing error."""
    page = await context.new_page()
    try:
        resp = await page.goto(js_endpoint, wait_until="domcontentloaded", timeout=10000)
        status = resp.status if resp else None
        for wait_s in (20, 60):          # Visual Displays rate-limits .js (HTTP 429)
            if status != 429:
                break
            log.info(f"  VD 429 — waiting {wait_s}s then retrying {js_endpoint}")
            await asyncio.sleep(wait_s)
            resp = await page.goto(js_endpoint, wait_until="domcontentloaded", timeout=10000)
            status = resp.status if resp else None
        if status != 200:
            return None, status
        try:
            return json.loads(await page.inner_text("body")), status
        except Exception:
            return None, status
    except Exception:
        return None, None
    finally:
        try: await page.close()
        except Exception: pass


async def _extract_jsonld_price(page: Page) -> Optional[float]:
    for script in await page.locator('script[type="application/ld+json"]').all():
        try:
            data  = json.loads(await script.inner_text())
            items = data if isinstance(data, list) else [data]
            flat  = []
            for item in items:
                flat.extend(item.get("@graph", [item]))
            for item in flat:
                if item.get("@type") == "Product":
                    offers = item.get("offers", {})
                    if isinstance(offers, list): offers = offers[0]
                    price = offers.get("price") or offers.get("lowPrice")
                    if price: return float(str(price).replace(",", ""))
                if item.get("@type") == "Offer":
                    price = item.get("price")
                    if price: return float(str(price).replace(",", ""))
        except Exception:
            pass
    return None


async def _extract_meta_price(page: Page) -> Optional[float]:
    for attr in ["product:price:amount", "og:price:amount"]:
        try:
            el = page.locator(f'meta[property="{attr}"]').first
            if await el.count() > 0:
                val = await el.get_attribute("content")
                if val: return parse_price(val)
        except Exception:
            pass
    return None


async def _extract_main_price(page: Page) -> Optional[float]:
    try:
        result = await page.evaluate(r"""
            () => {
                const EXCLUDE_SIGNALS = [
                    'related', 'similar', 'recommend', 'upsell', 'cross-sell',
                    'crosssell', 'cross_sell', 'recently', 'also-bought',
                    'also_bought', 'alsoBought', 'you-may', 'youmay',
                    'footer', 'nav', 'sidebar', 'widget', 'carousel',
                    'slick', 'swiper', 'featured-products', 'other-products',
                    'more-products', 'trending', 'popular',
                ];
                const CART_SIGNALS = [
                    'add-to-cart', 'addtocart', 'add_to_cart', 'basket',
                    'buy-now', 'buynow', 'purchase', 'checkout',
                ];
                function isExcluded(el) {
                    let node = el;
                    for (let i = 0; i < 8; i++) {
                        if (!node || node === document.body) break;
                        const cls = (node.className || '').toLowerCase();
                        const id  = (node.id || '').toLowerCase();
                        if (EXCLUDE_SIGNALS.some(s => cls.includes(s) || id.includes(s))) return true;
                        node = node.parentElement;
                    }
                    return false;
                }
                function hasCartButton(el) {
                    let node = el;
                    for (let i = 0; i < 10; i++) {
                        if (!node || node === document.body) break;
                        const html = (node.innerHTML || '').toLowerCase();
                        if (CART_SIGNALS.some(s => html.includes(s))) return true;
                        node = node.parentElement;
                    }
                    return false;
                }
                function getFontSize(el) {
                    try { return parseFloat(window.getComputedStyle(el).fontSize) || 0; }
                    catch { return 0; }
                }
                const SELECTORS = [
                    "[itemprop='price']", ".price", ".product-price", ".our-price",
                    ".sale-price", "#product-price", "[class*='price']", "[data-price]",
                    ".offer-price", "span.amount", ".woocommerce-Price-amount",
                    "p.price", ".product__price", ".pdp-price", ".main-price",
                    "[class*='product'][class*='price']",
                ];
                const seen = new Set();
                const candidates = [];
                for (const sel of SELECTORS) {
                    for (const el of document.querySelectorAll(sel)) {
                        if (seen.has(el)) continue;
                        seen.add(el);
                        if (isExcluded(el)) continue;
                        const raw = (el.getAttribute('content') || el.innerText || '').trim();
                        const m   = raw.replace(/,/g, '').match(/[\d]+\.?\d*/);
                        if (!m) continue;
                        const val = parseFloat(m[0]);
                        if (val < 0.01 || val > 99999) continue;
                        candidates.push({ price: val, hasCart: hasCartButton(el), fontSize: getFontSize(el) });
                    }
                }
                if (!candidates.length) return null;
                candidates.sort((a, b) => {
                    if (a.hasCart !== b.hasCart) return a.hasCart ? -1 : 1;
                    return b.fontSize - a.fontSize;
                });
                return candidates[0].price;
            }
        """)
        return float(result) if result else None
    except Exception:
        return None


async def _extract_pavement_signs_price(page: Page) -> Optional[float]:
    try:
        result = await page.evaluate(r"""
            () => {
                const el = document.querySelector('#ContentPlaceHolder1_lblexVAT');
                if (!el) return null;
                const raw = (el.innerText || el.textContent || '').replace(/,/g,'').trim();
                const m = raw.match(/[\d]+\.?[\d]*/);
                if (!m) return null;
                const val = parseFloat(m[0]);
                return (val > 0.01 && val < 99999) ? val : null;
            }
        """)
        return float(result) if result else None
    except Exception:
        return None


async def _extract_discount_displays_price(page: Page) -> Optional[float]:
    """
    Fallback for simple (non-configurable) Discount Displays pages.
    The primary path for configurable products is scrape_dd_page() which
    reads price directly from the JSON blob without waiting for Alpine.js.
    This fallback is kept for simple products that have no blob.
    """
    try:
        try:
            await page.wait_for_function(
                """() => {
                    const el = document.querySelector('.price.label, [class*="text-gray-900"][class*="price"]');
                    if (!el) return false;
                    const raw = (el.innerText || '').trim();
                    return raw.length > 0 && raw !== '£0.00' && /[1-9]/.test(raw);
                }""",
                timeout=8000
            )
        except Exception:
            pass

        result = await page.evaluate(r"""
            () => {
                function parsePrice(raw) {
                    const m = (raw || '').replace(/,/g,'').match(/[\d]+\.[\d]{2}/);
                    if (!m) return null;
                    const val = parseFloat(m[0]);
                    return (val > 0.50 && val < 99999) ? val : null;
                }
                const mainContainer = document.querySelector('[class*="price-excl-taxinline-block"]');
                if (mainContainer) {
                    const inCarousel = mainContainer.closest('.js_slides, [class*="js_slide"]');
                    if (!inCarousel) {
                        const priceSpan = mainContainer.querySelector('[x-html*="getFormattedBasePrice"], span.price');
                        if (priceSpan) {
                            const val = parsePrice(priceSpan.innerText || priceSpan.textContent);
                            if (val) return val;
                        }
                    }
                }
                for (const el of document.querySelectorAll('[x-html*="getFormattedBasePrice"]')) {
                    if (el.closest('.js_slides, [class*="js_slide"]')) continue;
                    const val = parsePrice(el.innerText || el.textContent);
                    if (val) return val;
                }
                for (const el of document.querySelectorAll('.price-excluding-tax.active')) {
                    if (el.closest('.js_slides, [class*="js_slide"]')) continue;
                    const val = parsePrice(el.innerText || el.textContent);
                    if (val) return val;
                }
                return null;
            }
        """)
        return float(result) if result else None
    except Exception:
        return None


async def _extract_snap_frames_warehouse_price(page: Page) -> Optional[float]:
    """
    snapframeswarehouse.co.uk — custom OpenCart theme with no standard price class.
    Prices sit in <h2> elements inside ul.list-unstyled, before the #product div.
    The first <h2> is the single-unit price; subsequent <h2>s are tier prices.
    Iterates all .list-unstyled lists and returns the price from the first <h2>
    found, which is always the single-unit price on this site's layout.
    """
    try:
        result = await page.evaluate(r"""
            () => {
                const lists = document.querySelectorAll('ul.list-unstyled');
                for (const ul of lists) {
                    const h2 = ul.querySelector('h2');
                    if (h2) {
                        const txt = h2.innerText || h2.textContent || '';
                        const m = txt.replace(/,/g, '').match(/[\d]+\.?\d*/);
                        if (m) {
                            const val = parseFloat(m[0]);
                            if (val > 0.01 && val < 99999) return val;
                        }
                    }
                }
                return null;
            }
        """)
        return float(result) if result else None
    except Exception as e:
        log.debug(f"  SFW price extraction failed: {e}")
        return None


# ── Visual Displays catalogue (loaded once per run) ───────────────────────────
# loaded=False → not used this run (no VD items); catalogue=None after loading
# → Visual Displays could not be read (rate-limited) and its rows are skipped.
VD_STATE = {"loaded": False, "catalogue": None}


def _vd_from_catalogue(result: dict, url: str, sku: dict, fetch_image: bool) -> dict:
    """Price a Visual Displays match from the run's catalogue — no network."""
    cat: Optional[VDCatalogue] = VD_STATE["catalogue"]
    if cat is None:
        result["availability"] = "error"
        result["error"] = "Visual Displays rate-limited (HTTP 429) — not scraped this run"
        return result

    sku_id = sku.get("sku_id") or ""
    v = cat.variant_for_sku(sku_id, url)
    if v is None:
        if cat.complete and "/products/" in (url or "") and not cat.has_handle(url):
            result["availability"] = "unavailable"
            result["error"]        = "Visual Displays product removed (not in their catalogue)"
            result["_vd_gone"]     = True
            return result
        only = cat.variant_in_url(url)
        if only is not None and not only.multi:
            v = only            # single-variant product: the page is the product
        else:
            result["availability"] = "error"
            result["error"] = f"No Visual Displays variant with SKU {sku_id}"
            log.info(f"  VD: SKU {sku_id} not in Visual Displays catalogue — no price ({url})")
            return result

    result["price"]           = v.price
    result["vat"]             = "ex"
    result["availability"]    = "in_stock" if v.available else "out_of_stock"
    result["title"]           = v.label
    result["_vd_variant_url"] = v.url
    if fetch_image:
        imgs = (cat.products.get(v.handle) or {}).get("images") or []
        if imgs and imgs[0].get("src"):
            result["og_image"] = imgs[0]["src"]

    # Does the stored URL point at a DIFFERENT product than our SKU's variant?
    # (A bare URL on the same page is not a disagreement — just made exact.)
    stored = cat.variant_in_url(url)
    same_page_bare = stored is None and vd_handle_from_url(url) == v.handle
    if not same_page_bare and (stored is None or stored.variant_id != v.variant_id):
        if stored is not None:
            was = f"'{stored.label}'" + (f" (their SKU {stored.sku})" if stored.sku else "")
        else:
            was = f"page /products/{vd_handle_from_url(url)}"
        result["_vd_query"] = (
            f"matched URL is {was}; our SKU {sku_id} is '{v.label}' £{v.price:.2f} {v.url}"
        )
    log.info(f"  VD: {sku_id} → '{v.label}' £{v.price} ({'in stock' if v.available else 'OOS'})")
    return result


# ── Page scraper ───────────────────────────────────────────────────────────────

async def scrape_product_page(
    context: BrowserContext,
    url: str,
    competitor_domain: str = "",
    fetch_image: bool = False,
    sku: Optional[dict] = None,
) -> dict:
    result = {
        "price": None,
        "vat": "unknown",
        "availability": "in_stock",
        "title": "",
        "url": url,
        "error": None,
        "og_image": None,
        "_dd_variant_url": None,
        "_alplas_variation_url": None,
        "_dw_variant_url": None,
        "_vd_variant_url": None,
        "_vd_gone": False,
        "_vd_query": None,
    }

    # Visual Displays: priced from the run's catalogue, never from the page
    if VISUAL_DISPLAYS_DOMAIN in competitor_domain and sku and VD_STATE["loaded"]:
        return _vd_from_catalogue(result, url, sku, fetch_image)

    if is_category_url(url):
        result["error"]        = "Category page — no single product price"
        result["availability"] = "unavailable"
        log.debug(f"  Skipping category page: {url}")
        return result

    # ── Cloudflare Worker proxy path ───────────────────────────────────────────
    # Domains blocked from GitHub Actions / Codespaces are fetched via the CF
    # Worker instead of Playwright. We get raw HTML back, parse it with regex
    # equivalents of the standard extractors (no page object available), then
    # return early — Playwright is never launched for these domains.
    # ── Display Pro: exact Shopify variant price via CF Worker ─────────────────
    if DISPLAY_PRO_DOMAIN in competitor_domain:
        proxy = _fetch_via_worker(dp_js_url(url))
        if proxy["error"]:
            result["error"]        = f"CF proxy error: {proxy['error']}"
            result["availability"] = "error"
            return result
        try:
            product = json.loads(proxy["html"] or "{}")
        except Exception:
            result["error"]        = "Display Pro: product JSON not readable"
            result["availability"] = "error"
            return result
        dp, err = pick_dp_variant(product, url)
        result["title"] = str(product.get("title") or "")
        if dp is None:
            result["error"]        = err
            result["availability"] = "unavailable"
            log.info(f"  ✗ {err} [{url}]")
            return result
        result["price"]        = dp.price
        result["availability"] = "in_stock" if dp.available else "out_of_stock"
        if dp.title and dp.title.lower() != "default title":
            result["title"] = f"{result['title']} — {dp.title}"
        if product.get("featured_image"):
            img = str(product["featured_image"])
            result["og_image"] = "https:" + img if img.startswith("//") else img
        log.debug(f"  DP: £{dp.price} variant {dp.variant_id} ({dp.title}) [{dp.reason}]")
        return result

    if _domain_needs_proxy(competitor_domain):
        log.debug(f"  Routing via CF Worker: {url}")
        proxy = _fetch_via_worker(url)
        if proxy["error"]:
            result["error"]        = f"CF proxy error: {proxy['error']}"
            result["availability"] = "error"
            log.info(f"  ✗ CF proxy failed for {url}: {proxy['error']}")
            return result

        html = proxy["html"] or ""
        # Title
        title_m = re.search(r"<title[^>]*>(.*?)</title>", html, re.I | re.S)
        result["title"] = re.sub(r"<[^>]+>", "", title_m.group(1)).strip() if title_m else ""
        # VAT + OOS from VISIBLE body text only. Raw HTML includes <script>,
        # <style>, <noscript> and <template> blocks (e.g. Magento JS translation
        # strings such as "Out of stock"), which previously made almost every
        # VKF Renzel / Shopfitting Warehouse page read as out of stock.
        visible_html = re.sub(
            r"<(script|style|noscript|template)\b[^>]*>.*?</\1\s*>", " ",
            html, flags=re.I | re.S,
        )
        visible_html = re.sub(r"<!--.*?-->", " ", visible_html, flags=re.S)
        body_text = re.sub(r"<[^>]+>", " ", visible_html)
        result["vat"]          = detect_vat(body_text)
        result["availability"] = "out_of_stock" if detect_oos(body_text) else "in_stock"

        # Structured availability (JSON-LD / schema.org) beats text matching
        # when the page provides it.
        ld_avail = re.search(
            r'"availability"\s*:\s*"(?:https?://schema\.org/)?([A-Za-z]+)"', html
        ) or re.search(
            r'itemprop=["\']availability["\'][^>]*(?:href|content)=["\'](?:https?://schema\.org/)?([A-Za-z]+)',
            html, re.I,
        )
        if ld_avail:
            av = ld_avail.group(1).lower()
            if av in ("instock", "limitedavailability", "onlineonly", "instoreonly"):
                result["availability"] = "in_stock"
            elif av in ("outofstock", "soldout", "discontinued"):
                result["availability"] = "out_of_stock"

        # VKF Renzel: stock is shown as a delivery time, not a stock message.
        # "Delivery time 1 - 4 Days" = in stock (UK warehouse, add to basket).
        # Any lead time in weeks (e.g. "2 - 3 Weeks", "3 - 4 Weeks") = OOS.
        if "vkf-renzel" in competitor_domain:
            dt = re.search(
                r"Delivery\s+time\s*:?\s*(\d+)\s*(?:-|–|to)?\s*(\d+)?\s*(day|week)s?",
                body_text, re.I,
            )
            if dt:
                hi   = int(dt.group(2) or dt.group(1))
                days = hi * 7 if dt.group(3).lower() == "week" else hi
                result["availability"] = "in_stock" if days <= 7 else "out_of_stock"

        # 1. JSON-LD price
        price = None
        jld_pat = re.compile(r'<script[^>]*application/ld.json[^>]*>(.*?)</script>', re.I | re.S)
        for jld in jld_pat.findall(html):
            try:
                data  = json.loads(jld)
                items = data if isinstance(data, list) else [data]
                flat  = []
                for item in items:
                    flat.extend(item.get("@graph", [item]))
                for item in flat:
                    if item.get("@type") == "Product":
                        offers = item.get("offers", {})
                        if isinstance(offers, list): offers = offers[0]
                        p = offers.get("price") or offers.get("lowPrice")
                        if p: price = float(str(p).replace(",", "")); break
                    if item.get("@type") == "Offer":
                        p = item.get("price")
                        if p: price = float(str(p).replace(",", "")); break
                if price: break
            except Exception:
                pass

        # 2. Meta price tag
        if not price:
            for attr in ["product:price:amount", "og:price:amount"]:
                m = re.search(rf'property="{attr}"[^>]*content="([^"]+)"', html, re.I)
                if not m:
                    m = re.search(rf'content="([^"]+)"[^>]*property="{attr}"', html, re.I)
                if m:
                    price = parse_price(m.group(1))
                    if price: break

        # 3. Generic price pattern — find £N.NN or itemprop="price" content
        if not price:
            # itemprop price
            m = re.search(r'itemprop=[^>]*price[^>]*content="([^"]+)"', html, re.I)
            if not m:
                m = re.search(r'content="([^"]+)"[^>]*itemprop=[^>]*price', html, re.I)
            if m:
                price = parse_price(m.group(1))
        if not price:
            # Prominent £ price — find all, take median to avoid nav/footer noise
            prices = [float(p) for p in re.findall(r"£\s*([\d,]+\.[\d]{2})", html)
                      if 0.01 < float(p.replace(",", "")) < 99999]
            if prices:
                prices.sort()
                price = prices[len(prices) // 2]  # median

        result["price"] = price
        if price:
            log.debug(f"  CF proxy price: £{price} for {url}")
        else:
            log.info(f"  ✗ CF proxy — no price found for {url}")
        return result

    shopify_price = await _extract_shopify_json_price(url, context)

    page = await context.new_page()
    try:
        page_resp   = await page.goto(url, wait_until="domcontentloaded", timeout=TIMEOUT_MS)
        page_status = page_resp.status if page_resp else None
        await page.wait_for_timeout(10000)

        full_text              = await page.inner_text("body")
        result["vat"]          = detect_vat(full_text)
        result["availability"] = "out_of_stock" if detect_oos(full_text) else "in_stock"
        result["title"]        = (await page.title()).strip()

        if fetch_image:
            try:
                og = await page.evaluate("""
                    () => {
                        const og  = document.querySelector('meta[property="og:image"]');
                        const twi = document.querySelector('meta[name="twitter:image"]');
                        return (og?.content || twi?.content || '').trim() || null;
                    }
                """)
                if og and og.startswith("http"):
                    result["og_image"] = og
            except Exception:
                pass

        no_fallback = False   # set when a site-specific reader decides "no price" on purpose
        price = shopify_price
        if not price: price = await _extract_jsonld_price(page)
        if not price: price = await _extract_meta_price(page)

        # ── Discount Displays: try JSON blob first ─────────────────────────────
        if DISCOUNT_DISPLAYS_DOMAIN in competitor_domain:
            dd_result = await scrape_dd_page(page, sku=sku or {}, url=url)
            if dd_result.success and dd_result.price_ex_vat:
                price = dd_result.price_ex_vat
                result["vat"] = "ex"
                if not dd_result.in_stock:
                    result["availability"] = "out_of_stock"
                if dd_result.matched_variant:
                    result["_dd_variant_url"] = dd_result.matched_variant.url
                log.debug(
                    f"  DD blob price: £{price} "
                    f"child={dd_result.matched_variant.child_id if dd_result.matched_variant else '?'}"
                )
            else:
                log.debug(f"  DD blob unavailable ({dd_result.error}), trying Alpine fallback")
                price = await _extract_discount_displays_price(page)

        # ── Alplas: parse WooCommerce variation blob from raw HTML ─────────────
        elif ALPLAS_DOMAIN in competitor_domain:
            html = await page.content()
            alplas_result = scrape_alplas_page(html, url=url, sku=sku or {})
            if alplas_result.success and alplas_result.price_ex_vat:
                price = alplas_result.price_ex_vat
                result["vat"] = "ex"
                if not alplas_result.in_stock:
                    result["availability"] = "out_of_stock"
                if alplas_result.matched_variation:
                    result["_alplas_variation_url"] = alplas_result.matched_variation.url
                log.debug(
                    f"  Alplas blob price: £{price} ex VAT "
                    f"variation={alplas_result.matched_variation.variation_id if alplas_result.matched_variation else '?'}"
                )
            else:
                log.debug(f"  Alplas blob unavailable ({alplas_result.error}) — no price")

        # ── DisplayWizard: parse Shopify variant data from Gatsby page HTML ────
        # Prices are inc-VAT. Variant URLs use ?variant=ID format.
        # Case A: URL already has ?variant=ID → direct price read.
        # Case B: no variant param → match by SKU suffix / title scoring.
        elif DISPLAY_WIZARD_DOMAIN in competitor_domain:
            html = await page.content()
            dw_result = scrape_dw_page(html, url=url, sku=sku or {})
            if dw_result.success and dw_result.price:
                price = dw_result.price
                result["vat"] = "inc"   # DW shows inc-VAT prices
                if not dw_result.available:
                    result["availability"] = "out_of_stock"
                if dw_result.matched_variant:
                    result["_dw_variant_url"] = dw_result.matched_variant.url
                log.debug(
                    f"  DW variant price: £{price} inc VAT "
                    f"variant={dw_result.matched_variant.variant_id if dw_result.matched_variant else '?'}"
                )
            else:
                log.debug(f"  DW variant data unavailable ({dw_result.error}) — falling through to generic extraction")
                # Generic extraction will pick up the displayed price (also inc-VAT)
                # vat detection from page text should catch "inc VAT" on DW pages
                if not price:
                    price = await _extract_main_price(page)

        # ── Visual Displays: Shopify, match OUR child SKU to THEIR variant SKU ──
        # The page and variants[0] show the default child variant, so a bare
        # product URL gives the wrong price for every other size. Match on
        # variant.sku == our sku_id, then price and URL come from that variant.
        # Multi-variant product with no SKU match → no price (never guess).
        # Never falls back to the page price: on a removed product that read
        # £2.99 off the 404 page and saved it as in stock.
        elif VISUAL_DISPLAYS_DOMAIN in competitor_domain and sku:
            no_fallback = True
            product_js, js_status = await _fetch_vd_product_js(vd_js_url(url), context)
            if js_status == 404 and page_status == 404:
                price = None
                result["availability"] = "unavailable"
                result["error"]        = "Visual Displays product removed (HTTP 404)"
                result["_vd_gone"]     = True
                log.info(f"  VD: product removed (404) — {url}")
            elif product_js:
                vd = match_vd_variant(product_js, sku.get("sku_id", ""), url)
                if vd:
                    price = vd.price
                    if not vd.available:
                        result["availability"] = "out_of_stock"
                    result["_vd_variant_url"] = vd.url
                    # Their variant SKU == our SKU, so it is the SAME item and pack:
                    # compare list prices directly, no per-unit pack normalisation.
                    result["_same_pack"] = (vd.reason == "sku")
                    log.debug(
                        f"  VD variant price: £{price} sku={vd.sku} "
                        f"variant={vd.variant_id} ({vd.reason})"
                    )
                else:
                    price = None
                    result["error"] = f"No Visual Displays variant with SKU {sku.get('sku_id')}"
            else:
                # Timeout / server error / one of the two URLs still answering:
                # not proof the product is gone, so no price and no archive.
                price = None
                result["availability"] = "error"
                result["error"] = (
                    f"Visual Displays product data not available "
                    f"(page HTTP {page_status}, .js HTTP {js_status})"
                )

        # ── Indigo Displays: Magento custom-option dropdown (e.g. A4 / A3) ─────
        # The site can't preselect an option from the URL, so the chosen option is
        # stored on the match URL as "#option:a3" (or "#option:<value id>") and the
        # price is base + that option's add-on, read from the page's optionConfig.
        # No/unknown option where options change the price → no price (never guess).
        elif INDIGO_DOMAIN in competitor_domain:
            html = await page.content()
            ind = scrape_indigo_page(html, url)
            if ind.success:
                price = ind.price
                log.debug(
                    f"  Indigo price: £{price} = base £{ind.base_price} + "
                    f"{ind.option_name or 'no option'} £{ind.add_on:.2f}"
                )
            else:
                price = None
                result["error"] = ind.error
                no_fallback = True

        # ── Snap Frames Warehouse: custom OpenCart theme ───────────────────────
        # No standard price class — prices in <h2> inside ul.list-unstyled.
        # First <h2> is single-unit price; subsequent ones are tier prices.
        elif SNAP_FRAMES_WAREHOUSE_DOMAIN in competitor_domain:
            if not price:
                price = await _extract_snap_frames_warehouse_price(page)

        elif "pavementsigns.com" in competitor_domain:
            if not price: price = await _extract_pavement_signs_price(page)

        if not price and not no_fallback:
            price = await _extract_main_price(page)

        result["price"] = price

    except Exception as e:
        result["error"]        = str(e)[:200]
        result["availability"] = "error"
    finally:
        await page.close()

    return result


# ── Snapshot writer ────────────────────────────────────────────────────────────

def write_snapshot(sb: Client, snapshot: dict):
    row = {k: v for k, v in snapshot.items() if not k.startswith("_")}
    sb.table("price_snapshots").insert(row).execute()


def create_alerts(sb: Client, snapshot: dict, sku: dict, competitor: dict, run_id: str):
    our_price = float(sku["price_ex_vat"])
    diff      = snapshot.get("diff_pct_normalised") or snapshot.get("diff_pct")
    alerts    = []

    if snapshot["availability"] == "out_of_stock":
        alerts.append({
            "run_id": run_id, "sku_id": sku["sku_id"], "competitor_id": competitor["id"],
            "alert_type": "oos_competitor",
            "message": f"{competitor['name']} is out of stock for {sku['short_title']} — last known £{snapshot.get('competitor_price','?')}",
            "diff_pct": diff, "our_price": our_price, "their_price": snapshot.get("competitor_price"),
        })
    elif diff is not None:
        if diff <= -10:
            alerts.append({
                "run_id": run_id, "sku_id": sku["sku_id"], "competitor_id": competitor["id"],
                "alert_type": "critical",
                "message": f"{competitor['name']} is {abs(diff):.1f}% cheaper — £{snapshot['competitor_price']:.2f} vs your £{our_price:.2f}",
                "diff_pct": diff, "our_price": our_price, "their_price": snapshot.get("competitor_price"),
            })
        elif diff <= -5:
            alerts.append({
                "run_id": run_id, "sku_id": sku["sku_id"], "competitor_id": competitor["id"],
                "alert_type": "warning",
                "message": f"{competitor['name']} is {abs(diff):.1f}% cheaper — £{snapshot['competitor_price']:.2f} vs your £{our_price:.2f}",
                "diff_pct": diff, "our_price": our_price, "their_price": snapshot.get("competitor_price"),
            })

    for alert in alerts:
        sb.table("alerts").insert(alert).execute()


# ── Per-match scrape ───────────────────────────────────────────────────────────

async def scrape_match(
    browser: Browser,
    sb: Client,
    sku: dict,
    competitor: dict,
    match: dict,
    run_id: str,
) -> dict:
    domain      = competitor["domain"].lstrip("www.")
    url         = match["competitor_url"]
    was_amended = match.get("match_status") == "amended"

    snapshot = {
        "sku_id":              sku["sku_id"],
        "competitor_id":       competitor["id"],
        "run_id":              run_id,
        "scraped_at":          datetime.now(timezone.utc).isoformat(),
        "availability":        "unavailable",
        "competitor_price":    None,
        "competitor_vat":      competitor.get("vat_status", "unknown"),
        "competitor_url":      url,
        "diff_pct":            None,
        "diff_pct_normalised": None,
        "competitor_unit_qty": None,
        "pack_qty_flag":       None,
        "confidence":          match.get("confidence"),
        "error_message":       None,
        "_comp_title":         match.get("competitor_title"),
        "_was_amended":        was_amended,
        "_dd_variant_url":     None,
        "_alplas_variation_url": None,
        "_dw_variant_url":     None,
        "_vd_variant_url":     None,
        "_vd_gone":            False,
        "_vd_query":           None,
    }

    ctx = await new_stealth_context(browser)
    try:
        result = await scrape_product_page(
            ctx, url, domain,
            fetch_image=image_needs_refresh(match),
            sku=sku,
        )
        if result is None:
            log.warning(f"  scrape_product_page returned None for {url}")
            snapshot["error_message"] = "scrape_product_page returned None"
            raise Exception("scrape_product_page returned None")
        price      = result["price"]
        comp_title = result["title"] or match.get("competitor_title", "")

        snapshot["availability"]          = result["availability"]
        snapshot["error_message"]         = result["error"]
        snapshot["_comp_title"]           = comp_title
        snapshot["_og_image"]             = result.get("og_image")
        snapshot["_dd_variant_url"]       = result.get("_dd_variant_url")
        snapshot["_alplas_variation_url"] = result.get("_alplas_variation_url")
        snapshot["_dw_variant_url"]       = result.get("_dw_variant_url")
        snapshot["_vd_variant_url"]       = result.get("_vd_variant_url")
        snapshot["_vd_gone"]              = bool(result.get("_vd_gone"))
        snapshot["_vd_query"]             = result.get("_vd_query")
        if result.get("_vd_variant_url"):
            # The price is our SKU's variant — record (and link to) that URL
            snapshot["competitor_url"] = result["_vd_variant_url"]
        same_pack = bool(result.get("_same_pack"))

        if price:
            our_price  = float(sku["price_ex_vat"])
            their_ex   = normalise_price(price, snapshot["competitor_vat"])

            our_title_qty = extract_pack_qty(sku.get("short_title", "")) or 1
            our_col_qty   = sku.get("unit_qty") or 1
            our_qty  = our_title_qty if our_title_qty > 1 else our_col_qty

            # Step 1: raw price comparison
            raw_diff = diff_pct(our_price, their_ex)

            # Step 2: only look for pack qty in product TITLE if gap is large (>40%)
            comp_qty = 1
            if same_pack:
                comp_qty = our_qty
            elif abs(raw_diff) > 40:
                comp_qty = extract_pack_qty(comp_title) or 1

            snapshot["competitor_unit_qty"] = comp_qty if comp_qty > 1 and not same_pack else None

            if our_qty != comp_qty:
                our_per_unit   = per_unit_price(our_price, our_qty)
                their_per_unit = per_unit_price(their_ex,  comp_qty)
                normalised_diff = diff_pct(our_per_unit, their_per_unit)
                log.info(
                    f"  ✓ {competitor['domain']:35s} "
                    f"£{price:>7.2f} ({snapshot['competitor_vat']:7s}) "
                    f"our_qty={our_qty} comp_qty={comp_qty} "
                    f"→ per-unit diff {normalised_diff:+.1f}%"
                    f"{' [amended→matched]' if was_amended else ''}"
                )
            else:
                normalised_diff = raw_diff
                log.info(
                    f"  ✓ {competitor['domain']:35s} "
                    f"£{price:>7.2f} ({snapshot['competitor_vat']:7s}) "
                    f"diff {normalised_diff:+.1f}%"
                    f"{' [amended→matched]' if was_amended else ''}"
                )

            snapshot["competitor_price"]    = price
            # numeric(6,2) columns: clamp so one extreme value can never make the
            # whole snapshot insert fail (that silently dropped 51 VD rows once)
            _clamp = lambda v: None if v is None else max(-9999.99, min(9999.99, v))
            snapshot["diff_pct"]            = _clamp(diff_pct(our_price, price))
            snapshot["diff_pct_normalised"] = _clamp(normalised_diff)
        else:
            log.info(
                f"  ✗ {competitor['domain']:35s} "
                f"no price — {(result.get('error') or '')[:60]}"
                f"{' [amended, no price found]' if was_amended else ''}"
            )

    except Exception as e:
        snapshot["error_message"] = str(e)[:200]
        log.error(f"  Exception {sku['sku_id']} × {competitor['domain']}: {e}")
        import traceback
        log.error(f"  Traceback:\n{traceback.format_exc()}")
    finally:
        await ctx.close()

    return snapshot


# ── Visual Displays: re-check archived matches ────────────────────────────────

def recheck_vd_unavailable(sb: Client, comps: dict, specific_skus: list, specific_comp_ids: list) -> dict:
    """
    Archived ('unavailable') Visual Displays matches: if the product is back in
    the Visual Displays catalogue, move the match to 'review' in Match Manager
    with the note "Back in Visual Displays catalogue" (and, if our SKU is not
    one of the returned page's variants, "SKU not on this page").
    Uses the run's catalogue (one read per run); if it could not be read, the
    recheck is skipped this run.
    """
    stats = {"checked": 0, "back": 0, "still_gone": 0, "errors": 0}
    vd_ids = [cid for cid, c in comps.items() if VISUAL_DISPLAYS_DOMAIN in (c.get("domain") or "")]
    if specific_comp_ids:
        vd_ids = [i for i in vd_ids if i in specific_comp_ids]
    if not vd_ids:
        return stats

    q = (
        sb.table("competitor_matches")
        .select("id, sku_id, competitor_id, competitor_url, notes")
        .in_("competitor_id", vd_ids)
        .eq("match_status", "unavailable")
        .not_.is_("competitor_url", "null")
    )
    if specific_skus:
        q = q.in_("sku_id", specific_skus)
    rows = q.execute().data or []
    if not rows:
        return stats

    if not VD_STATE["loaded"]:
        with httpx.Client(follow_redirects=True) as c:
            VD_STATE["catalogue"] = fetch_vd_catalogue(c)
        VD_STATE["loaded"] = True
    cat = VD_STATE["catalogue"]
    if cat is None or not cat.complete:
        log.warning("VD archived re-check skipped — Visual Displays catalogue not available this run")
        stats["errors"] = len(rows)
        return stats

    log.info(f"Re-checking {len(rows)} archived Visual Displays matches against the catalogue")
    for row in rows:
        stats["checked"] += 1
        v = cat.variant_for_sku(row["sku_id"], row["competitor_url"])
        if v is None and not cat.has_handle(row["competitor_url"]):
            stats["still_gone"] += 1
            continue

        notes = strip_vd_notes(row.get("notes"), NOTE_ARCHIVED)
        now   = datetime.now(timezone.utc).isoformat()
        updates = {"match_status": "review", "human_reviewed": False, "updated_at": now}
        if v is not None:
            updates["competitor_url"]      = v.url
            updates["indicative_price"]    = v.price
            updates["indicative_price_at"] = now
            notes = strip_vd_notes(notes, NOTE_NOT_ON_PAGE)
        else:
            notes = add_vd_note(notes, NOTE_NOT_ON_PAGE, row["competitor_url"].split("?")[0])
        updates["notes"] = add_vd_note(notes, NOTE_BACK, "check and confirm")
        try:
            sb.table("competitor_matches").update(updates).eq("id", row["id"]).execute()
            stats["back"] += 1
            log.info(f"  ↺ {row['sku_id']} back in Visual Displays catalogue → review")
        except Exception as e:
            stats["errors"] += 1
            log.error(f"  VD recheck DB update failed for {row['sku_id']}: {e}")

    log.info(
        f"VD archived re-check: checked={stats['checked']} back={stats['back']} "
        f"still_gone={stats['still_gone']} errors={stats['errors']}"
    )
    return stats


# ── Main runner ────────────────────────────────────────────────────────────────

async def run_scraper(trigger: str = "scheduled"):
    sb     = create_client(SUPABASE_URL, SUPABASE_KEY)
    run_id = str(uuid.uuid4())

    sb.table("sync_runs").insert({
        "id": run_id, "trigger": trigger,
        "status": "running", "started_at": datetime.now(timezone.utc).isoformat(),
    }).execute()

    specific_skus    = [s.strip() for s in os.getenv("SCRAPER_SKUS", "").split(",")    if s.strip()]
    specific_comp_ids = [int(i.strip()) for i in os.getenv("COMPETITOR_IDS", "").split(",") if i.strip()]

    query = (
        sb.table("competitor_matches")
        .select(
            "sku_id, competitor_id, competitor_url, competitor_title, "
            "confidence, match_status, updated_at, competitor_image_url, "
            "previous_url, awaiting_scrape, notes, match_source, human_reviewed"
        )
        .in_("match_status", ["matched", "amended"])
        .not_.is_("competitor_url", "null")
    )
    if specific_skus:
        query = query.in_("sku_id", specific_skus)
    if specific_comp_ids:
        query = query.in_("competitor_id", specific_comp_ids)
    matched_rows = query.execute().data

    if not matched_rows:
        log.info("No confirmed/amended matches found — nothing to scrape.")
        sb.table("sync_runs").update({
            "status": "complete", "completed_at": datetime.now(timezone.utc).isoformat(),
            "skus_attempted": 0, "skus_succeeded": 0, "skus_failed": 0, "oos_flagged": 0,
        }).eq("id", run_id).execute()
        return

    amended_count = sum(1 for r in matched_rows if r["match_status"] == "amended")
    log.info(
        f"Scrape run {run_id} | {len(matched_rows)} confirmed matches "
        f"({amended_count} amended/awaiting rescrape) | workers={WORKERS}"
    )

    comp_query = sb.table("competitors").select("*").eq("active", True).order("id")
    if COMPETITOR_LIMIT > 0:
        comp_query = comp_query.limit(COMPETITOR_LIMIT)
    comps = {c["id"]: c for c in comp_query.execute().data}

    skipped_comp_ids = sorted({r["competitor_id"] for r in matched_rows} - set(comps))
    if skipped_comp_ids:
        log.warning(
            f"  {sum(1 for r in matched_rows if r['competitor_id'] in skipped_comp_ids)} "
            f"confirmed matches skipped — competitor(s) inactive or over limit: {skipped_comp_ids}"
        )

    matched_sku_ids = list({r["sku_id"] for r in matched_rows})
    skus = {}
    for i in range(0, len(matched_sku_ids), 200):
        for row in sb.table("skus").select("*").in_("sku_id", matched_sku_ids[i:i+200]).execute().data:
            skus[row["sku_id"]] = row

    work_items = [
        (skus[r["sku_id"]], comps[r["competitor_id"]], r)
        for r in matched_rows
        if r["sku_id"] in skus and r["competitor_id"] in comps
    ]

    log.info(f"  {len(work_items)} work items")

    stats = {"attempted": 0, "succeeded": 0, "failed": 0, "oos": 0, "amended_promoted": 0,
             "vd_archived": 0, "vd_queried": 0}
    sem   = asyncio.Semaphore(WORKERS)

    def archive_vd_match(sku: dict, comp: dict, match: dict):
        """Visual Displays removed the product (404): archive the match, no snapshot."""
        sb.table("competitor_matches").update({
            "match_status":    "unavailable",
            "awaiting_scrape": False,
            "updated_at":      datetime.now(timezone.utc).isoformat(),
            "notes":           add_vd_note(
                strip_vd_notes(match.get("notes"), NOTE_BACK),
                NOTE_ARCHIVED, "product page returns 404"),
        }).eq("sku_id", sku["sku_id"]).eq("competitor_id", comp["id"]).execute()
        stats["vd_archived"] += 1
        log.info(
            f"  ⊘ {sku['sku_id']} × {comp['domain']} archived "
            f"({match.get('match_status')} → unavailable): product removed"
        )

    async def process_item(sku: dict, comp: dict, match: dict):
        async with sem:
            stats["attempted"] += 1
            was_amended = match.get("match_status") == "amended"
            try:
                snap = await scrape_match(browser, sb, sku, comp, match, run_id)
                if snap.get("_vd_gone"):
                    archive_vd_match(sku, comp, match)
                    return
                write_snapshot(sb, snap)
                create_alerts(sb, snap, sku, comp, run_id)

                if snap["availability"] == "error":
                    stats["failed"] += 1
                else:
                    stats["succeeded"] += 1
                    if snap["availability"] == "out_of_stock":
                        stats["oos"] += 1

                url = match["competitor_url"]
                match_updates = {"updated_at": datetime.now(timezone.utc).isoformat()}

                if snap.get("_comp_title"):
                    match_updates["competitor_title"] = snap["_comp_title"]
                if snap.get("_og_image"):
                    match_updates["competitor_image_url"] = snap["_og_image"]

                # ── Persist canonical DD variant URL ───────────────────────────
                dd_vurl = snap.get("_dd_variant_url")
                if dd_vurl and dd_vurl != url:
                    match_updates["competitor_url"] = dd_vurl
                    log.info(
                        f"  DD: persisting variant URL for {sku['sku_id']} "
                        f"→ {dd_vurl}"
                    )

                # ── Persist canonical Alplas variation URL ─────────────────────
                alplas_vurl = snap.get("_alplas_variation_url")
                if alplas_vurl and alplas_vurl != url and not dd_vurl:
                    match_updates["competitor_url"] = alplas_vurl
                    log.info(
                        f"  Alplas: persisting variation URL for {sku['sku_id']} "
                        f"→ {alplas_vurl}"
                    )

                # ── Persist canonical DisplayWizard variant URL ────────────────
                # When blob matching resolves a specific ?variant=ID, store its
                # canonical URL so future runs take the Case A fast path.
                dw_vurl = snap.get("_dw_variant_url")
                if dw_vurl and dw_vurl != url and not dd_vurl and not alplas_vurl:
                    match_updates["competitor_url"] = dw_vurl
                    log.info(
                        f"  DW: persisting variant URL for {sku['sku_id']} "
                        f"→ {dw_vurl}"
                    )

                # ── Visual Displays: correct URL, or query a user's match ──────
                vd_vurl  = snap.get("_vd_variant_url")
                vd_query = snap.get("_vd_query")
                by_user  = (match.get("match_source") in ("human", "manual_correction")
                            or bool(match.get("human_reviewed")))
                if vd_query and by_user:
                    # A person chose this URL: keep it, price our SKU's variant,
                    # and flag "Query this" on the SKU page for them to decide.
                    match_updates["notes"] = add_vd_note(match.get("notes"), NOTE_QUERY, vd_query)
                    stats["vd_queried"] += 1
                    log.info(f"  VD: query raised for {sku['sku_id']}: {vd_query}")
                else:
                    if vd_vurl and vd_vurl != url:
                        match_updates["competitor_url"] = vd_vurl
                        log.info(
                            f"  VD: persisting variant URL for {sku['sku_id']} "
                            f"→ {vd_vurl}"
                        )
                    if vd_vurl and NOTE_QUERY in (match.get("notes") or ""):
                        match_updates["notes"] = strip_vd_notes(match.get("notes"), NOTE_QUERY)

                # ── Promote 'amended' → 'matched' once we get any usable result ──
                if was_amended:
                    if snap["availability"] not in ("error", "unavailable"):
                        match_updates["match_status"]    = "matched"
                        match_updates["awaiting_scrape"] = False
                        stats["amended_promoted"] += 1
                        log.info(
                            f"  ↑ {sku['sku_id']} × {comp['domain']} "
                            f"amended→matched (availability={snap['availability']})"
                        )
                    else:
                        log.warning(
                            f"  ⚠ {sku['sku_id']} × {comp['domain']} "
                            f"amended but page error/unavailable — keeping as amended"
                        )

                # Any successful scrape clears the "waiting to be scraped" flag
                # (previously only 'amended' rows were cleared, so it stuck forever)
                if (not was_amended and match.get("awaiting_scrape")
                        and snap["availability"] not in ("error", "unavailable")):
                    match_updates["awaiting_scrape"] = False

                if len(match_updates) > 1:
                    sb.table("competitor_matches").update(match_updates).eq(
                        "sku_id", sku["sku_id"]
                    ).eq("competitor_id", comp["id"]).execute()

            except Exception as e:
                stats["failed"] += 1
                log.error(f"Unhandled: {sku['sku_id']} × {comp['domain']}: {e}")
            finally:
                if not (VD_STATE["loaded"] and VISUAL_DISPLAYS_DOMAIN in (comp.get("domain") or "")):
                    await asyncio.sleep(random.uniform(DELAY_MIN, DELAY_MAX))

    # ── Indicative pass setup (review-status matches) ──────────────────────────
    # Only on full scheduled runs — targeted runs (SKU list / competitor ids)
    # stay confirmed-only so they finish quickly.
    ind_items = []
    ind_stats = {"attempted": 0, "priced": 0, "failed": 0}
    run_indicative = (
        SCRAPE_INDICATIVE and trigger == "scheduled"
        and not specific_skus and not specific_comp_ids
    )
    if run_indicative:
        review_rows, page_from = [], 0
        while True:
            batch = (
                sb.table("competitor_matches")
                .select(
                    "sku_id, competitor_id, competitor_url, competitor_title, "
                    "confidence, match_status, updated_at, competitor_image_url, notes"
                )
                .eq("match_status", "review")
                .not_.is_("competitor_url", "null")
                .order("sku_id").order("competitor_id")
                .range(page_from, page_from + 999)
                .execute().data
            )
            review_rows.extend(batch)
            if len(batch) < 1000:
                break
            page_from += 1000

        missing = list({r["sku_id"] for r in review_rows} - set(skus))
        for i in range(0, len(missing), 200):
            for row in sb.table("skus").select("*").in_("sku_id", missing[i:i+200]).execute().data:
                skus[row["sku_id"]] = row

        ind_items = [
            (skus[r["sku_id"]], comps[r["competitor_id"]], r)
            for r in review_rows
            if r["sku_id"] in skus and r["competitor_id"] in comps
            and skus[r["sku_id"]].get("price_ex_vat") is not None
        ]
        log.info(f"  {len(ind_items)} indicative (review) items queued after confirmed pass")

    async def process_indicative(sku: dict, comp: dict, match: dict):
        """Price an UNCONFIRMED match. Writes only to indicative_prices:
        no price_snapshots row, no alerts, no competitor_matches changes."""
        async with sem:
            ind_stats["attempted"] += 1
            try:
                # Don't refresh images for unconfirmed matches
                match = {**match, "competitor_image_url": match.get("competitor_image_url") or "skip",
                         "updated_at": datetime.now(timezone.utc).isoformat()}
                snap = await scrape_match(browser, sb, sku, comp, match, run_id)
                if snap.get("_vd_gone"):
                    archive_vd_match(sku, comp, match)
                    ind_stats["failed"] += 1
                    return
                row = {
                    "sku_id":              snap["sku_id"],
                    "competitor_id":       snap["competitor_id"],
                    "run_id":              run_id,
                    "scraped_at":          snap["scraped_at"],
                    "match_status":        "review",
                    "competitor_url":      snap["competitor_url"],
                    "competitor_price":    snap["competitor_price"],
                    "competitor_vat":      snap["competitor_vat"],
                    "availability":        snap["availability"],
                    "diff_pct":            snap["diff_pct"],
                    "diff_pct_normalised": snap["diff_pct_normalised"],
                    "competitor_unit_qty": snap["competitor_unit_qty"],
                    "confidence":          snap["confidence"],
                    "error_message":       snap["error_message"],
                }
                sb.table("indicative_prices").upsert(
                    row, on_conflict="sku_id,competitor_id"
                ).execute()
                if snap["competitor_price"] is not None:
                    ind_stats["priced"] += 1
                else:
                    ind_stats["failed"] += 1
            except Exception as e:
                ind_stats["failed"] += 1
                log.error(f"Indicative unhandled: {sku['sku_id']} × {comp['domain']}: {e}")
            finally:
                await asyncio.sleep(random.uniform(DELAY_MIN, DELAY_MAX))

    # Visual Displays: read the whole catalogue once (instead of a page per SKU)
    vd_ids = {cid for cid, c in comps.items() if VISUAL_DISPLAYS_DOMAIN in (c.get("domain") or "")}
    if any(c["id"] in vd_ids for _, c, _ in work_items) or any(c["id"] in vd_ids for _, c, _ in ind_items):
        def _load_vd():
            with httpx.Client(follow_redirects=True) as c:
                return fetch_vd_catalogue(c)
        VD_STATE["catalogue"] = await asyncio.to_thread(_load_vd)
        VD_STATE["loaded"] = True

    async with async_playwright() as pw:
        browser = await launch_browser(pw)
        await asyncio.gather(*[process_item(sku, comp, match) for sku, comp, match in work_items])

        # Record the confirmed pass straight away, so the dashboard shows it
        # even while the (slower) indicative pass is still running.
        sb.table("sync_runs").update({
            "skus_attempted": stats["attempted"], "skus_succeeded": stats["succeeded"],
            "skus_failed": stats["failed"], "oos_flagged": stats["oos"],
        }).eq("id", run_id).execute()

        if ind_items:
            log.info(f"Indicative pass: {len(ind_items)} review matches")
            await asyncio.gather(*[process_indicative(s, c, m) for s, c, m in ind_items])
        await browser.close()

    try:
        vd_recheck = recheck_vd_unavailable(sb, comps, specific_skus, specific_comp_ids)
    except Exception as e:
        vd_recheck = {"checked": 0, "back": 0, "still_gone": 0, "errors": 1}
        log.error(f"VD archived re-check failed: {e}")

    update = {
        "status": "complete", "completed_at": datetime.now(timezone.utc).isoformat(),
        "skus_attempted": stats["attempted"], "skus_succeeded": stats["succeeded"],
        "skus_failed": stats["failed"], "oos_flagged": stats["oos"],
    }
    if run_indicative:
        update["pairs_attempted"] = ind_stats["attempted"]
        update["prices_found"]    = ind_stats["priced"]
        update["notes"] = (
            f"Confirmed pass: {stats['attempted']} matches. "
            f"Indicative pass (review matches, stored in indicative_prices only): "
            f"{ind_stats['attempted']} attempted, {ind_stats['priced']} priced, "
            f"{ind_stats['failed']} no price."
        )
    sb.table("sync_runs").update(update).eq("id", run_id).execute()

    log.info(
        f"Run {run_id} complete — attempted={stats['attempted']} "
        f"succeeded={stats['succeeded']} failed={stats['failed']} "
        f"oos={stats['oos']} amended_promoted={stats['amended_promoted']} "
        f"vd_archived={stats['vd_archived']} vd_queried={stats['vd_queried']} "
        f"vd_back={vd_recheck['back']} | "
        f"indicative attempted={ind_stats['attempted']} priced={ind_stats['priced']}"
    )


if __name__ == "__main__":
    import sys
    trigger = sys.argv[1] if len(sys.argv) > 1 else "scheduled"
    asyncio.run(run_scraper(trigger))
