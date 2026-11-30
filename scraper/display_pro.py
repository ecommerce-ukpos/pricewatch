"""
scraper/display_pro.py
──────────────────────
Display Pro (displaypro.co.uk) price reader.

Display Pro runs on Shopify. One product URL serves many sizes/orientations
(e.g. borderless-wall-poster-holders has 18 variants, A8 £3.45 → A1 £79.83),
so reading the rendered page — or taking the median £ amount on it — gives
the wrong price. That median fallback also crashed on amounts like
'30,000.00' ("could not convert string to float").

Their variant SKUs (DP414 etc.) are their own codes, not ours, so we can't
match on SKU like Visual Displays. Instead we use the variant ID that is
already in our confirmed match URL (?variant=ID):

  1. Fetch /products/<handle>.js via the CF Worker (prices are integer pence)
  2. Pick the variant whose id == ?variant= in the match URL
  3. Price + availability come from that variant only

Fail-closed rule (silently wrong data is worse than no data):
  - URL has ?variant=ID but no such variant exists → no price, clear error.
  - URL has no ?variant= and product has several variants → no price,
    error asks for the variant to be added to the match URL.
  - Single-variant product → that variant is the only possible one, accepted.

Public API
──────────
  DISPLAY_PRO_DOMAIN
  js_url(url)                         -> str
  variant_id_from_url(url)            -> str | None
  pick_dp_variant(product, url)       -> (DPMatch | None, error | None)
"""

import logging
from dataclasses import dataclass
from typing import Optional, Tuple
from urllib.parse import urlparse, parse_qs

log = logging.getLogger("pricewatch.display_pro")

DISPLAY_PRO_DOMAIN = "displaypro.co.uk"


@dataclass
class DPMatch:
    variant_id: str
    sku: str
    title: str
    price: float          # pounds, as shown on their site
    available: bool
    url: str              # canonical <page>?variant=<id>
    reason: str           # 'variant_id' | 'single_variant'


def _base(url: str) -> str:
    return (url or "").split("?")[0].split("#")[0].rstrip("/")


def js_url(url: str) -> str:
    return _base(url) + ".js"


def variant_url(url: str, variant_id) -> str:
    return f"{_base(url)}?variant={variant_id}"


def variant_id_from_url(url: str) -> Optional[str]:
    qs = parse_qs(urlparse(url or "").query)
    vals = qs.get("variant") or []
    v = (vals[0] if vals else "").strip()
    return v if v.isdigit() else None


def _price_gbp(v: dict) -> Optional[float]:
    p = v.get("price")
    if p is None:
        return None
    try:
        # Shopify .js returns integer pence (e.g. 345 → £3.45)
        return round(float(str(p).replace(",", "")) / 100, 2)
    except (TypeError, ValueError):
        return None


def pick_dp_variant(product: dict, url: str) -> Tuple[Optional[DPMatch], Optional[str]]:
    variants = (product or {}).get("variants") or []
    if not variants:
        return None, "Display Pro: product JSON has no variants"

    want = variant_id_from_url(url)
    hit, reason = None, "variant_id"

    if want:
        hit = next((v for v in variants if str(v.get("id")) == want), None)
        if hit is None:
            return None, (
                f"Display Pro: variant {want} no longer exists on this product "
                f"({len(variants)} variants) — re-match needed"
            )
    elif len(variants) == 1:
        hit, reason = variants[0], "single_variant"
    else:
        opts = ", ".join(
            f"{v.get('title')}={v.get('id')}" for v in variants[:8]
        ) + (" …" if len(variants) > 8 else "")
        return None, (
            f"Display Pro: price depends on variant ({len(variants)} options) — "
            f"add ?variant=<id> to the match URL. Options: {opts}"
        )[:200]

    price = _price_gbp(hit)
    if price is None:
        return None, "Display Pro: variant has no price"

    return DPMatch(
        variant_id=str(hit["id"]),
        sku=str(hit.get("sku") or ""),
        title=str(hit.get("title") or hit.get("public_title") or ""),
        price=price,
        available=bool(hit.get("available", True)),
        url=variant_url(url, hit["id"]),
        reason=reason,
    ), None
