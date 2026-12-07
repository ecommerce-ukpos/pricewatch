"""
scripts/discover_vd_variants.py
───────────────────────────────
One-off repair of Visual Displays matches saved against a bare product URL.

Problem: a multi-variant Visual Displays product has ONE page URL that shows
the default (first) variant. Matches stored against the bare URL get the
default variant's price, not the price of OUR SKU's variant.

For every Visual Displays competitor_matches row (matched / amended / review)
whose URL has no ?variant= (all rows with --force):

  1. Fetch <product-url>.js  (all variants, with their SKUs, prices in pence)
  2. Our SKU found among the variants:
       - competitor_url  → <product-url>?variant=<id>
       - indicative_price → that variant's price
       - 'matched'/'amended' → 'amended' + awaiting_scrape (scrape re-prices it)
       - 'review' stays 'review' (human confirmation is never bypassed)
       - any "SKU not on this page" note is cleared
       - the wrong provisional discovery price (pack_qty_flag
         'discovery_provisional') for that pair is deleted
  3. Our SKU NOT among the page's variants (multi-variant page):
       - status is left alone; note "SKU not on this page: <url>" is added
         (shown as a red pill in Match Manager)
       - the wrong provisional discovery price for that pair is deleted
  4. Product removed (HTTP 404) → archived: match_status 'unavailable' with the
     note "Archived: removed from Visual Displays catalogue"
  5. Any other fetch failure → left untouched and listed in the log

Run from GitHub → Actions → Price Scraper → Run workflow:
    job = vd_variant_repair_dry_run   (report only, writes nothing)
    job = vd_variant_repair           (writes the changes)
The variant audit CSV is attached to the run as an artifact.

Flags (for the workflow step):
    --dry-run        Report only, no DB writes
    --force          Also re-check rows that already have ?variant=
    --sku SKU_ID     Only this SKU (repeatable)
    --csv PATH       Variant audit CSV (default: vd_variants.csv)
    --concurrency N  Parallel fetches (default 1 — Visual Displays rate-limits; keep at 1)
"""

import argparse
import asyncio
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
    add_vd_note,
    all_variant_info,
    js_url,
    match_vd_variant,
    strip_vd_notes,
    vd_get_async,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s — %(message)s")
log = logging.getLogger("vd_repair")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json,text/javascript,*/*;q=0.8",
    "Accept-Language": "en-GB,en;q=0.9",
}


def base_url(url: str) -> str:
    return (url or "").split("?")[0].split("#")[0].rstrip("/")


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
    log.info(f"Visual Displays competitor ids: {ids}")

    rows, page_from = [], 0
    while True:
        q = (
            sb.table("competitor_matches")
            .select("id,sku_id,competitor_id,competitor_url,match_status,notes")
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


async def fetch_product_js(client, url, sem):
    """→ (payload or None, HTTP status or None)"""
    async with sem:
        try:
            r = await vd_get_async(client, js_url(url), headers=HEADERS, timeout=20,
                                   follow_redirects=True)
            if r.status_code == 200:
                return r.json(), 200
            log.warning(f"  HTTP {r.status_code} for {js_url(url)}")
            return None, r.status_code
        except Exception as e:
            log.warning(f"  Fetch error for {js_url(url)}: {e}")
            return None, None


def delete_provisional(sb, row, dry_run, stats):
    if dry_run:
        return
    try:
        res = (
            sb.table("price_snapshots").delete()
            .eq("sku_id", row["sku_id"]).eq("competitor_id", row["competitor_id"])
            .eq("pack_qty_flag", "discovery_provisional")
            .execute()
        )
        stats["provisional_deleted"] += len(res.data or [])
    except Exception as e:
        log.error(f"    Could not delete provisional prices for {row['sku_id']}: {e}")
        stats["errors"] += 1


def update_row(sb, row, payload, dry_run, stats, label):
    if dry_run:
        log.info(f"    [DRY RUN] id={row['id']} {label}")
        return True
    try:
        sb.table("competitor_matches").update(payload).eq("id", row["id"]).execute()
        return True
    except Exception as e:
        log.error(f"    DB update failed for {row['sku_id']}: {e}")
        stats["errors"] += 1
        return False


async def run(rows, dry_run, force, csv_path, concurrency, sb):
    stats = dict.fromkeys(
        ["rows", "products", "fetch_failed", "archived_404", "fixed", "already_correct",
         "not_on_page", "skipped_has_variant", "provisional_deleted", "errors"], 0)
    stats["rows"] = len(rows)

    by_page = {}
    for r in rows:
        if "/products/" not in (r["competitor_url"] or ""):
            continue
        if not force and "variant=" in r["competitor_url"]:
            stats["skipped_has_variant"] += 1
            continue
        by_page.setdefault(base_url(r["competitor_url"]), []).append(r)
    stats["products"] = len(by_page)
    log.info(f"{len(by_page)} unique product pages to inspect")

    sem = asyncio.Semaphore(concurrency)
    csv_rows, not_on_page, failed = [], [], []

    async with httpx.AsyncClient() as client:
        pages   = list(by_page.items())
        results = await asyncio.gather(*[fetch_product_js(client, p, sem) for p, _ in pages])

        for (page_url, page_rows), (product, status) in zip(pages, results):

            # ── Removed product → archive ─────────────────────────────────────
            if status == 404:
                for row in page_rows:
                    stats["archived_404"] += 1
                    log.info(f"  ⊘ {row['sku_id']:18s} product removed (404) → unavailable")
                    update_row(sb, row, {
                        "match_status":    "unavailable",
                        "awaiting_scrape": False,
                        "updated_at":      now_iso(),
                        "notes":           add_vd_note(row.get("notes"), NOTE_ARCHIVED,
                                                       "product page returns 404"),
                    }, dry_run, stats, "→ unavailable")
                    delete_provisional(sb, row, dry_run, stats)
                continue

            if not product:
                stats["fetch_failed"] += len(page_rows)
                failed.extend((r["sku_id"], page_url, status) for r in page_rows)
                continue

            for v in all_variant_info(product, page_url):
                csv_rows.append({"page_url": page_url, **v})

            for row in page_rows:
                vm = match_vd_variant(product, row["sku_id"], page_url)

                # ── Our SKU is not on this page → note only (status unchanged) ─
                if vm is None:
                    stats["not_on_page"] += 1
                    not_on_page.append((row["sku_id"], row["match_status"], page_url))
                    update_row(sb, row, {
                        "notes": add_vd_note(row.get("notes"), NOTE_NOT_ON_PAGE, page_url),
                    }, dry_run, stats, f"note '{NOTE_NOT_ON_PAGE}'")
                    delete_provisional(sb, row, dry_run, stats)
                    continue

                log.info(
                    f"  ✓ {row['sku_id']:18s} variant={vm.variant_id} "
                    f"'{vm.title}' £{vm.price:.2f} ({vm.reason})"
                )
                cleared = strip_vd_notes(row.get("notes"), NOTE_NOT_ON_PAGE)

                if vm.url == row["competitor_url"]:
                    stats["already_correct"] += 1
                    payload = {"indicative_price": vm.price, "indicative_price_at": now_iso()}
                    if cleared != row.get("notes"):
                        payload["notes"] = cleared
                    update_row(sb, row, payload, dry_run, stats, "indicative price refreshed")
                    continue

                payload = {
                    "competitor_url":      vm.url,
                    "indicative_price":    vm.price,
                    "indicative_price_at": now_iso(),
                    "updated_at":          now_iso(),
                    "notes":               cleared,
                }
                if row["match_status"] in ("matched", "amended"):
                    payload["match_status"]    = "amended"
                    payload["awaiting_scrape"] = True
                if update_row(sb, row, payload, dry_run, stats, f"→ {vm.url}"):
                    stats["fixed"] += 1
                    delete_provisional(sb, row, dry_run, stats)

    if csv_rows:
        with open(csv_path, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=list(csv_rows[0].keys()))
            w.writeheader()
            w.writerows(csv_rows)
        log.info(f"Variant audit written to {csv_path} ({len(csv_rows)} rows)")

    if not_on_page:
        log.warning(f"Our SKU NOT on the matched page ({len(not_on_page)}) — noted, status unchanged:")
        for sku_id, st, page in not_on_page:
            log.warning(f"    {sku_id:18s} [{st}]  {page}")
    if failed:
        log.warning(f"Could not read variant data ({len(failed)}) — left untouched:")
        for sku_id, page, st in failed:
            log.warning(f"    {sku_id:18s} HTTP {st}  {page}")

    return stats


def main():
    ap = argparse.ArgumentParser(description="Visual Displays variant repair")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--sku", action="append", default=[], metavar="SKU_ID")
    ap.add_argument("--csv", default="vd_variants.csv")
    ap.add_argument("--concurrency", type=int, default=1)
    args = ap.parse_args()

    from supabase import create_client
    sb = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"])

    only = [s.strip() for raw in args.sku for s in raw.split(",") if s.strip()]
    rows = load_matches(sb, only)
    if not rows:
        return
    if args.dry_run:
        log.info("DRY RUN — nothing will be written")

    stats = asyncio.run(run(rows, args.dry_run, args.force, args.csv, args.concurrency, sb))

    print("\n" + "=" * 52)
    print("Visual Displays variant repair " + ("(DRY RUN)" if args.dry_run else "complete"))
    print("=" * 52)
    for k, v in stats.items():
        print(f"  {k:24s} {v}")
    if not args.dry_run and stats["fixed"]:
        print("\n  Confirmed rows that were fixed are now 'Needs rescrape' — "
              "use 'Send all for rescrape' or wait for the next scheduled scrape.")


if __name__ == "__main__":
    main()
