# 飲食店アタックリスト自動化（GAS）

上司の手作業リスト作成（飲食店向けDM＝手紙送付事業）をGASで自動化するプロジェクト。
最終成果物は Todokeru（DM発送業者）へ渡すスプレッドシート。

```
Octoparse（食べログ→生リスト転記）
  → ① 選別ボタン（〇/△/✖ 判定）        … Phase 1: 完成・検証済み
  → ② 情報補完ボタン（郵便番号〜SNS取得）… Phase 2: このリポジトリの restaurant_filler_phase2.gs
  → DM業者へ送付
```

- エリアは東京（新宿区メイン）のみ。食べログの直接スクレイピングは行わない。
- Phase 1 のコード（attack_list_classify.gs）は Apps Script 内にのみ存在しディスク未保存。
  **バックアップとして Apps Script からコピーしてこのディレクトリに保存することを推奨。**

## Phase 2: ② 情報補完ボタン（restaurant_filler_phase2.gs）

①選別で「〇」になった行のみを対象に補完する。

| 列（実シート） | 取得方法 | コスト |
|---|---|---|
| 郵便番号 | Google Maps Geocoding API（住所→郵便番号） | ほぼ0円（月次無料クレジット内） |
| 会社住所（送付先住所) | 店舗住所のコピー（個人店前提のデフォルト） | 0円 |
| 会社名 | Gemini検索（1行1回のまとめ取得） | 課金 |
| 代表者名 | 同上 | 課金 |
| 店舗SNS | 同上 | 課金 |
| 電話番号・席数 | Octoparse取得済み → **触らない** | 0円 |

※zipcloud は「郵便番号→住所」の一方向のみで逆引き不可のため、郵便番号は Geocoding API を採用。

### コスト事故対策（前回4000円事故の再発防止）

- Grounding（Google検索）は各行の**初回試行のみON**。リトライ・フォールバック時は常にOFF
- maxOutputTokens 1024 / temperature 0.1
- 1行あたりハードタイムアウト45秒
- 503/429 はフォールバックモデル（2.5-flash → 2.0-flash → 2.5-flash-lite）へ順次切替
- API呼び出し回数・Grounding回数・Geocoding回数を PropertiesService に記録し、
  メニュー「💰 コストカウンタ表示」で推定円額を確認できる

### その他の仕様

- **冪等**: 空セルのみ書き込み。手入力済みセルは絶対に上書きしない
- 確度着色: confidence ≥0.8 無色 / 0.6〜0.8 薄黄 `#FFF3CD` / <0.6 薄赤 `#F8D7DA`
- 代表者名の重複は鮮黄 `#FFEB3B` でハイライト（チェーン・同一オーナー検知）
- GASの6分制限が近づくと自動再開トリガーを仕込んで中断→約1分後に続きから再開
- 列ヘッダーは自動マッピング（「会社住所（送付先住所)」等の表記ゆれに対応）

## セットアップ

1. Google Cloud Console で有効化＋APIキー取得
   - Generative Language API（Gemini）
   - Geocoding API（住所→郵便番号）
2. スプレッドシート → 拡張機能 → Apps Script に `restaurant_filler_phase2.gs` を新規ファイルとして貼付け
3. プロジェクトの設定 → スクリプトプロパティに `GEMINI_API_KEY` / `MAPS_API_KEY` を登録
4. Phase 1 の `onOpen()` の末尾に `buildFillerMenu_();` を1行追加
   （Phase 1 なしの単体利用なら `onOpenStandalone` を `onOpen` にリネーム）
5. シート再読込 → メニュー「🪄 情報補完」を確認
6. **まず「🧪 試走（選択行のみ）」で3〜5行 → 「💰 コストカウンタ表示」で確認 → 全行展開**

## 関連ファイル（Google Drive）

| 用途 | ファイルID |
|---|---|
| 最終決定版（上司判断・正） | `1VUxRtFeZysUTYmqsLa0PJZNGRKRhnua0XPkx15loN-c` |
| AI判断版/生リスト（新宿区） | `1Ryo2sOVU8kq4TNS0nwgZ5N3rH_mfom7KgErOP5fzhvg` |
| 選考基準ドキュメント（6ステージ） | `1BZwmn9UlcDknhxomQ2OrxQlz8sBL28H7XjxtxGwpSYg` |

注意: 最終決定版シートの空欄383件は「拒否」ではなく「未処理」。
ground truth は明示ラベルの162件のみ。
