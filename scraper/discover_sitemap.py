"""
scraper/discover_sitemap.py  —-  Option C: keyword pre-filter + Claude API matching
═══════════════════════════════════════════════════════════════════════════════════

ARCHITECTURE
────────────
Runs one competitor at a time. For each competitor:

  Phase 1 — Harvest
    Fetch their sitemap(s), collect all product URLs, filter out blog/content pages.

  Phase 2 — Fetch & profile each product page
    For each product URL, fetch the page via httpx (or CF Worker for blocked
    domains) and extract: title, description, price, any product codes.
    Build a text profile of what their product actually is.

  Phase 3 — Keyword pre-filter
    Score the competitor product profile against every UKPOS SKU using a
    synonym-aware keyword scorer. Keep only the top 20 candidates.
    Products that score 0 against every SKU are discarded without an API call.

  Phase 4 — Claude API matching
    Send the competitor product details + top 20 SKU candidates to Claude.
    Claude reads both and returns the best 1-3 matches with confidence scores
    and brief reasoning. Only matches above MIN_CONFIDENCE are written.

  Phase 5 — Write to competitor_matches
    Best match written as match_status='review'. Ambiguous matches (top 2
    within 10 points) both written. Confirmed matches (match_status='matched')
    are never overwritten.

VISUAL DISPLAYS (Shopify) — variant-level matching
──────────────────────────────────────────────────
  One product page holds many variants (sizes / colours / fixings), each with
  its own SKU and price; the page shows only the first. Their variant SKUs are
  our SKU codes. So for every Visual Displays page:
    1. Fetch /products/<handle>.js (all variants, SKUs, prices in pence).
    2. Every variant whose SKU is one of our active SKUs is written straight in
       as a 'review' match: URL <page>?variant=<id>, that variant's own price,
       confidence 100, match_method 'vd_variant_sku'. No Claude call.
    3. Variants whose SKU is NOT one of ours go to Claude with the full variant
       list; Claude must name the exact variant_id or nothing is written.
  A bare page URL is never written for a multi-variant Visual Displays product.
  Visual Displays is read from its whole-catalogue feed (/products.json, ~10
  paced requests) instead of the sitemap plus a fetch per page, which got us
  rate-limited (HTTP 429). If the catalogue can't be read, VD is skipped.

ENVIRONMENT VARIABLES
─────────────────────
  SUPABASE_URL          required
  SUPABASE_SERVICE_KEY  required
  ANTHROPIC_API_KEY     required (for Claude matching step)
  CF_PROXY_URL          required for blocked domains (vkf-renzel etc.)
  COMPETITOR_IDS        comma-separated IDs to run (required — run one at a time)
  DISCOVER_SKUS         optional comma-separated SKU IDs — only match competitor pages
                        against these SKUs (SKU-list check from the app)
  DISCOVER_FORCE        'true' to re-run pairs already in review/rejected. Confirmed
                        ('matched') and rescrape-pending ('amended') matches are
                        NEVER overwritten, whatever this is set to (on 7 Dec 2026 a
                        force run replaced 486 confirmed Visual Displays matches).
  MIN_CONFIDENCE        minimum confidence to write a match (default 40)
  MAX_PAGES             max product pages to fetch per competitor (default 2000)
  LOG_LEVEL             DEBUG / INFO (default INFO)
  PAGE_FETCH_TIMEOUT    seconds per page fetch (default 15)
  ANTHROPIC_BATCH_SIZE  SKU candidates sent to Claude per call (default 20)
  ANTHROPIC_MODEL       Claude model id (default claude-sonnet-4-6)
"""

import gzip
import json
import logging
import os
import random
import re
import time
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlparse
from xml.etree import ElementTree as ET

import httpx
from supabase import create_client

from indigo_displays import INDIGO_DOMAIN, scrape_indigo_page
from visual_displays import (
    VISUAL_DISPLAYS_DOMAIN,
    NOTE_ARCHIVED,
    NOTE_NOT_ON_PAGE,
    child_code as vd_child_code,
    js_url as vd_js_url,
    price_gbp as vd_price_gbp,
    strip_vd_notes,
    variant_url as vd_variant_url,
    vd_get,
    fetch_vd_catalogue,
)
from common import (
    is_category_url, USER_AGENTS,
    detect_vat, detect_oos, diff_pct, normalise_price, extract_pack_qty,
)

# ── Logging ────────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s — %(message)s",
)
log = logging.getLogger("pricewatch.discover_sitemap")

# ── Config ─────────────────────────────────────────────────────────────────────
SUPABASE_URL      = os.environ["SUPABASE_URL"]
SUPABASE_KEY      = os.environ["SUPABASE_SERVICE_KEY"]
ANTHROPIC_API_KEY = os.environ["ANTHROPIC_API_KEY"]
CF_PROXY_URL      = os.getenv("CF_PROXY_URL", "")
FORCE             = os.getenv("DISCOVER_FORCE", "false").lower() == "true"
MIN_CONF          = int(os.getenv("MIN_CONFIDENCE", "40"))
MAX_PAGES         = int(os.getenv("MAX_PAGES", "2000"))
PAGE_TIMEOUT      = int(os.getenv("PAGE_FETCH_TIMEOUT", "15"))
BATCH_SIZE        = int(os.getenv("ANTHROPIC_BATCH_SIZE", "20"))
AMBIGUITY_MARGIN  = 10  # write top 2 if scores within this many points
CLAUDE_MODEL      = os.getenv("ANTHROPIC_MODEL", "claude-sonnet-4-6")
MAX_API_FAILS     = 5   # consecutive Claude API failures before a competitor run is aborted


class ClaudeAPIError(Exception):
    """The Claude API returned an error (bad key, no credit, unknown model, overloaded…)."""

_competitor_ids = [int(i.strip()) for i in os.getenv("COMPETITOR_IDS", "").split(",") if i.strip()]
_discover_skus  = [s.strip() for s in re.split(r"[,\s;]+", os.getenv("DISCOVER_SKUS", "")) if s.strip()]

# ── Domains routed via Cloudflare Worker ───────────────────────────────────────
CF_PROXY_DOMAINS = {
    "vkf-renzel.co.uk", "displaypro.co.uk", "shopfittingwarehouse.co.uk",
    "signwaves.co.uk", "sign-holders.co.uk", "signholdersdirect.co.uk",
    "snapframeswarehouse.co.uk", "topregal.co.uk", "luminati.co.uk",
}

def _needs_proxy(url: str) -> bool:
    host = urlparse(url).hostname or ""
    clean = host.replace("www.", "")
    return any(clean == d or clean.endswith("." + d) for d in CF_PROXY_DOMAINS)

# ── Content/blog URL filter ────────────────────────────────────────────────────
CONTENT_SIGNALS = [
    "/blog", "/blogs", "/news", "/articles", "/article", "/post/", "/posts/",
    "/journal/", "/resources/", "/guides/", "/guide/", "/tips/", "/about",
    "/terms", "/privacy", "/contact", "/faq", "/pages/", "/info/", "/help/",
]

def _is_content_url(url: str) -> bool:
    path = urlparse(url).path.lower()
    return any(s in path for s in CONTENT_SIGNALS)

def _is_product_url(url: str) -> bool:
    return not is_category_url(url) and not _is_content_url(url)

# ── Per-competitor sitemap config ──────────────────────────────────────────────
def _has_depth(url: str, n: int = 2) -> bool:
    return len([p for p in urlparse(url).path.rstrip("/").split("/") if p]) >= n

def _in_path(url: str, *segs: str) -> bool:
    path = urlparse(url).path.lower()
    return any(s in path for s in segs)

COMPETITOR_SITEMAPS = {
    1:  {"sitemap": "https://www.alplas.com/sitemap.xml",
         # Was _in_path(u, "/product/") and _is_product_url(u) — but
         # _is_product_url() wraps is_category_url() which auto-rejects ANY
         # URL with <=2 path segments. Alplas product URLs are exactly 2
         # segments (/product/slug/), so that check killed every real product.
         # _in_path(u, "/product/") alone is sufficient — category pages
         # won't have /product/ in their path.
         "filter":  lambda u: _in_path(u, "/product/") and not _is_content_url(u)},
    2:  {"sitemap": "https://www.chalkboardsuk.co.uk/store-products-sitemap.xml",
         # Was https://www.chalkboardsuk.co.uk/sitemap.xml with filter
         # _has_depth(u,2) and _is_product_url(u) — but every real product
         # on this Wix site is a single path segment (e.g. /welcome-sign-stand),
         # and is_category_url() in common.py auto-rejects ANY url with <=2
         # path segments, so that filter could never pass a single URL here.
         # Wix already splits its sitemap into a dedicated products-only file
         # (vs. blog-posts/blog-categories/store-categories/pages), so we
         # just harvest that file directly and accept everything in it.
         "filter":  lambda u: True},
    4:  {"sitemap": "https://www.discountdisplays.co.uk/sitemap.xml",
         # Was filtering on _in_path(u, "/products/") — but this site has
         # no "/products/" segment anywhere; it's a legacy static-HTML site
         # where both products AND category/info pages live flat under
         # /html/*.html at identical depth, so URL shape alone can't fully
         # separate them. We filter to /html/ + exclude known non-product
         # pages by name; any category page that slips through just gets a
         # wasted (harmless) Claude match attempt rather than a bad write,
         # since matches are still gated by confidence threshold downstream.
         "filter":  lambda u: _in_path(u, "/html/") and not _is_content_url(u) and not any(
             seg in u for seg in (
                 "delivery-returns", "resource-centre", "trade.html",
                 "digital-signage.html", "indoor-displays.html", "outdoor-displays.html",
                 "products-a-z.html", "new-products.html", "promotional-products.html",
                 "special-offers.html", "bespoke-projects", "testimonials",
                 "guides-and-advice", "request-a-quote", "plant-list", "cutting-capabilities",
                 "artwork-preparation", "artwork-design-service", "artwork-upload",
             )
         )},
    5:  {"sitemap": "https://displaypro.co.uk/sitemap.xml",
         "filter":  lambda u: _in_path(u, "/products/") and _is_product_url(u)},
    6:  {"sitemap": "https://displaysense.co.uk/sitemap.xml",
         # Was _has_depth(u,1) and _is_product_url(u) and "displaysense" in u
         # — the domain-substring check was a no-op (every URL on this
         # domain trivially contains it), and is_category_url()'s <=2
         # segment auto-reject would still have killed Shopify's real
         # /products/<slug> path (2 segments) regardless of has_depth(1).
         # Confirmed Shopify via /collections/, /collections/all URLs —
         # same platform as Display Pro/Alplas/ScreenMoove, same fix.
         "filter":  lambda u: _in_path(u, "/products/") and _is_product_url(u)},
    7:  {"sitemap": "https://www.displaywizard.co.uk/sitemap.xml",
         # Was filtering on _in_path(u, "/products/") — this WordPress site
         # has no "/products/" segment; real products sit at 2+ path
         # segments like /roller-banners/luxe-roller-banner-stands/, and
         # category landing pages are mostly 1 segment (/roller-banners/).
         # Deliberately NOT using _is_product_url()/is_category_url() here —
         # that helper auto-rejects any URL with <=2 path segments, which
         # would kill exactly the 2-segment product URLs this site uses.
         "filter":  lambda u: _has_depth(u, 2) and not _is_content_url(u)},
    8:  {"sitemap": "https://www.gadsby.co.uk/sitemaps-1-sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    9:  {"sitemap": "https://www.ghdisplay.co.uk/sitemap_index.xml",
         "filter":  lambda u: _in_path(u, "/product/", "/products/") and _is_product_url(u)},
    10: {
        "mode": "category_crawl",  # both xmlsitemap.php and sitemap.xml failed instantly — no working XML sitemap on this site
        "category_urls": [
            "https://www.harrisonproducts.com/products/",
            "https://www.harrisonproducts.com/shop-by/shop-by-industry/",
            "https://www.harrisonproducts.com/brands/",
            "https://www.harrisonproducts.com/product-catalogue/",
            # LOW CONFIDENCE — tried both the non-standard xmlsitemap.php
            # and the standard /sitemap.xml; both failed instantly with
            # "No URLs harvested", matching the genuine-no-sitemap
            # signature seen on Pavement Signs/Retail Acrylics/3D
            # Displays, not a filter problem. Site has a real HTML sitemap
            # at /sitemap.php listing deep category names (Shelf Edge
            # Solutions, Data Strips, Shelf Talkers, etc.) but no
            # confirmed URL slugs for those categories — only the seeds
            # above are confirmed live. No individual product-detail URL
            # was confirmed via search either, so product_link_pattern
            # below is a best-effort guess. Check diagnostic log closely
            # on first run and refine both the seed list and pattern.
        ],
        "product_link_pattern": re.compile(r"harrisonproducts\.com/[a-z0-9][a-z0-9\-]{4,}/?$"),
    },
    11: {"sitemap": "https://indigodisplays.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    12: {"sitemap": "https://www.luminati.co.uk/product-sitemap.xml",
         # Direct product sitemap — confirmed by UKPOS 2026-10-28.
         # Previously pointed at /sitemap.xml with a Shopify-style
         # "/products/" path filter, which was only a platform guess and
         # does not match this site's URLs. Accept everything in the
         # dedicated product file (a generic _is_product_url() filter would
         # reject 2-segment product URLs via is_category_url()).
         "filter":  lambda u: True},
    13: {
        "mode": "category_crawl",  # no working /sitemap.xml on this site — see notes below
        "category_urls": [
            "https://pavementsigns.com/gb/categories/",
            "https://pavementsigns.com/gb/categories/pavement-sign-accessories.aspx",
            # NOTE: seed list only — walk https://pavementsigns.com/gb/categories/
            # once to pull the full set of category URLs and add them here.
        ],
        "product_link_pattern": re.compile(r"/gb/products/[^/]+\.aspx$"),
    },
    14: {
        "mode": "category_crawl",  # no working /sitemap.xml on this site — see notes below
        "category_urls": [
            "https://www.retailacrylics.co.uk/cubes--boxes-99-c.asp",
            "https://www.retailacrylics.co.uk/pedestals-100-c.asp",
            "https://www.retailacrylics.co.uk/trays-101-c.asp",
            "https://www.retailacrylics.co.uk/display-cases-102-c.asp",
            "https://www.retailacrylics.co.uk/product-display-103-c.asp",
            "https://www.retailacrylics.co.uk/acrylic-sheets-72-c.asp",
            "https://www.retailacrylics.co.uk/wedding--event-149-c.asp",
            "https://www.retailacrylics.co.uk/printing-148-c.asp",
            # confirmed live from the site's own homepage nav — spot-check
            # against https://www.retailacrylics.co.uk/sitemap.asp for gaps.
        ],
        "product_link_pattern": re.compile(r"-\d+-p\.asp$"),
    },
    15: {"sitemap": "https://www.shopfittingwarehouse.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    16: {"sitemap": "https://www.sign-holders.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    17: {"sitemap": "https://www.signwaves.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    18: {
        "mode": "category_crawl",  # OpenCart site — HTML sitemap at ?route=information/sitemap
        "category_urls": [
            "https://www.snapframeswarehouse.co.uk/index.php?route=information/sitemap",
            # HTML sitemap lists all product links in one page — single seed is sufficient.
            # Previous approach used 15 hand-picked category URLs which gave incomplete
            # coverage (no A-boards/pavement-signs etc). The HTML sitemap should cover
            # the full catalogue. Retaining previous category seeds below as fallback
            # in case the sitemap page is blocked or returns no usable links.
            "https://www.snapframeswarehouse.co.uk/snap-frames-warehouse-full-product-catalogue",
            "https://www.snapframeswarehouse.co.uk/snap-frames",
            "https://www.snapframeswarehouse.co.uk/bespoke-snap-frames-poster-frames-clip-frame",
            "https://www.snapframeswarehouse.co.uk/external-lockable-poster-cases-from-snap-frames-warehouse",
            "https://www.snapframeswarehouse.co.uk/Silver-Snap-Frames",
            "https://www.snapframeswarehouse.co.uk/Coloured-Snap-Frames-Select-By-Colour",
            "https://www.snapframeswarehouse.co.uk/Snap-Frames-Select-By-Size",
            "https://www.snapframeswarehouse.co.uk/A0-Snap-Frames",
            "https://www.snapframeswarehouse.co.uk/20x30-Snap-Frames",
            "https://www.snapframeswarehouse.co.uk/32mm-snap-frames",
            "https://www.snapframeswarehouse.co.uk/square-snap-frames",
            "https://www.snapframeswarehouse.co.uk/weatherproof-snap-frames",
            "https://www.snapframeswarehouse.co.uk/cheap-snap-frames-from-snap-frames-warehouse",
            "https://www.snapframeswarehouse.co.uk/made-to-measure-snap-frames-from-snap-frames-warehouse",
            "https://www.snapframeswarehouse.co.uk/Convex-Backlighters",
        ],
        "product_link_pattern": re.compile(
            r"snapframeswarehouse\.co\.uk/[A-Za-z0-9][A-Za-z0-9\-]+$"
        ),
    },
    19: {"sitemap": "https://www.theretailfactory.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    20: {"sitemap": "https://www.uksignshop.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    21: {"sitemap": "https://www.ultimadisplays.com/sitemap.xml",
         # Was _has_depth(u,2) and _is_product_url(u) — but confirmed real
         # product pages here are depth-1 with short cryptic slugs (e.g.
         # /orientplus, /casete, /ocel, /door — verified via description
         # text, though re-checking these are "Products tagged with 'X'"
         # pages, i.e. tag/filter listings that happen to show one
         # product for narrow tags, not confirmed standalone product
         # pages). No /product/ prefix at all. The old depth>=2
         # requirement killed every one of them regardless.
         # UNRESOLVED — this still failed "No URLs harvested" after the
         # fix. Two possible causes, distinguishable via the diagnostic
         # log on next run: (1) if raw count is 0, this site's sitemap.xml
         # genuinely doesn't exist/resolve — switch to category_crawl
         # seeded with the confirmed tag pages (/orientplus, /casete,
         # /ocel, /door, /arch, /display, /kk114a) plus try locating a
         # genuine "browse all" catalogue page, noting the site may also
         # gate its full catalogue behind login ("request access to our
         # online ordering platform"), which would cap any approach's
         # coverage; (2) if raw count is >0 but filtered=0, this deny-list
         # is too aggressive — loosen it.
         "filter":  lambda u: _has_depth(u, 1) and not _is_content_url(u) and not any(
             seg in u.lower() for seg in (
                 "/about-us", "/applications", "/display-applications-uses",
                 "/tourism", "/newproducts", "/welcome-to-our-store",
                 "/resources-hub", "/login", "/brands", "/industries",
                 "/customer-support", "/brochures", "/become-a-trade-partner",
                 "/legal", "/terms", "/cookies",
             )
         )},
    22: {"sitemap": "https://www.verydisplays.com/sitemap_index.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    23: {"sitemap": "https://www.vkf-renzel.co.uk/sitemap-product.xml.gz",
         # Was https://www.vkf-renzel.co.uk/sitemap.xml with the generic
         # _has_depth(u,2) and _is_product_url(u) filter — confirmed via
         # diagnostic log that this killed all 5,772 real product URLs
         # (0 passed) while correctly rejecting the 919 category URLs in
         # sitemap-category.xml.gz. This is a JTL-Shop platform, which
         # already splits its sitemap index into dedicated category and
         # product files — same situation as Chalkboards UK's Wix setup.
         # Harvest the product file directly and accept everything in it.
         "filter":  lambda u: True},
    24: {"sitemap": "https://visualdisplays.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    25: {"sitemap": "topregal_products.xml",  # local seed file in scraper/seed_sitemaps/
         # Live URL https://www.topregal.co.uk/sitemaps/shop_2_sitemap_products_en.xml
         # sits behind a Cloudflare bot challenge (the Worker gets "Just a
         # moment..." HTML), so the sitemap was saved manually on 2026-10-28
         # (2,848 product URLs). Re-save the file to refresh the product list.
         # Direct product sitemap — confirmed by UKPOS 2026-10-05.
         # Previously pointed at /en/sitemap.xml (the sitemap index) which
         # yielded only category pages. This file is the dedicated product
         # sitemap for the JTL-Shop installation (same platform as VKF Renzel).
         # Accept all URLs from the product file without further filtering.
         "filter":  lambda u: True},
    26: {"sitemap": "https://screenmoove.com/sitemap.xml",
         # Was _has_depth(u,2) and _is_product_url(u) — confirmed Shopify
         # platform via site's own copy ("linked to its dedicated Shopify
         # collection URL") plus a real product URL found via search:
         # /products/digital-signage-software. HIGH CONFIDENCE.
         "filter":  lambda u: _in_path(u, "/products/") and _is_product_url(u)},
    27: {
        "mode": "category_crawl",  # /sitemap.xml is a real 404 on this site — see notes below
        "category_urls": [
            "https://www.3ddisplays.co.uk/sitemap",
            # The site's own human sitemap page — lists every top-level
            # category (Retail Displays & POS, Trays and Tubs, Shelving,
            # Card Display Stands, Slatwall Panels, Exhibition Displays &
            # Panels, Display Cabinets, etc.). Seeding with this one page
            # should surface the top-level category links; add specific
            # category URLs below if coverage from this alone proves thin.
            "https://www.3ddisplays.co.uk/exhibition-displays-panels-c276",
            "https://www.3ddisplays.co.uk/card-display-stands-c11",
            "https://www.3ddisplays.co.uk/display-cabinets-c10",
        ],
        # This platform uses a 3-tier taxonomy: -c### for categories/
        # subcategories, -t### for product/type listing pages (e.g.
        # /card-display-stands-c11/exhibition-card-racks-c54/card-racks-t478).
        # We don't have visibility into individual per-SKU product-detail
        # URLs (if they exist separately from -t### listing pages), so this
        # pattern accepts both tiers as candidates — some -c### entries may
        # be pure subcategories rather than individual products. Confidence
        # here is lower than the other category_crawl configs; worth
        # spot-checking match quality after the first run.
        "product_link_pattern": re.compile(r"-[ct]\d+(?:/|$)"),
    },
    28: {"sitemap": "https://www.bludisplay.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    29: {"sitemap": "https://www.viking-direct.co.uk/sitemap.xml",
         "filter":  lambda u: _has_depth(u, 2) and _is_product_url(u)},
    30: {"sitemap": "https://www.signholdersdirect.co.uk/sitemap.xml",
         # Previously had NO config at all — discovery had never been
         # attempted for this competitor. Very sparse web presence (small
         # site, thin search index) — no individual product URL could be
         # confirmed. Note: this is a completely separate company from
         # "Sign Holders" (id 16, sign-holders.co.uk) despite the similar
         # name — don't conflate the two. Also one of the six CF-proxied
         # domains (now correctly routed since the CF_PROXY_URL fix).
         # LOW CONFIDENCE — safe generic filter (avoids the is_category_url
         # landmine); verify via diagnostic log on first real run.
         "filter":  lambda u: _has_depth(u, 2) and not _is_content_url(u)},
}

# ── Synonym groups ─────────────────────────────────────────────────────────────
# Each group is a set of terms that mean the same product type.
# A competitor product containing ANY term in a group scores a hit
# against a UKPOS SKU that also contains ANY term in that same group.
SYNONYM_GROUPS = [
    # Snap frames
    {"snap frame", "click frame", "poster frame", "aluminium frame", "display frame",
     "snap frames", "click frames", "poster frames", "snapframe", "clickframe"},
    # A-boards / pavement signs
    {"a board", "a-board", "aboard", "pavement sign", "sandwich board", "forecourt sign",
     "footpath sign", "sidewalk sign", "pavement board", "street sign", "a frame sign",
     "a-frame sign", "display board", "outdoor sign board"},
    # Showcard / card stands
    {"showcard", "show card", "card stand", "pos stand", "price card", "ticket stand",
     "card holder", "showcard stand", "show card stand", "ticket holder stand",
     "price ticket", "label holder"},
    # Leaflet / brochure holders
    {"leaflet holder", "brochure holder", "literature holder", "pamphlet holder",
     "flyer holder", "leaflet dispenser", "brochure dispenser", "literature stand",
     "leaflet rack", "brochure rack", "magazine holder", "catalogue holder",
     "leaflet display", "brochure display", "flyer display"},
    # Acrylic poster holders / sleeves
    {"acrylic poster", "poster sleeve", "poster pocket", "sign holder", "display pocket",
     "poster holder", "acrylic sign", "acrylic frame", "perspex poster", "clear poster",
     "poster display", "wall poster holder"},
    # Noticeboards
    {"noticeboard", "notice board", "bulletin board", "pin board", "pinboard",
     "message board", "felt board", "cork board", "corkboard"},
    # Slatwall
    {"slatwall", "slat wall", "slotted panel", "slatboard", "gondola panel",
     "slot panel", "slat panel", "slatwall panel"},
    # Gridwall / mesh
    {"gridwall", "grid panel", "mesh panel", "wire grid", "display grid",
     "grid display", "wire mesh", "grid wall", "mesh display"},
    # Cafe / queue barriers
    {"cafe barrier", "queue barrier", "crowd barrier", "stanchion", "belt barrier",
     "rope barrier", "barrier system", "crowd control", "queue management",
     "retractable barrier", "rope stanchion"},
    # Cable / wire display systems
    {"cable display", "wire display", "hanging poster", "suspended display",
     "cable kit", "wire kit", "poster cable", "window cable", "cable system",
     "rod system", "poster rod", "hanging system"},
    # LED / illuminated displays
    {"led display", "led poster", "led window", "illuminated display", "light box",
     "lightbox", "led light box", "led frame", "led panel", "backlit display",
     "illuminated frame", "led sign"},
    # Fabric tension / pop-up displays
    {"fabric tension", "tension display", "fabric display", "pop up fabric",
     "seg display", "fabric frame", "fabric banner", "tension fabric",
     "fabric exhibition", "popup display", "pull up", "roll up", "banner stand"},
    # Sign holders / wall sign holders
    {"sign holder", "wall sign holder", "wall mount sign", "wall mounted sign",
     "sign stand", "sign frame", "sign display", "poster sign holder"},
    # Acrylic / perspex materials
    {"acrylic", "perspex", "plexiglass", "clear plastic", "pmma", "clear acrylic"},
    # Aluminium / metal
    {"aluminium", "aluminum", "anodised", "anodized", "metal frame", "alloy frame"},
    # Wooden / MDF
    {"mdf", "wood", "wooden", "timber", "oak", "beech", "pine"},
    # Chalkboard / blackboard
    {"chalkboard", "chalk board", "blackboard", "black board", "chalk sign",
     "chalkboard sign", "writeable board", "erasable board"},
    # Window displays / shop window
    {"window display", "shop window", "retail window", "window kit",
     "window hanging", "window sign"},
    # Suction / adhesive fixings
    {"suction cup", "suction hook", "suction pad", "adhesive hook",
     "adhesive pad", "sticky hook"},
    # Magnetic
    {"magnetic", "magnet", "magnetic frame", "magnetic sign", "magnetic holder"},
    # Ticket / price labels
    {"ticket holder", "price label", "price tag", "shelf ticket", "shelf label",
     "price strip", "data strip", "label strip", "shelf edge"},
]

# Build a flat lookup: term → group_id
_TERM_TO_GROUP: dict[str, int] = {}
for _gid, _group in enumerate(SYNONYM_GROUPS):
    for _term in _group:
        _TERM_TO_GROUP[_term.lower()] = _gid

# Standard sizes — must match exactly
SIZE_PATTERN = re.compile(
    r"\b(a0|a1|a2|a3|a4|a5|a6|a7|dl|1/3\s*a4|half\s*a4|"
    r"\d+\s*x\s*\d+\s*(?:mm|cm)?)\b",
    re.I
)


def _extract_groups(text: str) -> set[int]:
    """Return set of synonym group IDs present in text."""
    t = text.lower()
    hits = set()
    # Check multi-word terms first (longest first to avoid partial matches)
    for term in sorted(_TERM_TO_GROUP.keys(), key=len, reverse=True):
        if term in t:
            hits.add(_TERM_TO_GROUP[term])
    return hits


def _extract_sizes(text: str) -> set[str]:
    return {m.group(0).upper().replace(" ", "") for m in SIZE_PATTERN.finditer(text)}


def keyword_score(comp_profile: str, sku_text: str) -> int:
    """
    Score how well a competitor product profile matches a UKPOS SKU.
    Returns 0-100.

    Scoring:
      - Each matching synonym group: +25 (max 50 from groups)
      - Size match: +30 if sizes present and match, -20 if sizes present and mismatch
      - Price proximity: scored separately and added by caller
      - Bonus +10 for SKU code found in competitor text
    """
    score = 0

    comp_groups = _extract_groups(comp_profile)
    sku_groups  = _extract_groups(sku_text)

    matching_groups = comp_groups & sku_groups
    score += min(50, len(matching_groups) * 25)

    # Size matching
    comp_sizes = _extract_sizes(comp_profile)
    sku_sizes  = _extract_sizes(sku_text)
    if sku_sizes:
        if comp_sizes & sku_sizes:
            score += 30
        elif comp_sizes:
            score -= 20  # sizes present but mismatched — penalise

    return max(0, min(100, score))


# ── Sitemap fetching ───────────────────────────────────────────────────────────
NS = {"sm": "http://www.sitemaps.org/schemas/sitemap/0.9"}

def _ua() -> str:
    return random.choice(USER_AGENTS)

SEED_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "seed_sitemaps")

def _fetch_xml(client: httpx.Client, url: str) -> Optional[ET.Element]:
    try:
        if not url.startswith("http"):
            # Local seed file (sitemap saved manually because the live site
            # blocks automated fetches). Path is relative to seed_sitemaps/.
            with open(os.path.join(SEED_DIR, url), "rb") as fh:
                content = fh.read()
            log.info(f"  Using local seed sitemap {url} ({len(content)} bytes)")
        elif _needs_proxy(url):
            if not CF_PROXY_URL:
                log.warning(f"  CF_PROXY_URL not set, skipping {url}")
                return None
            r = client.post(CF_PROXY_URL, json={"url": url}, timeout=30)
            data = r.json()
            log.debug(f"  CF proxy status={data.get('status')} for {url}")
            raw = data.get("html", "") or ""
            if not raw:
                log.warning(
                    f"  Proxy gave no sitemap content for {url}: http={r.status_code} "
                    f"keys={list(data.keys())} status={data.get('status')} "
                    f"error={str(data.get('error'))[:200]}"
                )
            content = raw.encode() if isinstance(raw, str) else raw
            log.debug(f"  CF proxy content[:400]: {content[:400]}")
            if b"Just a moment" in content[:2000]:
                log.warning(f"  Blocked by bot challenge (Cloudflare) fetching {url}")
                return None
        else:
            r = client.get(url, timeout=30, follow_redirects=True,
                           headers={"User-Agent": _ua(), "Accept-Encoding": "gzip, deflate"})
            if r.status_code != 200:
                log.warning(f"  HTTP {r.status_code} fetching sitemap {url}")
                return None
            content = r.content
        if content[:2] == b"\x1f\x8b":
            content = gzip.decompress(content)
        try:
            return ET.fromstring(content)
        except ET.ParseError as e:
            # Some sitemap generators (commonly WordPress/Yoast) emit a
            # leading BOM, stray whitespace, or a duplicate/misplaced
            # <?xml ...?> / <?xml-stylesheet ...?> declaration before the
            # real prolog — expat rejects all of these with "XML or text
            # declaration not at start of entity" even though the actual
            # sitemap content is completely valid. Strip everything before
            # the real root element and retry with a clean synthetic
            # declaration rather than giving up on an otherwise-good file.
            log.debug(f"  Initial XML parse failed for {url} ({e}), retrying with sanitised content")
            cleaned = content.lstrip(b"\xef\xbb\xbf").lstrip()
            m = re.search(rb"<(urlset|sitemapindex)[\s>]", cleaned)
            if m:
                cleaned = b'<?xml version="1.0" encoding="UTF-8"?>\n' + cleaned[m.start():]
                try:
                    return ET.fromstring(cleaned)
                except ET.ParseError as e2:
                    log.warning(f"  Sitemap fetch error {url}: {e2} — content[:300]: {content[:300]}")
                    return None
            log.warning(f"  Sitemap fetch error {url}: {e} — content[:300]: {content[:300]}")
            return None
    except Exception as e:
        log.warning(f"  Sitemap fetch error {url}: {e}")
        return None


def harvest_urls(client: httpx.Client, sitemap_url: str, url_filter,
                 max_urls: int = 50000, _depth: int = 0) -> list[str]:
    root = _fetch_xml(client, sitemap_url)
    if root is None:
        return []

    tag = root.tag.lower()
    indent = "  " * _depth

    def _find_all(parent, local_name):
        # Namespace-agnostic fallback: some sitemap generators declare a
        # nonstandard or missing default namespace, which silently breaks
        # the sm:-prefixed findall() below (0 results, no error, no
        # exception — just a wrong empty answer). {*} matches any
        # namespace (or none) for the given local tag name.
        found = parent.findall(f".//sm:{local_name}", NS)
        if not found:
            found = parent.findall(f".//{{*}}{local_name}")
        return found

    if "sitemapindex" in tag:
        children = _find_all(root, "sitemap")
        log.info(f"  {indent}Sitemap index {sitemap_url}: {len(children)} child sitemap(s)")
        urls = []
        for sm_el in children:
            loc_el = sm_el.find("sm:loc", NS)
            if loc_el is None:
                loc_el = sm_el.find("{*}loc")
            child = (loc_el.text or "").strip() if loc_el is not None else ""
            if child:
                urls.extend(harvest_urls(client, child, url_filter, max_urls - len(urls), _depth + 1))
            if len(urls) >= max_urls:
                break
        return urls[:max_urls]

    loc_els = _find_all(root, "loc")
    raw_urls = [(el.text or "").strip() for el in loc_els]
    raw_urls = [u for u in raw_urls if u]

    urls = [u for u in raw_urls if url_filter(u)]
    log.info(
        f"  {indent}{sitemap_url}: {len(raw_urls)} raw URL(s) in file, "
        f"{len(urls)} passed the product-URL filter"
    )
    if raw_urls and not urls:
        log.info(f"  {indent}Filtered out everything — sample raw URLs: {raw_urls[:3]}")
    elif not raw_urls:
        log.info(f"  {indent}Root tag was '{root.tag}' — 0 <loc> elements found at all (check for a namespace or format the parser doesn't recognise)")

    return urls[:max_urls]


def harvest_category_urls(client: httpx.Client, category_urls: list[str],
                          product_link_pattern: "re.Pattern",
                          max_pages_per_category: int = 15,
                          page_param: str = "page") -> list[str]:
    """
    Fallback harvester for sites with no working /sitemap.xml.
    Crawls each category/listing URL (and paginates it) collecting links
    that match product_link_pattern. Stops paginating a category once a
    page yields no new URLs.
    """
    from urllib.parse import urljoin

    all_urls: set[str] = set()
    for cat_url in category_urls:
        page = 1
        while page <= max_pages_per_category:
            if page == 1:
                url = cat_url
            else:
                sep = "&" if "?" in cat_url else "?"
                url = f"{cat_url}{sep}{page_param}={page}"

            html = _fetch_html(client, url)
            if not html:
                break

            found_this_page = set()
            for href in re.findall(r'href=["\']([^"\']+)["\']', html):
                full = urljoin(url, href).split("#")[0]
                if product_link_pattern.search(full):
                    found_this_page.add(full)

            new = found_this_page - all_urls
            all_urls |= found_this_page

            if page > 1 and not new:
                break  # this page added nothing new — end of pagination
            page += 1

    return sorted(all_urls)


# ── Page fetching & extraction ─────────────────────────────────────────────────

_challenge_pages = 0
_proxy_diag = 0

def _fetch_html(client: httpx.Client, url: str) -> str:
    """Fetch a page, routing via CF Worker if needed. Returns raw HTML or ''."""
    global _proxy_diag, _challenge_pages
    if _needs_proxy(url):
        if not CF_PROXY_URL:
            log.warning(f"  CF_PROXY_URL not set, skipping {url}")
            return ""
        try:
            r = client.post(CF_PROXY_URL, json={"url": url}, timeout=30)
            data = r.json()
            html = data.get("html", "") or ""
            if not html and _proxy_diag < 5:
                _proxy_diag += 1
                log.warning(
                    f"  Proxy gave no HTML for {url}: http={r.status_code} "
                    f"keys={list(data.keys())} status={data.get('status')} "
                    f"error={str(data.get('error'))[:200]}"
                )
            if "<title>Just a moment" in html[:3000]:
                _challenge_pages += 1
                if _challenge_pages <= 3 or _challenge_pages % 100 == 0:
                    log.warning(f"  Bot challenge page returned for {url} "
                                f"(total so far: {_challenge_pages})")
                return ""
            return html
        except Exception as e:
            if _proxy_diag < 5:
                _proxy_diag += 1
                log.warning(f"  Proxy request failed for {url}: {type(e).__name__}: {str(e)[:200]}")
            return ""
    try:
        r = client.get(url, timeout=PAGE_TIMEOUT, follow_redirects=True,
                       headers={"User-Agent": _ua()})
        return r.text if r.status_code == 200 else ""
    except Exception:
        return ""


def extract_product_profile(html: str, url: str) -> dict:
    """
    Extract product details from a page.
    Returns: {title, description, price, sku_codes, profile_text}
    """
    if not html:
        return {}

    # ── Title ──────────────────────────────────────────────────────────────────
    title = ""
    # JSON-LD first
    for jld_text in re.findall(
        r'<script[^>]*application/ld.json[^>]*>(.*?)</script>', html, re.I | re.S
    ):
        try:
            data = json.loads(jld_text)
            items = data if isinstance(data, list) else [data]
            flat = []
            for item in items:
                flat.extend(item.get("@graph", [item]))
            for item in flat:
                if item.get("@type") == "Product":
                    title = item.get("name", "")
                    break
            if title:
                break
        except Exception:
            pass

    if not title:
        m = re.search(r"<title[^>]*>(.*?)</title>", html, re.I | re.S)
        if m:
            raw = re.sub(r"<[^>]+>", "", m.group(1)).strip()
            title = re.sub(r"\s*[\|\-–]\s*.{3,60}$", "", raw).strip()

    # ── Description ───────────────────────────────────────────────────────────
    description = ""
    # JSON-LD
    for jld_text in re.findall(
        r'<script[^>]*application/ld.json[^>]*>(.*?)</script>', html, re.I | re.S
    ):
        try:
            data = json.loads(jld_text)
            items = data if isinstance(data, list) else [data]
            flat = []
            for item in items:
                flat.extend(item.get("@graph", [item]))
            for item in flat:
                if item.get("@type") == "Product" and item.get("description"):
                    description = item["description"][:500]
                    break
            if description:
                break
        except Exception:
            pass

    if not description:
        m = re.search(r'<meta[^>]*name=["\']description["\'][^>]*content=["\']([^"\']{10,400})',
                      html, re.I)
        if not m:
            m = re.search(r'content=["\']([^"\']{10,400})["\'][^>]*name=["\']description["\']',
                          html, re.I)
        if m:
            description = m.group(1).strip()

    # ── Price ─────────────────────────────────────────────────────────────────
    price = None
    for jld_text in re.findall(
        r'<script[^>]*application/ld.json[^>]*>(.*?)</script>', html, re.I | re.S
    ):
        try:
            data = json.loads(jld_text)
            items = data if isinstance(data, list) else [data]
            flat = []
            for item in items:
                flat.extend(item.get("@graph", [item]))
            for item in flat:
                if item.get("@type") == "Product":
                    offers = item.get("offers", {})
                    if isinstance(offers, list):
                        offers = offers[0]
                    p = offers.get("price") or offers.get("lowPrice")
                    if p:
                        price = float(str(p).replace(",", ""))
                        break
            if price:
                break
        except Exception:
            pass

    if not price:
        m = re.search(r'itemprop=[^>]*price[^>]*content="([^"]+)"', html, re.I)
        if not m:
            m = re.search(r'content="([^"]+)"[^>]*itemprop=[^>]*price', html, re.I)
        if m:
            try:
                price = float(m.group(1).replace(",", ""))
            except Exception:
                pass

    if not price:
        prices = []
        for p in re.findall(r"£\s*([\d,]+\.\d{2})", html):
            try:
                v = float(p.replace(",", ""))
                if 0.01 < v < 9999:
                    prices.append(v)
            except Exception:
                pass
        if prices:
            prices.sort()
            price = prices[len(prices) // 2]

    # ── SKU codes ─────────────────────────────────────────────────────────────
    sku_codes = []
    for pattern in [
        r'sku["\']?\s*[:=]\s*["\']?([A-Z0-9\-]{3,20})',
        r'product.?code["\']?\s*[:=]\s*["\']?([A-Z0-9\-]{3,20})',
        r'model["\']?\s*[:=]\s*["\']?([A-Z0-9\-]{3,20})',
        r'mpn["\']?\s*[:=]\s*["\']?([A-Z0-9\-]{3,20})',
        r'item_number["\']?\s*[:=]\s*["\']?([A-Z0-9\-]{3,20})',
    ]:
        for m in re.finditer(pattern, html, re.I):
            code = m.group(1).strip().upper()
            if 3 <= len(code) <= 20 and code not in sku_codes:
                sku_codes.append(code)

    # ── Combined profile text ──────────────────────────────────────────────────
    profile = " ".join(filter(None, [title, description])).strip()

    return {
        "title":       title,
        "description": description,
        "price":       price,
        "sku_codes":   sku_codes[:5],
        "profile":     profile,
        "url":         url,
    }


# ── Price proximity scoring ────────────────────────────────────────────────────

def price_score(comp_price: Optional[float], sku_price: float,
                sku_unit_qty: Optional[int]) -> int:
    """
    Score price proximity. Returns 0-20.
    Accounts for inc-VAT by testing both comp_price and comp_price/1.2.
    Accounts for pack sizes by testing comp_price / sku_unit_qty.
    """
    if not comp_price or not sku_price:
        return 0

    # Candidate prices to test: raw, ex-VAT, and per-unit versions
    candidates = [comp_price, comp_price / 1.2]
    if sku_unit_qty and sku_unit_qty > 1:
        candidates += [comp_price / sku_unit_qty, (comp_price / 1.2) / sku_unit_qty]

    best = 0
    for c in candidates:
        ratio = c / sku_price if sku_price > 0 else 99
        if 0.7 <= ratio <= 1.3:
            best = 20   # within 30%
        elif 0.5 <= ratio <= 2.0:
            best = max(best, 10)  # within 2x
        elif 0.3 <= ratio <= 3.0:
            best = max(best, 5)   # within 3x

    return best


# ── Claude API matching ────────────────────────────────────────────────────────

def claude_match(comp: dict, candidates: list[dict]) -> list[dict]:
    """
    Ask Claude to match a competitor product to the best UKPOS SKU(s).

    comp: {title, description, price, sku_codes, url}
    candidates: list of {sku_id, short_title, full_title, price_ex_vat, unit_qty, keyword_score}

    Returns list of {sku_id, confidence, reasoning} sorted by confidence desc.
    """
    if not candidates:
        return []

    cand_text = "\n".join([
        f"  [{i+1}] SKU={c['sku_id']} | {c['full_title'] or c['short_title']} "
        f"| £{c['price_ex_vat']} ex-VAT"
        + (f" (pack of {c['unit_qty']})" if c.get('unit_qty') and c['unit_qty'] > 1 else "")
        for i, c in enumerate(candidates)
    ])

    variants  = comp.get("variants") or []
    if variants:
        price_str = "varies by variant — see the variant list"
    else:
        price_str = f"£{comp['price']:.2f}" if comp.get("price") else "unknown"
    codes_str = ", ".join(comp["sku_codes"]) if comp.get("sku_codes") else "none found"

    variant_block = ""
    variant_rule  = ""
    variant_fmt   = ""
    if variants:
        vlines = "\n".join(
            f"  variant_id={v['variant_id']} | {v['title']} | "
            + (f"£{v['price']:.2f}" if v.get("price") is not None else "price unknown")
            + (f" | their code {v['sku']}" if v.get("sku") else "")
            for v in variants
        )
        variant_block = f"""
This page sells several variants, each a different product with its own price:
{vlines}
"""
        variant_rule = """- This page has several variants. For every match you MUST give the variant_id of the
  ONE variant that is the same product as our SKU (same size, colour, fixing, pack).
  If no single variant above is that product, do not return that SKU.
"""
        variant_fmt = ', "variant_id": "1234567890"'

    prompt = f"""You are a product matching expert for a UK point-of-sale and display products business.

A competitor is selling the following product:
  URL: {comp['url']}
  Title: {comp['title']}
  Description: {comp['description'] or 'not available'}
  Price: {price_str} (may be inc or ex VAT — unknown)
  Product codes on page: {codes_str}
{variant_block}
Our SKU catalogue candidates (pre-filtered by keyword relevance):
{cand_text}

Task: Identify which of our SKUs this competitor product matches, if any.
A match means they are selling the same product (same type, same size/format, same material where relevant).
Price proximity is a useful signal but not a hard requirement.
Pack size differences are acceptable if the underlying unit is the same product.

Rules:
- Only match if you are genuinely confident this is the same product
- Size must match (A4≠A3, A3≠A2 etc.) — this is a hard requirement
- Material must broadly match (acrylic≠wood, aluminium≠plastic)
- Product type must match (a snap frame is not a leaflet holder)
- If no candidate is a genuine match, say so
{variant_rule}
Respond ONLY with a JSON array. No preamble, no explanation outside the JSON.
Format:
[
  {{"sku_id": "SKU123", "confidence": 75, "reasoning": "one sentence"{variant_fmt}}},
  {{"sku_id": "SKU456", "confidence": 60, "reasoning": "one sentence"{variant_fmt}}}
]

Return up to 3 matches in descending confidence order. Return [] if no match."""

    data = None
    for attempt in range(1, 4):
        try:
            r = httpx.post(
                "https://api.anthropic.com/v1/messages",
                headers={
                    "x-api-key":         ANTHROPIC_API_KEY,
                    "anthropic-version": "2023-06-01",
                    "content-type":      "application/json",
                },
                json={
                    "model":      CLAUDE_MODEL,
                    "max_tokens": 500,
                    "messages":   [{"role": "user", "content": prompt}],
                },
                timeout=60,
            )
        except httpx.HTTPError as e:
            if attempt == 3:
                raise ClaudeAPIError(f"network error: {e}") from e
            time.sleep(5 * attempt)
            continue
        if r.status_code == 200:
            data = r.json()
            break
        try:
            err = r.json().get("error", {})
            msg = f"{r.status_code} {err.get('type', '')}: {err.get('message', r.text[:200])}"
        except Exception:  # noqa: BLE001
            msg = f"{r.status_code} {r.text[:200]}"
        # 429 rate limit, 529 overloaded, 5xx: wait and retry. Anything else (401 bad key,
        # 400 low credit / unknown model, 403…) will not fix itself.
        if r.status_code in (429, 500, 502, 503, 529) and attempt < 3:
            wait = float(r.headers.get("retry-after") or 10 * attempt)
            log.info(f"  Claude API {msg} — retrying in {wait:.0f}s")
            time.sleep(min(wait, 60))
            continue
        raise ClaudeAPIError(msg)

    try:
        text = data["content"][0]["text"].strip()
        # Strip markdown code fences if present
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.I)
        text = re.sub(r"\s*```$", "", text)
        matches = json.loads(text)
        if isinstance(matches, list):
            return [m for m in matches if isinstance(m, dict) and "sku_id" in m]
        return []
    except Exception as e:  # noqa: BLE001  — a malformed answer is a no-match, not an API failure
        log.warning(f"  Could not parse Claude answer: {e}")
        return []


# ── DB helpers ─────────────────────────────────────────────────────────────────

def upsert_match(sb, sku_id: str, competitor_id: int, url: str, title: str,
                 confidence: int, method: str, reasoning: str = ""):
    sb.table("competitor_matches").upsert(
        {
            "sku_id":           sku_id,
            "competitor_id":    competitor_id,
            "competitor_url":   url,
            "competitor_title": title or None,
            "match_status":     "review",
            "confidence":       confidence,
            "match_method":     method,
            "match_source":     "scraper_auto",
            "human_reviewed":   False,
            "updated_at":       datetime.now(timezone.utc).isoformat(),
        },
        on_conflict="sku_id,competitor_id",
    ).execute()


# ── Visual Displays helpers ───────────────────────────────────────────────────

def fetch_vd_product(client: httpx.Client, url: str) -> Optional[dict]:
    """Visual Displays /products/<handle>.js — all variants with SKUs. None on failure."""
    if "/products/" not in (url or ""):
        return None
    try:
        r = vd_get(client, vd_js_url(url), timeout=PAGE_TIMEOUT, follow_redirects=True,
                   headers={"User-Agent": _ua(),
                            "Accept": "application/json,text/javascript,*/*;q=0.8"})
        if r.status_code == 200:
            return r.json()
        log.debug(f"  VD .js HTTP {r.status_code} for {url}")
    except Exception as e:
        log.debug(f"  VD .js fetch failed for {url}: {e}")
    return None


def vd_variant_rows(product: dict, page_url: str) -> list[dict]:
    rows = []
    for v in (product or {}).get("variants") or []:
        if v.get("id") is None:
            continue
        rows.append({
            "variant_id": str(v["id"]),
            "sku":        vd_child_code(v.get("sku")),
            "title":      str(v.get("title") or v.get("public_title") or ""),
            "price":      vd_price_gbp(v),
            "url":        vd_variant_url(page_url, v["id"]),
        })
    return rows


def clear_vd_flags(sb, sku_id: str, competitor_id: int):
    """A fresh variant-level match replaces any archived / wrong-page note."""
    try:
        res = sb.table("competitor_matches").select("id,notes") \
                .eq("sku_id", sku_id).eq("competitor_id", competitor_id).execute().data
        if res and res[0].get("notes"):
            new = strip_vd_notes(res[0]["notes"], NOTE_ARCHIVED, NOTE_NOT_ON_PAGE)
            if new != res[0]["notes"]:
                sb.table("competitor_matches").update({"notes": new}).eq("id", res[0]["id"]).execute()
    except Exception as e:
        log.debug(f"  Could not clear VD notes for {sku_id}: {e}")


# ── Snapshot writer ───────────────────────────────────────────────────────────

def write_snapshot(sb, sku: dict, competitor_id: int, url: str,
                   raw_price: Optional[float], vat_status: str,
                   html: str, confidence: int, run_id: str):
    """
    Write a provisional price snapshot at discovery time.
    Uses the price already extracted from the page so we don't fetch it again.
    VAT is normalised to ex-VAT using detect_vat() result.
    The scrape run will overwrite this with a properly extracted price on its
    next cycle — this just means the dashboard shows a price immediately
    rather than waiting days for the next scheduled scrape.
    """
    if not raw_price:
        return

    our_price  = float(sku["_price"])
    unit_qty   = sku.get("unit_qty") or 1
    body_text  = re.sub(r"<[^>]+>", " ", html)

    # Normalise to ex-VAT
    vat    = vat_status or detect_vat(body_text)
    ex_vat = normalise_price(raw_price, vat)

    # Provisional diff — no pack-qty normalisation at discovery time.
    # extract_pack_qty on a full HTML body produces too many false positives
    # (review counts, pixel dimensions, etc).  The proper scrape run uses the
    # product title and will overwrite these values correctly.
    dp = diff_pct(our_price, ex_vat) if our_price else 0
    dp_normalised = dp

    availability = "out_of_stock" if detect_oos(body_text) else "in_stock"

    try:
        sb.table("price_snapshots").insert({
            "sku_id":               sku["sku_id"],
            "competitor_id":        competitor_id,
            "scraped_at":           datetime.now(timezone.utc).isoformat(),
            "run_id":               run_id,
            "competitor_price":     ex_vat,
            "competitor_vat":       vat,
            "competitor_url":       url,
            "availability":         availability,
            "diff_pct":             dp,
            "diff_pct_normalised":  dp_normalised,
            "confidence":           confidence,
            "competitor_unit_qty":  None,  # set by proper scrape run, not discovery
            "pack_qty_flag":        "discovery_provisional",
        }).execute()
        log.debug(f"    Snapshot written: £{ex_vat:.2f} {vat} diff={dp:+.1f}%")
    except Exception as e:
        log.warning(f"    Snapshot write failed for {sku['sku_id']} × {competitor_id}: {e}")


# ── Main ───────────────────────────────────────────────────────────────────────

def run_discovery():
    if not _competitor_ids:
        log.error("COMPETITOR_IDS must be set — run one competitor at a time")
        return

    sb = create_client(SUPABASE_URL, SUPABASE_KEY)

    # ── Load all active SKUs into memory ──────────────────────────────────────
    log.info("Loading SKU catalogue...")
    all_skus = sb.table("skus").select(
        "sku_id,short_title,full_title,price_ex_vat,unit_qty"
    ).eq("active", True).execute().data

    # Build SKU text for keyword scoring: full_title preferred
    for s in all_skus:
        s["_score_text"] = (s.get("full_title") or s.get("short_title") or "").lower()
        try:
            s["_price"] = float(s["price_ex_vat"])
        except Exception:
            s["_price"] = 0.0

    log.info(f"Loaded {len(all_skus)} SKUs")

    # Every active SKU code (before any SKU-list filter) — a Visual Displays
    # variant carrying one of these codes is OUR product, never sent to Claude.
    all_active_codes = {s["sku_id"].upper() for s in all_skus}

    # ── Optional SKU-list mode (DISCOVER_SKUS) ────────────────────────────────
    # Restricts matching to the listed SKUs only (e.g. a slow-sellers price check sent from
    # the app's "SKU list check" screen). Competitor pages are still harvested as normal;
    # they are simply only scored against these SKUs. Matches still land as 'review'.
    if _discover_skus:
        wanted = {s.upper() for s in _discover_skus}
        all_skus = [s for s in all_skus if s["sku_id"].upper() in wanted]
        found = {s["sku_id"].upper() for s in all_skus}
        missing = sorted(wanted - found)
        log.info(f"SKU-list mode: matching against {len(all_skus)} of {len(wanted)} requested SKUs")
        if missing:
            log.warning(f"  {len(missing)} requested SKUs not active in skus table: {', '.join(missing[:50])}")
        if not all_skus:
            log.error("SKU-list mode: none of the requested SKUs are active — nothing to do")
            return

    # ── Load existing confirmed matches to never overwrite ─────────────────────
    # Paged (PostgREST caps a single read). Confirmed and rescrape-pending
    # matches are protected even with DISCOVER_FORCE.
    confirmed, page_from = [], 0
    while True:
        batch = sb.table("competitor_matches").select(
            "sku_id,competitor_id,match_status"
        ).in_("competitor_id", _competitor_ids).order("id") \
         .range(page_from, page_from + 999).execute().data or []
        confirmed.extend(batch)
        if len(batch) < 1000:
            break
        page_from += 1000
    confirmed_pairs = {
        (m["sku_id"], m["competitor_id"])
        for m in confirmed
        if m["match_status"] in ("matched", "amended")
    }
    log.info(f"Confirmed pairs to protect: {len(confirmed_pairs)}"
             + (" (DISCOVER_FORCE on — confirmed matches still protected)" if FORCE else ""))

    # Create a discovery run_id so snapshots are grouped in sync_runs-adjacent queries
    import uuid as _uuid
    discovery_run_id = str(_uuid.uuid4())
    log.info(f"Discovery run ID: {discovery_run_id}")

    # ── Process each competitor ───────────────────────────────────────────────
    comps = sb.table("competitors").select("*").eq("active", True)\
              .in_("id", _competitor_ids).execute().data

    for comp in comps:
        cid   = comp["id"]
        cname = comp["name"]
        cfg   = COMPETITOR_SITEMAPS.get(cid)
        discovery_run_db_id = None  # reset every iteration — never inherit a stale id from the previous competitor

        if not cfg:
            log.warning(f"No sitemap config for {cname} (id={cid}), skipping")
            if discovery_run_db_id:
                try:
                    sb.table("discovery_runs").update({
                        "status": "failed", "completed_at": datetime.now(timezone.utc).isoformat(),
                        "notes": "No sitemap config",
                    }).eq("id", discovery_run_db_id).execute()
                except Exception:
                    pass
            continue

        log.info(f"\n{'='*60}")
        log.info(f"Processing competitor: {cname} (id={cid})")
        log.info(f"{'='*60}")

        stats = {
            "urls_harvested": 0, "pages_fetched": 0, "pages_empty": 0,
            "filtered_no_keywords": 0, "claude_calls": 0,
            "matches_written": 0, "no_match": 0,
            "vd_sku_matches": 0, "vd_no_variant": 0,
        }
        is_vd       = VISUAL_DISPLAYS_DOMAIN in (comp.get("domain") or "")
        sku_by_code = {s["sku_id"].upper(): s for s in all_skus}

        # Insert discovery_runs row — marks that we have attempted this competitor
        try:
            dr = sb.table("discovery_runs").insert({
                "competitor_id": cid,
                "status":        "running",
                "started_at":    datetime.now(timezone.utc).isoformat(),
            }).execute()
            discovery_run_db_id = dr.data[0]["id"]
            log.info(f"  discovery_runs row created: id={discovery_run_db_id}")
        except Exception as e:
            log.warning(f"  Could not create discovery_runs row: {e}")
            discovery_run_db_id = None

        with httpx.Client(follow_redirects=True) as client:

            vd_cat = None
            if is_vd:
                log.info("Phase 1: Reading the Visual Displays catalogue feed (/products.json)")
                vd_cat = fetch_vd_catalogue(client, _ua())
                if vd_cat is None:
                    log.error("  Visual Displays catalogue not available (rate-limited) — skipped this run")
                    if discovery_run_db_id:
                        try:
                            sb.table("discovery_runs").update({
                                "status": "failed", "completed_at": datetime.now(timezone.utc).isoformat(),
                                "notes": "Visual Displays catalogue feed rate-limited (HTTP 429) — skipped",
                            }).eq("id", discovery_run_db_id).execute()
                        except Exception:
                            pass
                    continue
                urls = [vv[0].page_url for vv in vd_cat.by_handle.values() if vv]

            # Phase 1 — Harvest (sitemap, or category-crawl fallback for sites with no working sitemap.xml)
            if is_vd:
                pass
            elif cfg.get("mode") == "category_crawl":
                log.info(f"Phase 1: Category-crawling {len(cfg['category_urls'])} listing pages (no sitemap available)")
                urls = harvest_category_urls(
                    client, cfg["category_urls"], cfg["product_link_pattern"]
                )
            else:
                log.info(f"Phase 1: Harvesting sitemap {cfg['sitemap']}")
                urls = harvest_urls(client, cfg["sitemap"], cfg["filter"], MAX_PAGES)
            stats["urls_harvested"] = len(urls)
            log.info(f"  → {len(urls)} product URLs")

            if not urls:
                log.warning(f"  No URLs harvested for {cname}")
                if discovery_run_db_id:
                    try:
                        sb.table("discovery_runs").update({
                            "status": "failed", "completed_at": datetime.now(timezone.utc).isoformat(),
                            "notes": "No URLs harvested from sitemap",
                        }).eq("id", discovery_run_db_id).execute()
                    except Exception:
                        pass
                continue

            # Phase 2 + 3 + 4 — Fetch, profile, pre-filter, Claude match
            log.info(f"Phase 2-4: Fetching pages and matching...")
            api_fails, aborted = 0, None

            for i, url in enumerate(urls):
                if i > 0 and i % 100 == 0:
                    log.info(
                        f"  Progress: {i}/{len(urls)} — "
                        f"matched={stats['matches_written']} "
                        f"no_match={stats['no_match']} "
                        f"filtered={stats['filtered_no_keywords']}"
                    )

                # Phase 2 — Fetch page (Visual Displays: from the catalogue, no fetch)
                if is_vd:
                    handle  = url.rsplit("/", 1)[-1]
                    vvs     = vd_cat.by_handle.get(handle) or []
                    p_title = vvs[0].product_title if vvs else ""
                    body    = vd_cat.body_text(handle)[:500]
                    html    = ""
                    stats["pages_fetched"] += 1
                    profile = {
                        "title":       p_title,
                        "description": body,
                        "price":       vvs[0].price if len(vvs) == 1 else None,
                        "sku_codes":   [v.sku for v in vvs if v.sku][:5],
                        "profile":     " ".join([p_title, body] + [v.title for v in vvs]),
                        "url":         url,
                    }
                else:
                    html = _fetch_html(client, url)
                    stats["pages_fetched"] += 1
                    if not html:
                        stats["pages_empty"] += 1
                        continue
                    profile = extract_product_profile(html, url)
                if not profile.get("profile"):
                    stats["pages_empty"] += 1
                    continue

                comp_profile_text = profile["profile"].lower()
                comp_price        = profile.get("price")
                comp_title        = profile.get("title", "")
                comp_codes        = set(profile.get("sku_codes", []))

                # ── Visual Displays: variant-level matching ─────────────────────
                vd_variants = None          # variants offered to Claude (multi-variant page)
                if is_vd:
                    vrows = [
                        {"variant_id": v.variant_id, "sku": v.sku, "title": v.title,
                         "price": v.price, "url": v.url}
                        for v in (vd_cat.by_handle.get(url.rsplit("/", 1)[-1]) or [])
                    ]
                    if not vrows:
                        stats["pages_empty"] += 1
                        continue
                    leftover = []
                    for v in vrows:
                        if v["sku"] and v["sku"] in sku_by_code:
                            s = sku_by_code[v["sku"]]
                            if (s["sku_id"], cid) in confirmed_pairs:
                                continue
                            title = f"{comp_title} – {v['title']}" if len(vrows) > 1 else comp_title
                            upsert_match(sb, s["sku_id"], cid, v["url"], title,
                                         100, "vd_variant_sku",
                                         f"Visual Displays variant SKU {v['sku']} = our SKU")
                            clear_vd_flags(sb, s["sku_id"], cid)
                            if v["price"] is not None:
                                write_snapshot(sb, s, cid, v["url"], v["price"],
                                               comp.get("vat_status") or "ex", html,
                                               100, discovery_run_id)
                            confirmed_pairs.add((s["sku_id"], cid))
                            stats["matches_written"] += 1
                            stats["vd_sku_matches"] += 1
                            log.info(f"  ✓ {s['sku_id']} × {cname} variant SKU match "
                                     f"'{v['title']}' £{v['price']}")
                        elif v["sku"] and v["sku"] in all_active_codes:
                            continue   # ours, but outside this SKU-list run — never re-route to Claude
                        else:
                            leftover.append(v)
                    if not leftover:
                        continue       # every variant accounted for — no Claude call
                    if len(vrows) > 1:
                        vd_variants = leftover
                        comp_price  = None   # page price is only the first variant's
                    elif leftover[0]["price"] is not None:
                        comp_price  = leftover[0]["price"]

                # Phase 3 — Keyword pre-filter
                # Score competitor product against every SKU
                # Keep top BATCH_SIZE candidates for Claude
                candidates = []
                for sku in all_skus:
                    # Skip if already confirmed for this competitor
                    if (sku["sku_id"], cid) in confirmed_pairs:
                        continue

                    # SKU code exact match — instant high score
                    if comp_codes and sku["sku_id"].upper() in comp_codes:
                        kw_score = 90
                    else:
                        kw_score = keyword_score(comp_profile_text, sku["_score_text"])
                        # Add price proximity bonus
                        kw_score += price_score(comp_price, sku["_price"], sku.get("unit_qty"))

                    if kw_score >= 25:
                        candidates.append({**sku, "keyword_score": kw_score})

                if not candidates:
                    stats["filtered_no_keywords"] += 1
                    log.debug(f"  ✗ No keyword candidates for {url[:70]}")
                    continue

                # Sort and take top BATCH_SIZE
                candidates.sort(key=lambda x: x["keyword_score"], reverse=True)
                candidates = candidates[:BATCH_SIZE]

                # Phase 4 — Claude matching
                stats["claude_calls"] += 1
                try:
                    matches = claude_match(
                        {**profile, "title": comp_title, "price": comp_price,
                         "variants": vd_variants},
                        candidates,
                    )
                    api_fails = 0
                except ClaudeAPIError as e:
                    api_fails += 1
                    log.warning(f"  Claude API error ({api_fails}/{MAX_API_FAILS}): {e}")
                    if api_fails >= MAX_API_FAILS:
                        aborted = f"Claude API failing ({CLAUDE_MODEL}): {e}"
                        log.error(f"  Aborting {cname}: {aborted}")
                        break
                    continue

                if not matches:
                    stats["no_match"] += 1
                    log.debug(f"  ✗ Claude: no match for {comp_title[:60] or url[:60]}")
                    time.sleep(0.5)
                    continue

                # Write top match, and second if within AMBIGUITY_MARGIN
                written = 0
                for idx, match in enumerate(matches):
                    if match.get("confidence", 0) < MIN_CONF:
                        break
                    if idx > 0:
                        # Only write second match if ambiguous (close to first)
                        if matches[0]["confidence"] - match["confidence"] > AMBIGUITY_MARGIN:
                            break

                    sku_id     = match["sku_id"]
                    confidence = match["confidence"]
                    reasoning  = match.get("reasoning", "")

                    # Verify SKU exists in our catalogue
                    if not any(s["sku_id"] == sku_id for s in all_skus):
                        log.warning(f"  Claude returned unknown SKU {sku_id}, skipping")
                        continue

                    # Never overwrite a confirmed match
                    if (sku_id, cid) in confirmed_pairs:
                        log.debug(f"  Already confirmed: {sku_id} × {cname}")
                        continue

                    # Visual Displays multi-variant page: Claude must name the exact
                    # variant; the match URL and price are that variant's. No variant
                    # → nothing written (a bare URL would price the first variant).
                    write_url, write_title, write_price = url, comp_title, comp_price
                    if vd_variants:
                        vid = str(match.get("variant_id") or "").strip()
                        v = next((x for x in vd_variants if x["variant_id"] == vid), None)
                        if v is None:
                            stats["vd_no_variant"] += 1
                            log.info(f"  ✗ {sku_id} × {cname}: Claude gave no valid variant "
                                     f"(variant_id={vid or 'none'}) — not written")
                            continue
                        write_url   = v["url"]
                        write_title = f"{comp_title} – {v['title']}"
                        write_price = v["price"]

                    upsert_match(sb, sku_id, cid, write_url, write_title,
                                 confidence, "claude_sitemap", reasoning)
                    if is_vd:
                        clear_vd_flags(sb, sku_id, cid)

                    # Write provisional price snapshot using the price already on hand.
                    # Indigo: if a dropdown option changes the price, the page price is only
                    # the base — skip the provisional price until #option: is set on the URL.
                    sku_obj = next((s for s in all_skus if s["sku_id"] == sku_id), None)
                    if is_vd:
                        if sku_obj and write_price:
                            write_snapshot(sb, sku_obj, cid, write_url,
                                           write_price, comp.get("vat_status") or "ex", html,
                                           confidence, discovery_run_id)
                    elif INDIGO_DOMAIN in (comp.get("domain") or "") and not scrape_indigo_page(html, url).success:
                        log.info(f"  Indigo page has priced options — no provisional price for {sku_id}; "
                                 "set #option:<name> on the match URL in Match Manager")
                    elif sku_obj and comp_price:
                        write_snapshot(sb, sku_obj, cid, url,
                                      comp_price, "", html,
                                      confidence, discovery_run_id)

                    confirmed_pairs.add((sku_id, cid))  # prevent duplicate writes
                    stats["matches_written"] += 1
                    written += 1
                    log.info(
                        f"  ✓ {sku_id} × {cname} "
                        f"conf={confidence}% — {reasoning[:80]}"
                    )

                if written == 0:
                    stats["no_match"] += 1

                # Polite rate limiting — avoid hammering competitor servers
                time.sleep(random.uniform(0.5, 1.5))

        log.info(f"\n{cname} complete:")
        log.info(f"  URLs harvested:      {stats['urls_harvested']}")
        log.info(f"  Pages fetched:       {stats['pages_fetched']}")
        log.info(f"  Pages empty/failed:  {stats['pages_empty']}")
        log.info(f"  Filtered (no match): {stats['filtered_no_keywords']}")
        log.info(f"  Claude calls:        {stats['claude_calls']}")
        log.info(f"  Matches written:     {stats['matches_written']}")
        if is_vd:
            log.info(f"    of which VD variant-SKU matches: {stats['vd_sku_matches']}")
            log.info(f"  VD: Claude gave no valid variant: {stats['vd_no_variant']}")
        log.info(f"  No match found:      {stats['no_match']}")

        # Update discovery_runs row with completion stats
        if discovery_run_db_id:
            try:
                sb.table("discovery_runs").update({
                    "status":          "failed" if aborted else "complete",
                    "notes":           aborted,
                    "completed_at":    datetime.now(timezone.utc).isoformat(),
                    "urls_found":      stats["urls_harvested"],
                    "matches_written": stats["matches_written"],
                }).eq("id", discovery_run_db_id).execute()
            except Exception as e:
                log.warning(f"  Could not update discovery_runs row: {e}")


if __name__ == "__main__":
    run_discovery()
