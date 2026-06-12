/**
 * ② 情報補完ボタン（Phase 2）— 飲食店アタックリスト自動化
 *
 * ①選別で「〇」になった行のみを対象に、以下を補完する:
 *   - 郵便番号        … Google Maps Geocoding API（住所→郵便番号）  ¥ほぼ0
 *   - 会社住所（送付先住所） … 店舗住所のコピー（個人店前提のデフォルト）¥0
 *   - 会社名 / 代表者名 / 店舗SNS … Gemini検索（1行=1回のまとめ取得）  課金
 *   - 電話番号・席数   … Octoparse取得済みの値を尊重して一切触らない
 *
 * コスト事故対策（前回4000円事故の再発防止）:
 *   - Grounding（Google検索ツール）は各行の初回試行のみON。リトライは常にOFF
 *   - maxOutputTokens 1024 / temperature 0.1
 *   - 1行あたりハードタイムアウト45秒（超えたら諦めて次の行へ）
 *   - 503/429時はフォールバックモデルへ順次切替（同一モデルを連打しない）
 *   - PropertiesService にAPI呼び出し回数・Grounding回数・Geocoding回数を保存し、
 *     メニューから推定コストを円で確認できる
 *
 * 冪等性: 空セルのみ書き込む。手入力済み・補完済みのセルは絶対に上書きしない。
 *
 * 確度の着色: confidence >= 0.8 無色 / 0.6〜0.8 薄黄 #FFF3CD / < 0.6 薄赤 #F8D7DA
 * 代表者名の重複: 鮮黄 #FFEB3B（チェーン・同一オーナー検知用）
 *
 * ── 設置方法 ─────────────────────────────────────────────
 * 1. Apps Script にこのファイルを新規追加（Phase1 attack_list_classify.gs と同居OK）
 * 2. スクリプトプロパティに GEMINI_API_KEY と MAPS_API_KEY を登録
 *    （プロジェクトの設定 → スクリプト プロパティ）
 * 3. Phase1 の onOpen() の末尾に次の1行を追加:
 *      buildFillerMenu_();
 *    ※Phase1なしで単体利用する場合は、下の onOpenStandalone を onOpen にリネーム
 * 4. シート再読込 → メニュー「🪄 情報補完」が出ることを確認
 * 5. まず「試走（選択行のみ）」で3〜5行 → 「コストカウンタ表示」で確認 → 全行展開
 */

var FILL_CFG = {
  // 補完対象の送付有無マーク（全角丸のゆれを吸収）
  TARGET_MARKS: ['〇', '○', '◯'],

  // 列ヘッダーの自動マッピング候補（前方一致ではなく「含む」で探す）
  COL: {
    name:        ['店名'],
    url:         ['URL'],
    send:        ['送付有無'],
    addr:        ['住所'],                      // ※「会社住所」より後に評価しないよう mapColumns_ で除外制御
    zip:         ['郵便番号', '〒'],
    companyAddr: ['会社住所', '本社住所'],       // 実シート例:「会社住所（送付先住所)」
    company:     ['会社名', '運営会社'],
    daihyo:      ['代表者名', '代表者'],
    tel:         ['電話番号', 'TEL'],            // 読み取りのみ（書き込まない）
    seats:       ['席数'],                       // 読み取りのみ（書き込まない）
    sns:         ['店舗SNS', 'SNSリンク', 'SNS']
  },

  // Gemini: フォールバック順。Groundingは attempts[0] のみON
  MODELS: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash-lite'],
  MAX_OUTPUT_TOKENS: 1024,
  TEMPERATURE: 0.1,

  ROW_TIMEOUT_MS: 45 * 1000,        // 1行のハードタイムアウト
  RUN_BUDGET_MS: 4.5 * 60 * 1000,   // GASの6分制限前に自動再開を仕込む
  RESUME_DELAY_MS: 60 * 1000,

  // 確度の着色
  COLOR_MID: '#FFF3CD',   // 0.6 <= c < 0.8
  COLOR_LOW: '#F8D7DA',   // c < 0.6
  COLOR_DUP: '#FFEB3B',   // 代表者名の重複

  // 推定コスト（円/回）。表示用の概算（1ドル155円ベース）
  YEN_PER_GEMINI_CALL: 0.2,    // flash系のトークン課金の概算
  YEN_PER_GROUNDING: 5.5,      // Grounding付きリクエスト $0.035/回
  YEN_PER_GEOCODE: 0.8         // Geocoding $5/1000回（月次無料クレジット内なら実質0）
};

// PropertiesService のカウンタキー
var FILL_KEYS = {
  API_CALLS: 'FILL_API_CALLS',
  GROUNDING: 'FILL_GROUNDING_CALLS',
  GEOCODE: 'FILL_GEOCODE_CALLS',
  RESUME: 'FILL_RESUME'
};

// ───────────────────────── メニュー ─────────────────────────

function buildFillerMenu_() {
  SpreadsheetApp.getUi()
    .createMenu('🪄 情報補完')
    .addItem('② 補完（このタブの〇行すべて）', 'fillActiveSheetMaru')
    .addItem('🧪 試走（選択行のみ）', 'fillSelectedRows')
    .addSeparator()
    .addItem('💰 コストカウンタ表示', 'showCostCounters')
    .addItem('💰 コストカウンタをリセット', 'resetCostCounters')
    .addSeparator()
    .addItem('⏹️ 自動再開を停止', 'stopAutoResume')
    .addToUi();
}

// Phase1なしで単体利用する場合はこの関数名を onOpen に変更する
function onOpenStandalone() {
  buildFillerMenu_();
}

// ───────────────────────── エントリポイント ─────────────────────────

/** このタブの〇行すべてを補完（6分制限が近づくと自動再開トリガーを仕込んで中断） */
function fillActiveSheetMaru() {
  var sheet = SpreadsheetApp.getActiveSheet();
  processSheet_(sheet, 0, null);
}

/** 選択中の行だけ補完（コスト確認用の試走。〇以外の行はスキップされる） */
function fillSelectedRows() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var range = sheet.getActiveRange();
  if (!range) {
    SpreadsheetApp.getUi().alert('試走したい行を選択してから実行してください。');
    return;
  }
  var rows = [];
  for (var r = range.getRow(); r <= range.getLastRow(); r++) rows.push(r);
  processSheet_(sheet, 0, rows);
}

/** 自動再開トリガーから呼ばれる（手動実行しない） */
function resumeFill() {
  deleteTriggersByName_('resumeFill');
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty(FILL_KEYS.RESUME);
  if (!raw) return;
  var st = JSON.parse(raw);
  var sheet = SpreadsheetApp.getActive().getSheetByName(st.sheet);
  if (!sheet) { props.deleteProperty(FILL_KEYS.RESUME); return; }
  processSheet_(sheet, st.startIndex, null);
}

/** 自動再開のトリガーと再開位置を破棄する */
function stopAutoResume() {
  deleteTriggersByName_('resumeFill');
  PropertiesService.getScriptProperties().deleteProperty(FILL_KEYS.RESUME);
  SpreadsheetApp.getActive().toast('自動再開を停止しました。', '情報補完');
}

// ───────────────────────── メイン処理 ─────────────────────────

/**
 * @param {Sheet} sheet 対象タブ
 * @param {number} startIndex データ行の処理開始インデックス（再開用）
 * @param {number[]|null} onlyRows 試走時: 対象を限定するシート行番号の配列
 */
function processSheet_(sheet, startIndex, onlyRows) {
  var runStart = Date.now();
  var ss = SpreadsheetApp.getActive();

  var geminiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  var mapsKey = PropertiesService.getScriptProperties().getProperty('MAPS_API_KEY');
  if (!geminiKey) {
    SpreadsheetApp.getUi().alert('スクリプトプロパティに GEMINI_API_KEY が未設定です。\n（MAPS_API_KEY も郵便番号補完に必要です）');
    return;
  }

  var data = sheet.getDataRange().getValues();
  var headerRowIdx = findHeaderRow_(data);
  if (headerRowIdx < 0) {
    SpreadsheetApp.getUi().alert('ヘッダー行（「店名」を含む行）が見つかりません。');
    return;
  }
  var col = mapColumns_(data[headerRowIdx]);
  var missing = ['send', 'name', 'addr'].filter(function (k) { return col[k] === undefined; });
  if (missing.length) {
    SpreadsheetApp.getUi().alert('必須列が見つかりません: ' + missing.join(', '));
    return;
  }

  var firstDataRow = headerRowIdx + 1; // 0-based
  var done = 0, skipped = 0, geminiUsed = 0;

  for (var i = Math.max(startIndex, firstDataRow); i < data.length; i++) {
    // 6分制限対策: 残り時間が少なくなったら自動再開を仕込んで中断
    if (!onlyRows && Date.now() - runStart > FILL_CFG.RUN_BUDGET_MS) {
      scheduleResume_(sheet.getName(), i);
      ss.toast('6分制限のため中断。約1分後に自動再開します（行 ' + (i + 1) + ' から）。', '情報補完');
      return;
    }

    var sheetRow = i + 1; // 1-based
    if (onlyRows && onlyRows.indexOf(sheetRow) === -1) continue;

    var row = data[i];
    var send = String(row[col.send] || '').trim();
    if (FILL_CFG.TARGET_MARKS.indexOf(send) === -1) { skipped++; continue; }
    var name = String(row[col.name] || '').trim();
    if (!name) { skipped++; continue; }

    var changed = fillRow_(sheet, sheetRow, row, col, geminiKey, mapsKey);
    if (changed.gemini) geminiUsed++;
    if (changed.any) done++;

    if (done > 0 && done % 10 === 0) {
      ss.toast(done + '行 補完済み…', '情報補完');
    }
  }

  // 全行完了: 再開情報を消して代表者重複をハイライト
  PropertiesService.getScriptProperties().deleteProperty(FILL_KEYS.RESUME);
  if (col.daihyo !== undefined) highlightDaihyoDups_(sheet, headerRowIdx, col.daihyo);

  ss.toast('完了: ' + done + '行を補完（Gemini使用 ' + geminiUsed + '行）。コストはメニュー→💰で確認。', '情報補完', 10);
}

/**
 * 1行分の補完。空セルのみ書き込む。
 * @return {{any:boolean, gemini:boolean}}
 */
function fillRow_(sheet, sheetRow, row, col, geminiKey, mapsKey) {
  var rowStart = Date.now();
  var result = { any: false, gemini: false };

  var addr = col.addr !== undefined ? String(row[col.addr] || '').trim() : '';

  // (1) 郵便番号: 住所→Geocoding API（無料クレジット枠・回数カウントあり）
  if (col.zip !== undefined && isEmpty_(row[col.zip]) && addr && mapsKey) {
    var zip = geocodeZip_(addr, mapsKey);
    if (zip) {
      sheet.getRange(sheetRow, col.zip + 1).setValue(zip);
      result.any = true;
    }
  }

  // (2) 会社住所 = 店舗住所のコピー（個人店前提のデフォルト）
  if (col.companyAddr !== undefined && isEmpty_(row[col.companyAddr]) && addr) {
    sheet.getRange(sheetRow, col.companyAddr + 1).setValue(addr);
    result.any = true;
  }

  // (3) 電話番号・席数はOctoparse取得済みの値を尊重 → 何もしない

  // (4) 会社名・代表者名・店舗SNS: 空のものだけGeminiで1回のまとめ検索
  var wanted = [];
  if (col.company !== undefined && isEmpty_(row[col.company])) wanted.push('company');
  if (col.daihyo !== undefined && isEmpty_(row[col.daihyo])) wanted.push('daihyo');
  if (col.sns !== undefined && isEmpty_(row[col.sns])) wanted.push('sns');
  if (wanted.length === 0) return result;

  var name = String(row[col.name] || '').trim();
  var url = col.url !== undefined ? String(row[col.url] || '').trim() : '';
  var info = geminiLookup_(name, addr, url, wanted, geminiKey, rowStart);
  if (!info) return result;
  result.gemini = true;

  var fieldCol = { company: col.company, daihyo: col.daihyo, sns: col.sns };
  wanted.forEach(function (f) {
    var item = info[f];
    if (!item || item.value === null || item.value === undefined) return;
    var v = String(item.value).trim();
    if (!v) return;
    var cell = sheet.getRange(sheetRow, fieldCol[f] + 1);
    cell.setValue(v);
    applyConfidenceColor_(cell, Number(item.confidence));
    result.any = true;
  });
  return result;
}

// ───────────────────────── Geocoding（郵便番号） ─────────────────────────

/** 住所から郵便番号（NNN-NNNN）を取得。失敗時は '' */
function geocodeZip_(addr, mapsKey) {
  try {
    incCounter_(FILL_KEYS.GEOCODE);
    var url = 'https://maps.googleapis.com/maps/api/geocode/json'
      + '?address=' + encodeURIComponent(addr)
      + '&language=ja&region=jp&key=' + mapsKey;
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return '';
    var json = JSON.parse(res.getContentText());
    if (json.status !== 'OK' || !json.results.length) return '';
    var comps = json.results[0].address_components || [];
    for (var i = 0; i < comps.length; i++) {
      if (comps[i].types && comps[i].types.indexOf('postal_code') !== -1) {
        return comps[i].long_name; // 例: 160-0007
      }
    }
  } catch (e) {
    // ネットワーク等の失敗は空欄のまま次へ（行全体は止めない）
  }
  return '';
}

// ───────────────────────── Gemini（会社名・代表者名・SNS） ─────────────────────────

var FIELD_LABELS = {
  company: 'company: 運営会社の正式名称（株式会社・有限会社など）。個人経営で法人が存在しない場合は "-"',
  daihyo: 'daihyo: 代表者（店主・オーナー・代表取締役）の氏名',
  sns: 'sns: 店舗公式SNSのURL（Instagram優先。なければX/Facebook）'
};

/**
 * 不足項目だけを1回のリクエストでまとめて取得する。
 * Groundingは初回試行のみON。503/429はフォールバックモデルへ。
 * 行のハードタイムアウト(45秒)を超えたら諦めて null を返す。
 */
function geminiLookup_(name, addr, url, wanted, apiKey, rowStart) {
  var prompt = buildPrompt_(name, addr, url, wanted);
  var attempts = [
    { model: FILL_CFG.MODELS[0], grounding: true },
    { model: FILL_CFG.MODELS[0], grounding: false },
    { model: FILL_CFG.MODELS[1], grounding: false },
    { model: FILL_CFG.MODELS[2], grounding: false }
  ];

  for (var a = 0; a < attempts.length; a++) {
    if (Date.now() - rowStart > FILL_CFG.ROW_TIMEOUT_MS) return null; // 行タイムアウト: 諦めを早く
    var at = attempts[a];
    try {
      incCounter_(FILL_KEYS.API_CALLS);
      if (at.grounding) incCounter_(FILL_KEYS.GROUNDING);

      var genCfg = {
        temperature: FILL_CFG.TEMPERATURE,
        maxOutputTokens: FILL_CFG.MAX_OUTPUT_TOKENS
      };
      var body = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: genCfg
      };
      if (at.grounding) {
        body.tools = [{ google_search: {} }];
      } else {
        genCfg.responseMimeType = 'application/json'; // JSONモードはGrounding非対応のためOFF時のみ
      }

      var res = UrlFetchApp.fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + at.model + ':generateContent',
        {
          method: 'post',
          contentType: 'application/json',
          headers: { 'x-goog-api-key': apiKey },
          payload: JSON.stringify(body),
          muteHttpExceptions: true
        }
      );
      var code = res.getResponseCode();
      if (code === 429 || code === 500 || code === 503) {
        Utilities.sleep(1500);
        continue; // 同一構成で連打せず次のフォールバックへ
      }
      if (code !== 200) continue;

      var parsed = parseGeminiJson_(res.getContentText());
      if (parsed) return parsed;
    } catch (e) {
      // 失敗は次のフォールバックへ
    }
  }
  return null;
}

function buildPrompt_(name, addr, url, wanted) {
  var lines = [
    'あなたは飲食店の企業情報を調査するアシスタントです。',
    '以下の飲食店について、確実な情報源に基づいて次の項目だけを調べてください。',
    '',
    '店名: ' + name,
    addr ? '住所: ' + addr : '',
    url ? '食べログURL: ' + url : '',
    '',
    '調査項目:'
  ];
  wanted.forEach(function (f) { lines.push('- ' + FIELD_LABELS[f]); });
  var schema = wanted.map(function (f) {
    return '"' + f + '":{"value":"…","confidence":0.0}';
  }).join(',');
  lines.push(
    '',
    '不明な項目は value を null にすること。推測で埋めないこと。',
    'confidence は情報源の確かさを 0〜1 で示すこと。',
    '出力は次のJSONのみ。説明文・コードフェンスは禁止:',
    '{' + schema + '}'
  );
  return lines.filter(function (l) { return l !== ''; }).join('\n');
}

/** Geminiレスポンスから最初のJSONオブジェクトを寛容に抽出 */
function parseGeminiJson_(text) {
  try {
    var json = JSON.parse(text);
    var parts = (((json.candidates || [])[0] || {}).content || {}).parts || [];
    var out = parts.map(function (p) { return p.text || ''; }).join('');
    var m = out.match(/\{[\s\S]*\}/);
    if (!m) return null;
    return JSON.parse(m[0]);
  } catch (e) {
    return null;
  }
}

// ───────────────────────── 着色・重複ハイライト ─────────────────────────

function applyConfidenceColor_(cell, confidence) {
  var c = isNaN(confidence) ? 0 : confidence;
  if (c >= 0.8) return;                                  // 高確度は無色
  cell.setBackground(c >= 0.6 ? FILL_CFG.COLOR_MID : FILL_CFG.COLOR_LOW);
}

/** 代表者名の重複セルを鮮黄でハイライト（チェーン・同一オーナーの検知） */
function highlightDaihyoDups_(sheet, headerRowIdx, daihyoCol) {
  var data = sheet.getDataRange().getValues();
  var seen = {};
  for (var i = headerRowIdx + 1; i < data.length; i++) {
    var v = String(data[i][daihyoCol] || '').replace(/[\s　]/g, '');
    if (!v || v === '-') continue;
    (seen[v] = seen[v] || []).push(i + 1);
  }
  for (var k in seen) {
    if (seen[k].length < 2) continue;
    seen[k].forEach(function (r) {
      sheet.getRange(r, daihyoCol + 1).setBackground(FILL_CFG.COLOR_DUP);
    });
  }
}

// ───────────────────────── コストカウンタ ─────────────────────────

function showCostCounters() {
  var p = PropertiesService.getScriptProperties();
  var api = Number(p.getProperty(FILL_KEYS.API_CALLS) || 0);
  var grd = Number(p.getProperty(FILL_KEYS.GROUNDING) || 0);
  var geo = Number(p.getProperty(FILL_KEYS.GEOCODE) || 0);
  var yen = api * FILL_CFG.YEN_PER_GEMINI_CALL
    + grd * FILL_CFG.YEN_PER_GROUNDING
    + geo * FILL_CFG.YEN_PER_GEOCODE;
  SpreadsheetApp.getUi().alert(
    '💰 API使用状況（累計）\n\n'
    + 'Gemini呼び出し: ' + api + ' 回\n'
    + 'うちGrounding付き: ' + grd + ' 回\n'
    + 'Geocoding呼び出し: ' + geo + ' 回\n\n'
    + '推定コスト: 約 ' + Math.ceil(yen) + ' 円\n'
    + '（Geocodingは月次無料クレジット内なら実質0円）'
  );
}

function resetCostCounters() {
  var p = PropertiesService.getScriptProperties();
  p.deleteProperty(FILL_KEYS.API_CALLS);
  p.deleteProperty(FILL_KEYS.GROUNDING);
  p.deleteProperty(FILL_KEYS.GEOCODE);
  SpreadsheetApp.getActive().toast('コストカウンタをリセットしました。', '情報補完');
}

function incCounter_(key) {
  var p = PropertiesService.getScriptProperties();
  p.setProperty(key, String(Number(p.getProperty(key) || 0) + 1));
}

// ───────────────────────── ユーティリティ ─────────────────────────

function isEmpty_(v) {
  return v === null || v === undefined || String(v).trim() === '';
}

/** 先頭5行から「店名」を含む行をヘッダーとみなす */
function findHeaderRow_(data) {
  for (var i = 0; i < Math.min(5, data.length); i++) {
    for (var j = 0; j < data[i].length; j++) {
      if (String(data[i][j]).trim() === '店名') return i;
    }
  }
  return -1;
}

/**
 * ヘッダー行から列インデックスを自動マッピング。
 * 完全一致を優先し、なければ「含む」で探す。
 * 注意: addr（住所）は「会社住所」「本社住所」を誤って拾わないよう除外する。
 */
function mapColumns_(headerRow) {
  var headers = headerRow.map(function (h) { return String(h).trim(); });
  var col = {};
  for (var key in FILL_CFG.COL) {
    var cands = FILL_CFG.COL[key];
    // 1) 完全一致
    for (var c = 0; c < cands.length && col[key] === undefined; c++) {
      var idx = headers.indexOf(cands[c]);
      if (idx !== -1) col[key] = idx;
    }
    // 2) 含む
    for (var c2 = 0; c2 < cands.length && col[key] === undefined; c2++) {
      for (var j = 0; j < headers.length; j++) {
        if (headers[j].indexOf(cands[c2]) === -1) continue;
        if (key === 'addr' && /会社|本社/.test(headers[j])) continue;
        col[key] = j;
        break;
      }
    }
  }
  return col;
}

function scheduleResume_(sheetName, startIndex) {
  PropertiesService.getScriptProperties().setProperty(
    FILL_KEYS.RESUME, JSON.stringify({ sheet: sheetName, startIndex: startIndex })
  );
  ScriptApp.newTrigger('resumeFill').timeBased().after(FILL_CFG.RESUME_DELAY_MS).create();
}

function deleteTriggersByName_(fnName) {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === fnName) ScriptApp.deleteTrigger(t);
  });
}
