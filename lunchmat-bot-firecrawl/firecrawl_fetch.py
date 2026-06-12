# photos.py に貼り付けるブロック。
# 前提import: os / logging / httpx(photos.py に既にあるものは重複させない)

try:
    from firecrawl import Firecrawl
except ImportError:
    Firecrawl = None

_firecrawl_client = None


def _get_firecrawl():
    """FIRECRAWL_API_KEY があればクライアントを返す。無ければ None(httpxフォールバック)。"""
    global _firecrawl_client
    api_key = os.environ.get("FIRECRAWL_API_KEY", "").strip()
    if not api_key or Firecrawl is None:
        return None
    if _firecrawl_client is None:
        _firecrawl_client = Firecrawl(api_key=api_key)
    return _firecrawl_client


def _fetch_html(url: str) -> str:
    """URL→HTML取得。Firecrawl(JSレンダリング済み)優先、失敗・未設定時はhttpxで生HTML。"""
    fc = _get_firecrawl()
    if fc is not None:
        try:
            doc = fc.scrape(
                url,
                formats=["html"],
                wait_for=3000,            # JS遅延読み込み待ち(ms)。store 0枚が続くなら 5000 に
                only_main_content=False,  # 外観/内装はサイド領域にもあるため全体を取る
                timeout=60000,
            )
            if doc.html:
                return doc.html
        except Exception:
            logging.warning(
                "Firecrawl scrape failed for %s; falling back to httpx", url, exc_info=True
            )
    resp = httpx.get(
        url,
        headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"},
        timeout=30,
        follow_redirects=True,
    )
    resp.raise_for_status()
    return resp.text


def _tabelog_photo_pages(tabelog_url: str) -> list[str]:
    """食べログの店舗URLから写真一覧ページURLを組み立てる(Step 4・任意)。"""
    base = tabelog_url.split("?")[0].rstrip("/")
    return [base + "/dtlphotolst/smp2/"]
