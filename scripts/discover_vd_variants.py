"""
scripts/discover_vd_variants.py
───────────────────────────────
Visual Displays match repair — checks EVERY Visual Displays match
(matched / amended / review) against their whole-catalogue feed
(/products.json, read once: ~10 paced requests, no per-page fetches).

For each match, our SKU's variant is found by SKU code in the catalogue:

  Our SKU's variant found
    - stored URL already that variant           → nothing to do
    - stored URL is the bare page of that product → set ?variant= URL
    - stored URL points at a DIFFERENT variant or page:
        auto-matched → URL corrected to our SKU's variant
                       (confirmed rows → 'amended' so the next scrape re-prices)
        user-matched → URL kept; note "Query this" (SKU page shows the correct
                       variant with "Use this variant" / "Edit URL")
    - indicative price set to our variant's price; wrong provisional discovery
      prices for corrected rows are deleted

  Our SKU not in the catalogue
    - product page no longer in the catalogue → archived ('unavailable')
    - single-variant page → that variant is the product (as above)
    - otherwise → note "SKU not on this page" (status unchanged)

If the catalogue can't be read (Visual Displays rate-limiting, HTTP 429), the
job stops without changing anything.

Run from GitHub → Actions → Price Scraper → Run workflow:
    job = vd_variant_repair_dry_run   (report only, writes nothing)
    job = vd_variant_repair           (writes the changes)
The audit CSV (every row and the action taken) is attached to the run.

Flags:
    --dry-run        Report only, no DB writes
    --sku SKU_ID     Only these SKUs (repeatable, or comma-separated)
    --csv PATH       Audit CSV (default: vd_variants.csv)
"""

import argparse
import csv
import logging
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).parent.parent / "scraper"))

from visual_displays import (  # noqa: E402
    VISUAL_DISPLAYS_DOMAIN,
    NOTE_ARCHIVED,
    NOTE_NOT_ON_PAGE,
    NOTE_QUERY,
    add_vd_note,
    fetch_vd_catalogue,
    handle_from_url,
    strip_vd_notes,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s — %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("vd_repair")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_matches(sb, only_skus):
    comps = (
        sb.table("competitors").select("id,domain")
        .ilike("domain", f"%{VISUAL_DISPLAYS_DOMAIN}%").execute().data
    )
    if not comps:
        log.error(f"No competitor with domain like '{VISUAL_DISPLAYS_DOMAIN}'")
        return []
    ids = [c["id"] for c in comps]

    rows, page_from = [], 0
    while True:
        q = (
            sb.table("competitor_matches")
            .select("id,sku_id,competitor_id,competitor_url,match_status,match_source,"
                    "human_reviewed,notes")
            .in_("competitor_id", ids)
            .in_("match_status", ["matched", "amended", "review"])
            .not_.is_("competitor_url", "null")
            .order("id")
            .range(page_from, page_from + 999)
        )
        if only_skus:
            q = q.in_("sku_id", only_skus)
        batch = q.execute().data or []
        rows.extend(batch)
        if len(batch) < 1000:
            break
        page_from += 1000
    log.info(f"Loaded {len(rows)} Visual Displays matches")
    return rows


def plan(row, cat):
    """→ (action, payload, detail)"""
    url, sku_id = row["competitor_url"], row["sku_id"]
    by_user = row.get("match_source") in ("human", "manual_correction") or bool(row.get("human_reviewed"))
    notes = row.get("notes")

    v = cat.variant_for_sku(sku_id, url)
    if v is None:
        if cat.complete and "/products/" in url and not cat.has_handle(url):
            return ("archive", {
                "match_status": "unavailable", "awaiting_scrape": False, "updated_at": now_iso(),
                "notes": add_vd_note(notes, NOTE_ARCHIVED, "not in Visual Displays catalogue"),
            }, "product no longer in their catalogue")
        only = cat.variant_in_url(url)
        if only is not None and not only.multi:
            v = only
        else:
            if NOTE_NOT_ON_PAGE in (notes or ""):
                return ("none", None, "SKU not on page (already noted)")
            return ("not_on_page", {
                "notes": add_vd_note(notes, NOTE_NOT_ON_PAGE, url.split("?")[0]),
            }, "our SKU is not a variant on this page")

    stored = cat.variant_in_url(url)
    payload = {"indicative_price": v.price, "indicative_price_at": now_iso()}

    if stored is not None and stored.variant_id == v.variant_id:
        cleared = strip_vd_notes(notes, NOTE_NOT_ON_PAGE, NOTE_QUERY)
        if cleared != notes:
            payload["notes"] = cleared
        return ("correct", payload, f"'{v.label}' £{v.price}")

    same_page_bare = stored is None and handle_from_url(url) == v.handle
    if not same_page_bare and by_user:
        was = (f"'{stored.label}'" + (f" (their SKU {stored.sku})" if stored.sku else "")
               if stored else f"page /products/{handle_from_url(url)}")
        payload["notes"] = add_vd_note(
            notes, NOTE_QUERY,
            f"matched URL is {was}; our SKU {sku_id} is '{v.label}' £{v.price:.2f} {v.url}")
        return ("query", payload, f"user match differs — suggest '{v.label}' £{v.price}")

    payload.update({
        "competitor_url": v.url,
        "updated_at":     now_iso(),
        "notes":          strip_vd_notes(notes, NOTE_NOT_ON_PAGE, NOTE_QUERY),
    })
    if row["match_status"] in ("matched", "amended"):
        payload["match_status"]    = "amended"
        payload["awaiting_scrape"] = True
    return ("fixed", payload, f"→ '{v.label}' £{v.price} {v.url}")


def main():
    ap = argparse.ArgumentParser(description="Visual Displays match repair (catalogue-based)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--sku", action="append", default=[], metavar="SKU_ID")
    ap.add_argument("--csv", default="vd_variants.csv")
    ap.add_argument("--force", action="store_true", help="(kept for compatibility; all rows are checked)")
    ap.add_argument("--concurrency", type=int, default=1, help="(unused; catalogue read is sequential)")
    args = ap.parse_args()

    from supabase import create_client
    sb = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"])

    only = [s.strip() for raw in args.sku for s in raw.split(",") if s.strip()]
    rows = load_matches(sb, only)
    if not rows:
        return

    with httpx.Client(follow_redirects=True) as client:
        cat = fetch_vd_catalogue(client)
    if cat is None:
        log.error("Visual Displays catalogue could not be read (rate-limited) — nothing changed. "
                  "Run again later.")
        sys.exit(1)
    if args.dry_run:
        log.info("DRY RUN — nothing will be written")

    counts, audit = {}, []
    for row in rows:
        action, payload, detail = plan(row, cat)
        counts[action] = counts.get(action, 0) + 1
        audit.append({"sku_id": row["sku_id"], "status": row["match_status"],
                      "source": row.get("match_source"), "stored_url": row["competitor_url"],
                      "action": action, "detail": detail})
        if action != "correct":
            log.info(f"  {action:12s} {row['sku_id']:18s} [{row['match_status']}] {detail}")
        if args.dry_run or not payload:
            continue
        try:
            sb.table("competitor_matches").update(payload).eq("id", row["id"]).execute()
            if action in ("fixed", "archive", "not_on_page"):
                sb.table("price_snapshots").delete() \
                  .eq("sku_id", row["sku_id"]).eq("competitor_id", row["competitor_id"]) \
                  .eq("pack_qty_flag", "discovery_provisional").execute()
        except Exception as e:
            counts["errors"] = counts.get("errors", 0) + 1
            log.error(f"    DB update failed for {row['sku_id']}: {e}")

    with open(args.csv, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(audit[0].keys()))
        w.writeheader()
        w.writerows(audit)

    print("\n" + "=" * 52)
    print("Visual Displays match repair " + ("(DRY RUN)" if args.dry_run else "complete"))
    print("=" * 52)
    print(f"  catalogue products      {len(cat)}")
    print(f"  matches checked         {len(rows)}")
    for k in ("correct", "fixed", "query", "not_on_page", "archive", "none", "errors"):
        if k in counts:
            print(f"  {k:22s}  {counts[k]}")
    if not args.dry_run and counts.get("fixed"):
        print("\n  Corrected confirmed rows are 'Needs rescrape' — the next scrape re-prices them.")


if __name__ == "__main__":
    main()
