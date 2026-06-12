# lunchmat-bot Firecrawl導入パッチ — Mac適用手順

> 対象: `/Users/keimakono/Desktop/lunchmat-bot`(Macローカル。GitHubには未push)
> 目的: `photos.py` のHTML取得をFirecrawl(JSレンダリング済み)に差し替え、
> 食べログの遅延読み込み写真(外観/内装)を収集できるようにする。
> `FIRECRAWL_API_KEY` が無い場合は従来のhttpxにフォールバックし、既存動作を壊さない。

このフォルダの内容:

| ファイル | 用途 |
|---|---|
| `firecrawl_fetch.py` | `photos.py` に貼り付けるコード(Step 3) |
| `test_firecrawl.py` | 適用後の検証スクリプト(Step 5) |

---

## Step 1: `requirements.txt` に1行追記

```
firecrawl-py>=4.0.0
```

(`.venv` には `firecrawl-py 4.28.2` インストール済み。記録としての追記のみ)

## Step 2: `.env` に1行追記(ユーザー操作)

```
FIRECRAWL_API_KEY=fc-xxxxxxxx
```

https://firecrawl.dev で無料登録して取得。**キーが無い間も bot は従来どおり動く**
(コードがhttpxにフォールバックするため)。

## Step 3: `photos.py` の変更

### 3-a. `firecrawl_fetch.py` の内容をファイル上部(既存の `import httpx` 等の近く)に貼り付け

注意点:
- `os` / `logging` / `httpx` が未importならファイル上部に追加。
- 既存コードがロガーを `log = logging.getLogger(...)` 等で持っているなら、
  `logging.warning` をそれに合わせる。
- 既存の `httpx.get(...)` に独自のヘッダー/タイムアウト指定があるなら、
  フォールバック側はそれをそのままコピーして使うのが安全。

### 3-b. `_collect_candidates()` 内の差し替え

HTML取得している行(おおよそ `httpx.get(url)` → `.text` の箇所)を次の1行に置き換える:

```python
html = _fetch_html(url)
```

その後の `_collect_candidate_urls(html, ...)` への受け渡し、
候補DL→`_upscale_url`→vision分類の流れは**一切変更しない**。
既存の `try/except` でURL単位のエラーを握りつぶしている構造があれば、
その中で呼べばそのまま機能する(`_fetch_html` は失敗時に例外を投げる)。

## Step 4(任意・効果大): 食べログの写真一覧ページも取得対象に追加

食べログのトップページより `/dtlphotolst/` の方が写真がはるかに多い。
`firecrawl_fetch.py` 末尾の `_tabelog_photo_pages()` を使い、
`_collect_candidates()` で食べログURLを処理する箇所に:

```python
urls_to_fetch = [tabelog_url] + _tabelog_photo_pages(tabelog_url)
```

のように写真一覧ページを足す。`smp2` は大きめサムネ表示のパス。
カテゴリ別ページ(外観/内装のみ)も存在するが番号体系が変わることがあるので、
まず全写真一覧で試すのが安全。

## Step 5: 検証

```bash
cd /Users/keimakono/Desktop/lunchmat-bot

# 1) Firecrawl単体の疎通確認
./.venv/bin/python test_firecrawl.py

# 2) 本丸: store(外観/内装)が1枚以上取れれば成功(従来は0枚)
./.venv/bin/python test_firecrawl.py <公式HPのURL> <食べログURL>
```

- vision分類でOpenAI APIを使うので、実行前に platform.openai.com で残高確認。
- store が0枚のままなら `firecrawl_fetch.py` 内の `wait_for=3000` を `5000` に上げて再試行。
- 直ったら Slack で1件実生成し、店舗写真が「本物っぽい」かをユーザー基準で確認。
  素材が良ければ `compose.py`(貼替)は不要になる可能性があるので、その要否も判断する。

## 残タスク(引き継ぎ書 第7章より)

- [ ] 上記 Step 1〜5 の適用と検証
- [ ] OpenAI残高チャージ確認(ユーザー操作)
- [ ] エンドツーエンドのSlackテスト(ユーザー)
- [ ] Oracle Cloud Free Tier へデプロイし24/7運用(`deploy/` に雛形あり、未実施)
- [ ] compose.py を残すか撤去するか判断

## 補足: このフォルダがyomiageリポジトリにある理由

lunchmat-bot はGitHub上に存在せずMacローカルにのみあるため、クラウドセッションから
直接編集できなかった。成果物を永続化するため、このブランチに置いている。
Macで取り出すには:

```bash
cd /Users/keimakono/Desktop/yomiage   # yomiageのクローンがあるディレクトリ
git fetch origin claude/firecrawl-photos-integration-jrqk3r
git checkout claude/firecrawl-photos-integration-jrqk3r -- lunchmat-bot-firecrawl/
```

今後この種の作業をクラウドで続けたい場合は、Macで一度
`gh repo create lunchmat-bot --private --source . --push` を実行して
GitHubに上げておくと、次回からリモートで直接実装・テストできる。
