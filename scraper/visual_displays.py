"""
scraper/visual_displays.py
──────────────────────────
Visual Displays (visualdisplays.co.uk) variant matching.

Visual Displays runs on Shopify. A product page with several sizes
(e.g. wooden-card-holder-base: CWB-1 10.5cm / CWB-2 14.8cm / CWB-3 21cm)
serves ONE URL, and the page shows the default (first) variant unless the URL
carries ?variant=ID. Reading the page, or variants[0] of the product feed,
therefore gives the wrong price for every non-default child SKU.

Their variant SKUs equal our child sku_id, so we match on SKU exactly:

  1. Fetch  /products/<handle>.js   (prices are integer pence)
  2. Find the variant whose sku == our sku_id (case-insensitive)
  3. Price comes from that variant; canonical URL is <page>?variant=<id>

Fail-closed rule (silently wrong data is worse than no data):
  - Multi-variant product and no variant carries our SKU → NO match, no price.
  - Single-variant product → that variant is the only possible one, accepted.

Removed products:
  A product Visual Displays have dropped returns HTTP 404 for both the page and
  /products/<handle>.js. Its match is archived (match_status='unavailable') with
  a dated note, and never priced from the 404 page.

Match notes:
  Dated, one-per-marker notes on competitor_matches.notes, e.g.
    [2026-12-07] SKU not on this page: https://visualdisplays.co.uk/products/x
  add_vd_note() replaces any older note with the same marker;
  strip_vd_notes() removes them. Match Manager shows the markers as pills.

Public API
──────────
  VISUAL_DISPLAYS_DOMAIN
  NOTE_ARCHIVED, NOTE_BACK, NOTE_NOT_ON_PAGE
  handle_from_url(url)                      -> str
  js_url(url)                               -> str
  variant_url(url, variant_id)              -> str
  child_code(raw_sku)                       -> str
  match_vd_variant(product, sku_id, url)    -> VDMatch | None
  all_variant_info(product)                 -> list[dict]
  add_vd_note(notes, marker, detail="")     -> str
  strip_vd_notes(notes, *markers)           -> str | None
"""

import logging
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import urlparse

log = logging.getLogger("pricewatch.visual_displays")

VISUAL_DISPLAYS_DOMAIN = "visualdisplays.co.uk"

# Note markers (exact text — Match Manager looks for these)
NOTE_ARCHIVED    = "Archived: removed from Visual Displays catalogue"
NOTE_BACK        = "Back in Visual Displays catalogue"
NOTE_NOT_ON_PAGE = "SKU not on this page"
VD_NOTE_MARKERS  = (NOTE_ARCHIVED, NOTE_BACK, NOTE_NOT_ON_PAGE)

_DATE_TAG = r"\[\d{4}-\d{2}-\d{2}\]"


# Visual Displays rate-limits /products/<handle>.js hard (HTTP 429 after a few
# quick requests). Every direct fetch goes through these: one at a time, paced,
# and a 429 is retried after Retry-After (or a growing wait), never treated as
# "product removed".
VD_MIN_GAP_S      = 2.5
VD_429_RETRIES    = 4
VD_429_BACKOFF_S  = (15, 30, 60, 120)


def _retry_after(resp, attempt: int) -> float:
    try:
        ra = float(resp.headers.get("retry-after") or 0)
    except (TypeError, ValueError):
        ra = 0
    return max(ra, VD_429_BACKOFF_S[min(attempt, len(VD_429_BACKOFF_S) - 1)])


def vd_get(client, url: str, **kw):
    """Sync httpx GET with VD pacing + 429 retry. Returns the final response."""
    import time
    for attempt in range(VD_429_RETRIES + 1):
        time.sleep(VD_MIN_GAP_S)
        r = client.get(url, **kw)
        if r.status_code != 429 or attempt == VD_429_RETRIES:
            return r
        wait = _retry_after(r, attempt)
        log.info(f"  VD 429 — waiting {wait:.0f}s before retry {attempt + 1} ({url})")
        time.sleep(wait)
    return r


async def vd_get_async(client, url: str, **kw):
    """Async httpx GET with VD pacing + 429 retry. Callers must run one at a time."""
    import asyncio
    for attempt in range(VD_429_RETRIES + 1):
        await asyncio.sleep(VD_MIN_GAP_S)
        r = await client.get(url, **kw)
        if r.status_code != 429 or attempt == VD_429_RETRIES:
            return r
        wait = _retry_after(r, attempt)
        log.info(f"  VD 429 — waiting {wait:.0f}s before retry {attempt + 1} ({url})")
        await asyncio.sleep(wait)
    return r


def strip_vd_notes(notes: Optional[str], *markers: str) -> Optional[str]:
    """Remove dated notes carrying any of these markers (all VD markers if none given).
    Each note runs from its [YYYY-MM-DD] tag to the next tag or end of text."""
    if not notes:
        return notes
    markers = markers or VD_NOTE_MARKERS
    alt = "|".join(re.escape(m) for m in markers)
    cleaned = re.sub(rf"\s*{_DATE_TAG}\s*(?:{alt}).*?(?=\s*{_DATE_TAG}|\Z)", "", notes, flags=re.S)
    cleaned = cleaned.strip()
    return cleaned or None


def add_vd_note(notes: Optional[str], marker: str, detail: str = "") -> str:
    """Append '[today] marker: detail', replacing any older note with the same marker."""
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    line = f"[{today}] {marker}" + (f": {detail}" if detail else "")
    kept = strip_vd_notes(notes, marker)
    return f"{kept}\n{line}" if kept else line


@dataclass
class VDMatch:
    variant_id: str
    sku: str
    title: str
    price: float          # as shown on their site (ex-VAT), pounds
    available: bool
    url: str              # canonical <page>?variant=<id>
    reason: str           # 'sku' | 'single_variant'


def handle_from_url(url: str) -> str:
    path = urlparse(url or "").path.rstrip("/")
    return path.split("/")[-1] if "/products/" in path else ""


def _base(url: str) -> str:
    return (url or "").split("?")[0].split("#")[0].rstrip("/")


def js_url(url: str) -> str:
    return _base(url) + ".js"


def variant_url(url: str, variant_id) -> str:
    return f"{_base(url)}?variant={variant_id}"


def child_code(raw) -> str:
    """Their variant SKUs are sometimes 'PARENT / CHILD' (e.g. 'MAC2 / MAC2A1K');
    our sku_id is the child code, so compare on the part after the last '/'."""
    return str(raw or "").split("/")[-1].strip().upper()


_child_code = child_code  # backwards-compatible name


def _price_gbp(v: dict) -> Optional[float]:
    p = v.get("price")
    if p is None:
        return None
    try:
        # Shopify .js returns integer pence (e.g. 458 → £4.58)
        return round(float(p) / 100, 2)
    except (TypeError, ValueError):
        return None


price_gbp = _price_gbp  # public name


def match_vd_variant(product: dict, sku_id: str, url: str) -> Optional[VDMatch]:
    """Pick the variant of a Shopify /products/<handle>.js payload for sku_id."""
    variants = (product or {}).get("variants") or []
    if not variants or not sku_id:
        return None

    want = sku_id.strip().upper()
    hit = next((v for v in variants if _child_code(v.get("sku")) == want), None)
    reason = "sku"

    if hit is None and len(variants) == 1:
        hit, reason = variants[0], "single_variant"

    if hit is None:
        log.info(
            f"  VD: no variant with sku={sku_id} at {_base(url)} "
            f"(variants: {[v.get('sku') for v in variants]}) — refusing to guess"
        )
        return None

    price = _price_gbp(hit)
    if price is None:
        return None

    return VDMatch(
        variant_id=str(hit["id"]),
        sku=str(hit.get("sku") or ""),
        title=str(hit.get("title") or hit.get("public_title") or ""),
        price=price,
        available=bool(hit.get("available", True)),
        url=variant_url(url, hit["id"]),
        reason=reason,
    )


def all_variant_info(product: dict, page_url: str = "") -> list:
    rows = []
    for v in (product or {}).get("variants") or []:
        rows.append({
            "variant_id": str(v.get("id")),
            "sku":        v.get("sku") or "",
            "title":      v.get("title") or "",
            "price":      _price_gbp(v),
            "available":  bool(v.get("available", True)),
            "url":        variant_url(page_url, v.get("id")) if page_url else "",
        })
    return rows
