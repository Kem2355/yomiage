"""Firecrawl導入の検証スクリプト。lunchmat-bot のルートに置いて実行する。

使い方:
  ./.venv/bin/python test_firecrawl.py                          # 疎通確認のみ
  ./.venv/bin/python test_firecrawl.py <HPのURL> <食べログURL>   # collect_categorized まで確認
"""
import os
import sys

from dotenv import load_dotenv

load_dotenv()


def check_firecrawl():
    api_key = os.environ.get("FIRECRAWL_API_KEY", "").strip()
    if not api_key:
        print("NG: .env に FIRECRAWL_API_KEY がありません(firecrawl.dev で取得して追記)")
        return False
    from firecrawl import Firecrawl

    fc = Firecrawl(api_key=api_key)
    doc = fc.scrape(
        "https://tabelog.com/",
        formats=["html"],
        wait_for=3000,
        only_main_content=False,
        timeout=60000,
    )
    print(f"OK: Firecrawl疎通成功 (html length: {len(doc.html)})")
    return True


def check_collect(hp_url: str, tabelog_url: str):
    import photos

    res = photos.collect_categorized(hp_url, tabelog_url)
    food, store = len(res["food"]), len(res["store"])
    print(f"food: {food} / store: {store}")
    if store >= 1:
        print("OK: store(外観/内装)が収集できました。Firecrawl導入成功")
    else:
        print("NG: store が0枚。firecrawl_fetch.py の wait_for を 5000 に上げて再試行を")


if __name__ == "__main__":
    if not check_firecrawl():
        sys.exit(1)
    if len(sys.argv) >= 3:
        check_collect(sys.argv[1], sys.argv[2])
    else:
        print("(URLを2つ渡すと collect_categorized の確認まで行います)")
