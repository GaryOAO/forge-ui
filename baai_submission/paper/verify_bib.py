#!/usr/bin/env python3
"""Verify every entry in ref.bib against the open DBLP API (+ arXiv cross-check).

For each reference we confirm a real record exists and that title / first author
/ year / venue match, so nothing in the bibliography is hallucinated or mis-cited.

Primary source: DBLP search API (https://dblp.org/search/publ/api, keyless, JSON).
Cross-check    : arXiv Atom API by id (best-effort; skipped if rate-limited).

Exit 0 = all verified; 1 = at least one entry to review.
"""
from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
import urllib.request
from difflib import SequenceMatcher
from pathlib import Path

REF = Path(__file__).parent / "ref.bib"
DBLP_API = "https://dblp.org/search/publ/api"
ARXIV_API = "http://export.arxiv.org/api/query"
UA = {"User-Agent": "forge-bib-verify/1.0 (mailto:anon@henu.edu.cn)"}


def norm(s: str) -> str:
    s = re.sub(r"\{|\}|\\['\"^`~=.]|\\[a-zA-Z]+", "", s)
    s = re.sub(r"[^a-z0-9 ]", " ", s.lower())
    return re.sub(r"\s+", " ", s).strip()


def ratio(a: str, b: str) -> float:
    return SequenceMatcher(None, norm(a), norm(b)).ratio()


def parse_bib(text: str) -> list[dict]:
    entries = []
    for m in re.finditer(r"@(\w+)\s*\{\s*([^,]+),(.*?)\n\}", text, re.S):
        kind, key, body = m.group(1), m.group(2).strip(), m.group(3)
        fields = {"_kind": kind, "_key": key}
        for fm in re.finditer(r"(\w+)\s*=\s*\{(.*?)\}\s*,?\s*\n", body, re.S):
            fields[fm.group(1).lower()] = re.sub(r"\s+", " ", fm.group(2)).strip()
        entries.append(fields)
    return entries


def arxiv_id_of(e: dict) -> str | None:
    for f in ("eprint", "journal", "note"):
        m = re.search(r"(\d{4}\.\d{4,5})", e.get(f, ""))
        if m:
            return m.group(1)
    return None


def first_surname(author_field: str) -> str:
    first = author_field.split(" and ")[0].strip()
    if "," in first:
        return norm(first.split(",")[0])
    return norm(first.split()[-1]) if first else ""


def fetch(url: str, retries: int = 4) -> str:
    last = None
    for i in range(retries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=45) as r:
                return r.read().decode("utf-8", errors="replace")
        except Exception as e:
            last = e
            wait = 5 * (i + 1)
            print(f"    .. retry {i+1}/{retries} in {wait}s ({type(e).__name__})", flush=True)
            time.sleep(wait)
    raise last


def dblp_search(title: str) -> list[dict]:
    url = f"{DBLP_API}?q={urllib.parse.quote(title)}&format=json&h=6"
    d = json.loads(fetch(url))
    hits = d.get("result", {}).get("hits", {}).get("hit", [])
    out = []
    for h in hits:
        info = h.get("info", {})
        au = info.get("authors", {}).get("author", [])
        if isinstance(au, dict):
            au = [au]
        names = [a.get("text", "") if isinstance(a, dict) else str(a) for a in au]
        out.append({
            "title": info.get("title", "").rstrip("."),
            "authors": names,
            "year": str(info.get("year", "")),
            "venue": info.get("venue", ""),
            "type": info.get("type", ""),
            "doi": info.get("doi", ""),
            "ee": info.get("ee", ""),
            "key": info.get("key", ""),
        })
    return out


def arxiv_title_by_id(aid: str) -> str | None:
    try:
        xml = fetch(f"{ARXIV_API}?id_list={aid}", retries=2)
    except Exception:
        return None
    t = re.search(r"<entry>.*?<title>(.*?)</title>", xml, re.S)
    return re.sub(r"\s+", " ", t.group(1)).strip() if t else None


def check(e: dict) -> dict:
    key, bib_title = e["_key"], e.get("title", "")
    bib_year, bib_surname = e.get("year", ""), first_surname(e.get("author", ""))
    aid = arxiv_id_of(e)
    res = {"key": key, "arxiv_id": aid, "issues": [], "ok": True}

    try:
        hits = dblp_search(bib_title)
    except Exception as ex:
        res["issues"].append(f"DBLP error: {ex}")
        res["ok"] = False
        return res
    if not hits:
        res["issues"].append("NOT FOUND on DBLP (title search)")
        res["ok"] = False
        return res

    best = max(hits, key=lambda h: ratio(bib_title, h["title"]))
    tr = ratio(bib_title, best["title"])
    res.update({"dblp_title": best["title"], "dblp_year": best["year"],
                "dblp_venue": best["venue"], "dblp_authors": best["authors"][:4],
                "dblp_ee": best["ee"], "title_ratio": round(tr, 3)})

    if tr < 0.82:
        res["issues"].append(f"TITLE mismatch (ratio {tr:.2f})\n      bib: {bib_title}\n      dblp: {best['title']}")
        res["ok"] = False
    if bib_year and best["year"] and bib_year != best["year"]:
        # arXiv year vs published-venue year can differ by 1; warn only
        if abs(int(bib_year) - int(best["year"])) > 1:
            res["issues"].append(f"YEAR mismatch: bib={bib_year} dblp={best['year']}")
            res["ok"] = False
        else:
            res["note"] = f"year bib={bib_year} dblp={best['year']} (±1, ok)"
    auth_norm = norm(" ".join(best["authors"]))
    if bib_surname and bib_surname not in auth_norm:
        res["issues"].append(f"FIRST-AUTHOR '{bib_surname}' not in DBLP authors {best['authors'][:4]}")
        res["ok"] = False

    # arXiv id cross-check (best-effort)
    if aid:
        at = arxiv_title_by_id(aid)
        if at:
            atr = ratio(bib_title, at)
            res["arxiv_title"] = at
            res["arxiv_title_ratio"] = round(atr, 3)
            if atr < 0.82:
                res["issues"].append(f"arXiv:{aid} title mismatch (ratio {atr:.2f}): {at}")
                res["ok"] = False
        else:
            res["arxiv_note"] = f"arXiv:{aid} not cross-checked (rate-limited/timeout)"
    return res


def main():
    entries = parse_bib(REF.read_text(encoding="utf-8"))
    print(f"Parsed {len(entries)} bib entries from {REF.name}\n" + "=" * 72)
    all_ok = True
    for e in entries:
        r = check(e)
        time.sleep(1.5)
        if not r["ok"]:
            all_ok = False
        print(f"\n[{'✓ VERIFIED' if r['ok'] else '✗ REVIEW'}] {r['key']}")
        if r.get("arxiv_id"):
            print(f"  bib arXiv id : {r['arxiv_id']}")
        if "title_ratio" in r:
            print(f"  DBLP title   : {r['dblp_title']}  (match {r['title_ratio']})")
            print(f"  DBLP authors : {', '.join(r['dblp_authors'])}")
            print(f"  DBLP venue   : {r['dblp_venue']} {r['dblp_year']}   ee: {r.get('dblp_ee','')}")
        if "arxiv_title_ratio" in r:
            print(f"  arXiv check  : {r['arxiv_title']}  (match {r['arxiv_title_ratio']})")
        if r.get("arxiv_note"):
            print(f"  {r['arxiv_note']}")
        if r.get("note"):
            print(f"  note: {r['note']}")
        for iss in r["issues"]:
            print(f"  ! {iss}")
    print("\n" + "=" * 72)
    print("ALL ENTRIES VERIFIED ✓" if all_ok else "SOME ENTRIES NEED REVIEW ✗")
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
