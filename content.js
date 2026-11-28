// content.js - Doug コミック翻訳オーバーレイ
// Gemini/Claude/ChatGPT Vision API 翻訳

(function () {
  'use strict';

  if (window.__dougInitialized) return;
  window.__dougInitialized = true;

  // SITE_DISABLED でこの IIFE インスタンスを畳むための解体処理。
  // __dougInitialized を false に戻すだけだと、再有効化のたびに新しいインスタンスが
  // 注入され、document レベルのリスナーが積み上がる（リリース前レビュー Important）
  const teardownFns = [];
  function onTeardown(fn) { teardownFns.push(fn); }
  function runTeardown() {
    while (teardownFns.length > 0) {
      const fn = teardownFns.pop();
      try { fn(); } catch { /* 解体の失敗で残りを止めない */ }
    }
  }

  /** document へのリスナー登録と解体登録をまとめる */
  function addDocumentListener(type, handler, options) {
    document.addEventListener(type, handler, options);
    onTeardown(() => document.removeEventListener(type, handler, options));
  }

  /** window へのリスナー登録と解体登録をまとめる */
  function addWindowListener(type, handler, options) {
    window.addEventListener(type, handler, options);
    onTeardown(() => window.removeEventListener(type, handler, options));
  }

  /** Observer を解体対象に登録して返す */
  function trackObserver(observer) {
    onTeardown(() => { try { observer.disconnect(); } catch { /* 既に切れていれば無視 */ } });
    return observer;
  }

  let isTranslating = false;
  let overlayContainer = null;
  let toolbar = null;
  let overlaysVisible = true;
  let autoTranslate = false;
  let autoTranslateTimer = null;

  // v2 Phase 1: 検出されたシリーズ情報（ローカル保持のみ、ストレージ書き込みなし）
  let seriesInfo = null;

  // ============================================================
  // パネルbbox推定定数（フェーズ1チューニング用 — ファイル先頭集約）
  // ============================================================
  const FLOOD_COLOR_THRESHOLD         = 120;  // Flood Fill停止判定・色距離（マンハッタン）
  const CAPTION_FLOOD_COLOR_THRESHOLD = 80;   // caption用（均一背景での過展開を抑制）
  const FILL_AREA_RATIO               = 20;   // 上限: bubbleBboxArea × k
  const PAGE_AREA_MAX_RATIO           = 0.5;  // 上限: pageArea × ratio（見開き2コマ対応で0.4→0.5）
  /* eslint-disable-next-line no-unused-vars */
  const PANEL_IOU_THRESHOLD    = 0.35; // 同一パネル判定（フェーズ2で使用）
  const BBOX_STABLE_STEPS      = 30;   // 安定判定ウィンドウ数
  const BBOX_STABLE_GROWTH_MAX = 0.01; // bbox面積増加率の安定閾値（1%）
  /* eslint-disable-next-line no-unused-vars */
  const BUBBLE_CROP_PADDING    = 0.15; // 吹き出し単体crop時のパディング率（個別再翻訳）
  const SEED_SAMPLE_SIZE       = 5;    // 起点サンプル固定サイズ（5×5）
  const STABLE_CHECK_INTERVAL  = 100;  // 安定判定チェック間隔（ピクセル数、大パネルの早期終了防止で50→100）

  // グループ色パレット（フェーズ2デバッグ可視化用）
  const GROUP_COLORS = [
    [255, 100, 100],  // 赤
    [100, 160, 255],  // 青
    [ 80, 210, 120],  // 緑
    [255, 190,  60],  // 黄
    [190, 100, 255],  // 紫
    [255, 140,  50],  // 橙
    [ 60, 210, 210],  // シアン
    [255, 100, 180],  // ピンク
  ];

  // デバッグ表示用ステート（フェーズ1/2）
  let _lastImageDataUrl = null;
  let _lastTranslations = null;
  let _debugCanvas = null;
  // パネルグループ（フェーズ3）
  let _lastPanelGroups = null;


  // ============================================================
  // utils/prompt-builder.js・utils/glossary-substitute.js のコピー。
  // 変更時は両方同期すること（content.js は classic script のため import 不可）。
  // ============================================================

  // プリセット口調 → 指示文（'auto' は指示なし＝''）
  const TONE_INSTRUCTIONS = {
    auto: '',
    '敬体': '全体的に「です・ます」調で翻訳してください。',
    '常体': '全体的に「だ・である」調で翻訳してください。',
    '硬め': '硬く落ち着いた文体で翻訳してください。',
    '柔らかめ': '柔らかく口語的な文体で翻訳してください。',
  };

  // 用語集をプロンプトに載せる上限（親設計 §5.4 は 30 だった）。
  //
  // 60 に上げた理由: 実機で承認 49 語のうち 19 語が黙って落ちていた。下の sort は
  // count 降順のつもりだが、count はどこでもインクリメントされておらず
  // （series-store.js:525 で 0 に初期化されるだけ）、実データでも count>0 の語は
  // 0 件だった。全語が同点なので並び順は chrome.storage が返すキー順＝辞書順になり、
  // RED HULK / ROXXON / TONY STARK といった中心的な語が頭文字だけを理由に落ちて、
  // 代わりに JACK KIRBY / MINECRAFT が載っていた。
  //
  // 承認は利用者が 1 語ずつ選ぶ行為なので、選んだものが黙って消えるのが最も悪い。
  // 一方、無制限にするとプロンプトが際限なく伸びるので上限自体は残す。60 語なら
  // 追加は 400 字程度で、翻訳プロンプト全体からすれば小さい。
  //
  // 本筋は count を実際に数えて優先順位を機能させること。それは別途。
  const GLOSSARY_CAP = 60;

  // 例文をプロンプトに載せる上限（Phase 6）
  const EXAMPLES_CAP = 5;

  function buildSeriesPromptSection({ seriesName, glossaryLangMap, toneStyle, examples } = {}) {
    const entries =
      glossaryLangMap && typeof glossaryLangMap === 'object'
        ? Object.keys(glossaryLangMap)
            .map((orig) => ({ orig, ...glossaryLangMap[orig] }))
            .filter((e) => e.approved === true && typeof e.translated === 'string')
            .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
            .slice(0, GLOSSARY_CAP)
        : [];

    let toneInstruction = '';
    if (toneStyle && toneStyle !== 'auto') {
      if (Object.prototype.hasOwnProperty.call(TONE_INSTRUCTIONS, toneStyle)) {
        toneInstruction = TONE_INSTRUCTIONS[toneStyle];
      } else {
        toneInstruction = String(toneStyle);
      }
    }

    const exampleList = Array.isArray(examples)
      ? examples
          .filter((e) => e && typeof e.original === 'string' && typeof e.translated === 'string')
          .slice(0, EXAMPLES_CAP)
      : [];

    if (entries.length === 0 && !toneInstruction && exampleList.length === 0) return '';

    const lines = [];
    if (seriesName) lines.push(`このコミックは「${seriesName}」シリーズです。`);
    if (entries.length > 0) {
      lines.push('【用語集】以下の固有名詞は必ずこの訳語を使用してください:');
      entries.forEach((e, i) => lines.push(`${i + 1}. ${e.orig} → ${e.translated}`));
    }
    if (toneInstruction) lines.push(`【訳文の口調】${toneInstruction}`);
    if (exampleList.length > 0) {
      // 「同じ口調で」と指示すると、例文の話者の一人称・語尾が他の人物にも移る
      lines.push('【翻訳例】以下の対訳の語彙・言い回しを参考にしてください（一人称・語尾は話者ごとに合わせる）:');
      exampleList.forEach((e, i) => lines.push(`${i + 1}. ${e.original} → ${e.translated}`));
    }
    return lines.join('\n');
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function substituteGlossaryTerms(translatedText, originalText, glossaryLangMap) {
    if (typeof translatedText !== 'string' || !glossaryLangMap || typeof glossaryLangMap !== 'object') {
      return { text: translatedText, hits: 0 };
    }
    const terms = Object.keys(glossaryLangMap).filter((orig) => {
      const e = glossaryLangMap[orig];
      return (
        e &&
        e.approved === true &&
        typeof e.translated === 'string' &&
        typeof originalText === 'string' &&
        orig.length > 0 &&
        originalText.includes(orig)
      );
    });
    if (terms.length === 0) return { text: translatedText, hits: 0 };
    terms.sort((a, b) => b.length - a.length);
    const re = new RegExp(terms.map(escapeRegExp).join('|'), 'g');
    let hits = 0;
    const text = translatedText.replace(re, (m) => {
      hits++;
      return glossaryLangMap[m].translated;
    });
    return { text, hits };
  }

  function applyGlossaryPostProcess(translations, glossaryLangMap) {
    if (!Array.isArray(translations) || !glossaryLangMap || typeof glossaryLangMap !== 'object') {
      return { translations, totalHits: 0 };
    }
    let totalHits = 0;
    const out = translations.map((t) => {
      if (!t || typeof t.translated !== 'string') return t;
      const { text, hits } = substituteGlossaryTerms(t.translated, t.original ?? '', glossaryLangMap);
      totalHits += hits;
      return hits > 0 ? { ...t, translated: text } : t;
    });
    return { translations: out, totalHits };
  }

  // utils/gloss-highlight.js のコピー。
  // 変更したら utils/gloss-highlight.js も必ず同期すること。
  // escapeRegExp は glossary-substitute のコピー由来のものを再利用する（重複定義しない）。
  function splitByTerms(text, terms) {
    if (typeof text !== 'string' || text === '') return [];

    const byMatch = new Map();
    if (Array.isArray(terms)) {
      for (const t of terms) {
        if (!t || typeof t.match !== 'string' || t.match === '') continue;
        if (typeof t.key !== 'string' || t.key === '') continue;
        if (!byMatch.has(t.match)) byMatch.set(t.match, t.key);
      }
    }
    if (byMatch.size === 0) return [{ text, key: null }];

    // 長い順（ハルクバスター を ハルク より先に）
    const sorted = [...byMatch.keys()].sort((a, b) => b.length - a.length);
    const re = new RegExp(sorted.map(escapeRegExp).join('|'), 'g');

    // カタカナ語が、より長いカタカナ語の内側に食い込むのを防ぐ。上の長い順の並べ替えで
    // 防げるのは「用語集どうし」の包含だけで、用語集に無い語には無力だった
    // （実測: ROSS の訳語「ロス」が「エマ・フロスト」に一致し、無関係な人物の解説が出た）。
    // 中黒（U+30FB）はこの文字クラスに入らない。「エマ・フロスト」の「エマ」は正当な一致
    const kata = /[ァ-ヺーヽヾ]/;

    const out = [];
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (kata.test(m[0])
        && (kata.test(text[m.index - 1] || '') || kata.test(text[m.index + m[0].length] || ''))) continue;
      if (m.index > last) out.push({ text: text.slice(last, m.index), key: null });
      out.push({ text: m[0], key: byMatch.get(m[0]) });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ text: text.slice(last), key: null });
    return out;
  }

  // utils/gloss-highlight.js のコピー。
  // 変更したら utils/gloss-highlight.js も必ず同期すること。
  function findVisibleTerms(text, terms) {
    const found = new Set();
    for (const part of splitByTerms(text, terms)) {
      if (part.key) found.add(part.key);
    }
    return found;
  }

  // ============================================================


  // ============================================================
  // Vision API 翻訳（画像を直接送信）
  // ============================================================
  async function translateImage(imageDataUrl, imageUrl, forceRefresh = false) {
    // 全プロバイダを Port 経路に一本化する。Ollama だけ content script から直接
    // 呼んでいた頃は翻訳キャッシュを一切使えず、先読みが翻訳した結果まで捨てていた。
    // 当時の理由（Service Worker タイムアウト）は下の KEEP_ALIVE で解決済み
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'translate' });
      let settled = false;
      // Service Worker が 30 秒でスリープするのを防ぐため 10 秒ごとに ping
      const keepAliveId = setInterval(() => {
        try { chrome.runtime.sendMessage({ type: 'KEEP_ALIVE' }).catch(() => {}); }
        catch { clearInterval(keepAliveId); handleContextInvalidated(); }
      }, 10000);
      port.postMessage({ type: 'TRANSLATE_IMAGE', imageData: imageDataUrl, imageUrl: imageUrl, forceRefresh, seriesId: seriesInfo && seriesInfo.seriesId ? seriesInfo.seriesId : null });
      port.onMessage.addListener((response) => {
        clearInterval(keepAliveId);
        settled = true;
        port.disconnect();
        if (response.error) reject(new Error(response.error));
        else resolve(response);
      });
      port.onDisconnect.addListener(() => {
        clearInterval(keepAliveId);
        if (settled) return; // 正常解決後の disconnect は無視
        const err = chrome.runtime.lastError;
        const detail = err?.message ? `（${err.message}）` : '';
        reject(new Error(`翻訳接続が切断されました${detail}。ページをリロードして再試行してください。`));
      });
    });
  }

  // ============================================================
  // ツールバー
  // ============================================================
  function createToolbar() {
    if (toolbar) return;

    toolbar = document.createElement('div');
    toolbar.id = 'mut-toolbar';

    // ツールバーボタンをDOM APIで構築（innerHTML回避）
    const translateBtn = document.createElement('button');
    translateBtn.id = 'mut-btn-translate';
    translateBtn.className = 'mut-btn mut-btn-primary';
    translateBtn.title = 'このページを翻訳';
    translateBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M5 8l6 6M4 14l6-6 2-3M2 5h12M7 2l1 3"/>' +
      '<path d="M14 14l3 6 3-6M15.5 18h5"/></svg>');
    translateBtn.append(' 翻訳');

    const autoBtn = document.createElement('button');
    autoBtn.id = 'mut-btn-auto';
    autoBtn.className = 'mut-btn';
    autoBtn.title = '自動翻訳: OFF（クリックでON）';
    autoBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<polyline points="17 1 21 5 17 9"/>' +
      '<path d="M3 11V9a4 4 0 0 1 4-4h14"/>' +
      '<polyline points="7 23 3 19 7 15"/>' +
      '<path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>');
    autoBtn.append(' 自動');

    const toggleBtn = document.createElement('button');
    toggleBtn.id = 'mut-btn-toggle';
    toggleBtn.className = 'mut-btn';
    toggleBtn.title = '翻訳の表示/非表示';
    toggleBtn.style.display = 'none';
    toggleBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>' +
      '<circle cx="12" cy="12" r="3"/></svg>');

    const clearBtn = document.createElement('button');
    clearBtn.id = 'mut-btn-clear';
    clearBtn.className = 'mut-btn';
    clearBtn.title = '翻訳をクリア';
    clearBtn.style.display = 'none';
    clearBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>');

    // 再翻訳モード: ON の間は解説ポップアップを出さず、再翻訳ボタンだけを出す。
    // 通常モードでは解説が優先され、解説表示中は再翻訳ボタンを抑制する
    const modeBtn = document.createElement('button');
    modeBtn.id = 'mut-btn-mode';
    modeBtn.className = 'mut-btn';
    modeBtn.title = '再翻訳モード（解説を出さず再翻訳ボタンを使う）';
    modeBtn.style.display = 'none';
    modeBtn.setAttribute('aria-pressed', 'false');
    modeBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M23 4v6h-6"/><path d="M1 20v-6h6"/>' +
      '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>' +
      '</svg>');

    const debugBtn = document.createElement('button');
    debugBtn.id = 'mut-btn-debug';
    debugBtn.className = 'mut-btn';
    debugBtn.title = 'パネルbboxデバッグ（クリックで表示/非表示）';
    debugBtn.style.display = 'none';
    debugBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<rect x="2" y="2" width="9" height="9"/><rect x="13" y="2" width="9" height="9"/>' +
      '<rect x="2" y="13" width="9" height="9"/><rect x="13" y="13" width="9" height="9"/>' +
      '</svg>');

    // v2 Phase 1: シリーズ検出デバッグ表示
    const seriesIndicator = document.createElement('span');
    seriesIndicator.id = 'mut-series-indicator';
    seriesIndicator.className = 'mut-series-indicator mut-series-indicator--none';
    seriesIndicator.textContent = '📚 検出不可';

    // 折りたたみトグル。ツールバーは右下固定なので、トグルを右端に置くと
    // 開閉してもトグル自体の位置が動かない
    const collapseBtn = document.createElement('button');
    collapseBtn.id = 'mut-btn-collapse';
    collapseBtn.className = 'mut-btn mut-btn-collapse';
    // 初期は展開（翻訳が出た時点で setToolbarCollapsed(true) が畳む）
    collapseBtn.title = 'ツールバーを閉じる';
    collapseBtn.setAttribute('aria-expanded', 'true');
    collapseBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<polyline points="15 18 9 12 15 6"/></svg>');

    toolbar.append(translateBtn, autoBtn, toggleBtn, clearBtn, modeBtn, debugBtn, seriesIndicator, collapseBtn);
    const parent = getUIParent();
    parent.appendChild(toolbar);

    // 先読みプログレスバー（画面下部に固定）
    const bar = document.createElement('div');
    bar.id = 'mut-prefetch-bar';
    bar.className = 'mut-prefetch-bar';
    bar.style.display = 'none';
    const fill = document.createElement('div');
    fill.id = 'mut-prefetch-fill';
    fill.className = 'mut-prefetch-fill';
    bar.appendChild(fill);
    parent.appendChild(bar);

    // 関数参照をそのまま渡すと第1引数に MouseEvent が入り、forceRefresh が常に真になる。
    // その結果、翻訳ボタンからの翻訳はキャッシュを一切使わず毎回 API を呼んでいた。
    // 強制再翻訳は別途 mut-reload-btn（translateCurrentPage(true)）が担当する
    document.getElementById('mut-btn-translate').addEventListener('click', () => translateCurrentPage());
    document.getElementById('mut-btn-auto').addEventListener('click', toggleAutoTranslate);
    document.getElementById('mut-btn-toggle').addEventListener('click', toggleOverlays);
    document.getElementById('mut-btn-clear').addEventListener('click', clearOverlays);
    document.getElementById('mut-btn-mode').addEventListener('click', toggleRetranslateMode);
    document.getElementById('mut-btn-collapse').addEventListener('click', () => {
      setToolbarCollapsed(!toolbar.classList.contains('mut-collapsed'));
    });
    document.getElementById('mut-btn-debug').addEventListener('click', () => {
      if (_debugCanvas) {
        clearPanelDebug();
      } else if (_lastImageDataUrl && _lastTranslations) {
        showPanelDebug(_lastImageDataUrl, _lastTranslations);
      }
    });

    makeDraggable(toolbar);

    // v2 Phase 1: ツールバー出現直後にシリーズ検出を実行（fire-and-forget）
    detectAndUpdateSeriesIndicator();
  }

  // 翻訳を表示している間だけ畳む。読んでいる最中はボタン列が邪魔になるが、
  // 翻訳していない状態では操作できないと困るので開いておく
  function setToolbarCollapsed(collapsed) {
    if (!toolbar) return;
    toolbar.classList.toggle('mut-collapsed', collapsed);
    const btn = document.getElementById('mut-btn-collapse');
    if (btn) {
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.title = collapsed ? 'ツールバーを開く' : 'ツールバーを閉じる';
    }
  }

  function makeDraggable(el) {
    el.addEventListener('mousedown', (e) => {
      if (e.target.closest('.mut-btn')) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const startX = e.clientX, startY = e.clientY;
      const origX = rect.left, origY = rect.top;
      const onMove = (e) => {
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.left = origX + (e.clientX - startX) + 'px';
        el.style.top = origY + (e.clientY - startY) + 'px';
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  function showExtraButtons() {
    document.getElementById('mut-btn-toggle').style.display = '';
    document.getElementById('mut-btn-clear').style.display = '';
    document.getElementById('mut-btn-mode').style.display = '';
    document.getElementById('mut-btn-debug').style.display = '';
  }

  // 再翻訳モードの ON/OFF。ON にした時点で出ている解説は閉じる
  function toggleRetranslateMode() {
    retranslateMode = !retranslateMode;
    const btn = document.getElementById('mut-btn-mode');
    if (btn) {
      btn.classList.toggle('mut-btn-active', retranslateMode);
      btn.setAttribute('aria-pressed', retranslateMode ? 'true' : 'false');
      btn.title = retranslateMode
        ? '再翻訳モード: ON（解説は出ません）'
        : '再翻訳モード（解説を出さず再翻訳ボタンを使う）';
    }
    if (retranslateMode) hideGlossPopup();
    applyRetranslateMode();
  }

  // overlayContainer にモードを反映する。再翻訳ボタン 3 種の表示は
  // content.css の #mut-overlay-container:not(.mut-retranslate-mode) 側で止める。
  // renderOverlays がコンテナを作り直すたびに呼ぶ必要がある
  function applyRetranslateMode() {
    if (!overlayContainer) return;
    overlayContainer.classList.toggle('mut-retranslate-mode', retranslateMode);
  }

  // v2 Phase 1: シリーズインジケーター更新
  function updateSeriesIndicator(info) {
    const el = document.getElementById('mut-series-indicator');
    if (!el) return;
    if (info && info.series) {
      el.className = 'mut-series-indicator';
      const displayName = info.issueNumber != null
        ? `${info.series} #${info.issueNumber}`
        : info.series;
      el.textContent = `📚 ${displayName}`;
      el.title = `source: ${info.source}, confidence: ${info.confidence}`;
    } else {
      el.className = 'mut-series-indicator mut-series-indicator--none';
      el.textContent = '📚 検出不可';
      el.title = '';
    }
  }

  // Marvel Comics アプリ（marvelcomicsapp.com）のビューアは <title> が常に "Viewer | Marvel Comics" で
  // 作品名を含まない（実測 2026-11-28）。そのままだと URL fallback が "viewer" をシリーズにしてしまい、
  // 全作品が 1 つのシリーズ・用語集に混ざる。作品名と号数は画面下部の info 領域にあるので、
  // "Civil War: Unmasked (2026) #1" の形に組み立てて title として渡す。
  // クラス名は CSS Modules のハッシュ付き（SJjxSG_infoTitle）なので、ハッシュ部を避けて末尾の名前で引く。
  // 初期化時の検出はツールバー作成の直後に走り、React の描画前で info 領域がまだ無いことがある
  // （ツールバーが "viewer" 固定になる）。ビューア（/viewer/）に限り最大 5 秒だけ待つ。
  // 翻訳時の再検出では DOM が揃っているので待たずに返る。ビューア以外では待たない。
  async function readMarvelViewerTitle() {
    if (location.hostname !== 'www.marvelcomicsapp.com') return null;
    const maxWaits = location.pathname.startsWith('/viewer/') ? 25 : 0;
    for (let i = 0; ; i++) {
      const name = document.querySelector('[class*="infoTitle"]')?.textContent?.trim();
      if (name) {
        const issue = document.querySelector('[class*="issueNumber"]')?.textContent?.trim();
        return issue ? `${name} ${issue}` : name;
      }
      if (i >= maxWaits) return null;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // v2 Phase 1: 現在ページの DETECT_SERIES をリクエストして seriesInfo / インジケーターを更新
  async function detectAndUpdateSeriesIndicator() {
    const payload = {
      title: (await readMarvelViewerTitle()) || document.title,
      url: location.href,
      h1: document.querySelector('h1')?.textContent?.trim() || null,
      ogTitle: document.querySelector('meta[property="og:title"]')?.content || null,
    };
    try {
      seriesInfo = await chrome.runtime.sendMessage({ type: 'DETECT_SERIES', payload });
      updateSeriesIndicator(seriesInfo);

      // Phase 5: Regex/URL で検出できなければ Nano fallback（後追いでインジケーターを上書き）
      if (!seriesInfo) {
        const nanoResult = await chrome.runtime.sendMessage({ type: 'DETECT_SERIES_NANO', payload });
        if (nanoResult) {
          seriesInfo = nanoResult;
          updateSeriesIndicator(seriesInfo);
        }
      }

      // 設計書 §4.1: 翻訳完了を待たず、シリーズ検出直後に glossary 先読みを開始する（応答は待たない）
      if (seriesInfo && seriesInfo.seriesId) {
        triggerGlossPrefetch(seriesInfo.seriesId, seriesInfo.series);
      }
    } catch {
      seriesInfo = null;
      updateSeriesIndicator(null);
    }
  }

  const LANG_LABELS = { ja: '日本語', en: 'English', ko: '한국어', 'zh-CN': '简体中文', 'zh-TW': '繁體中文' };

  // 設計書 §4.1: 翻訳完了を待たず、シリーズ検出直後に先読みを開始する。
  // ページ読み込み時点では本文が画像なので、対象はシリーズの glossary 登録語全体。
  // glossary は 2 KB 上限のため語数は実質 30 語弱に有界化される。
  async function prefetchGlossDefs(series, targetLang) {
    if (!series || !series.seriesId) return;
    // OFF 中は Wikipedia fetch や生成 API 呼び出しを一切発生させない（既定 false）
    const { glossEnabled = false } = await chrome.storage.local.get('glossEnabled');
    if (!glossEnabled) return;
    // 設計書 §4.1: 先読みの発火条件は「生成エンジンが Nano」。api 固定（品質優先）では
    // 先読みしても使われない Wikipedia fetch が発生するだけなのでここで止める。
    // 'auto' は Nano が実際に使えるか background 側でしか分からないため通す
    // （課金防止そのものは background.js の nanoOnly ゲートが担保する）
    const { glossEngine = 'auto' } = await chrome.storage.local.get('glossEngine');
    if (glossEngine === 'api') return;
    // 先読みは background 側でモデルを温めるだけになった（語の解説は作らない）。
    // 全語ぶんの生成は直列で数十秒かかり、翻訳後の要求をロックの後ろで待たせて
    // いたため（詳細は background.js の PREFETCH_GLOSS_DEFS ハンドラ）。
    // 語ごとの解説は loadGlossDefs が「いまページに出ている語」だけ作る。
    chrome.runtime.sendMessage({
      type: 'PREFETCH_GLOSS_DEFS',
      seriesId: series.seriesId,
      targetLang,
    }).catch(() => { /* 失敗は表示しない */ });
  }

  // 描画済みオーバーレイの訳文を全部つないだもの。
  // どの用語が「いまページに出ているか」を判定するために使う
  function renderedOverlayText() {
    const nodes = document.querySelectorAll('#mut-overlay-container .mut-overlay-text');
    let out = '';
    nodes.forEach((el) => { out += el.textContent || ''; out += '\n'; });
    return out;
  }

  // 翻訳完了後に解説を取り込み、描画済みオーバーレイを後追いで span 化する
  async function loadGlossDefs(series, targetLang) {
    if (!series || !series.seriesId) return;
    const { glossEnabled = false } = await chrome.storage.local.get('glossEnabled');
    if (!glossEnabled) return;

    // 照合には「全シリーズを畳んだ用語集」を使う（background の GET_PAGE_GLOSSARY）。
    // 用語集はシリーズ単位で育つため、別の作品を開くと 0 語から始まり下線がほとんど
    // 出なかった。実測（実ページ 3 枚）で本文の固有名詞 12 個中 4 個しか収録されておらず、
    // うち 3 個は用語集と同じ作品のページのものだった。
    // 取れなければ自シリーズだけで続ける（機能が消えるより狭くても動くほうがよい）
    let langMap = null;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'GET_PAGE_GLOSSARY', seriesId: series.seriesId, targetLang,
      });
      if (res && res.langMap && Object.keys(res.langMap).length > 0) langMap = res.langMap;
    } catch { /* 失敗は表示しない */ }
    if (langMap === null) langMap = (series.glossary && series.glossary[targetLang]) || {};
    // 解説ポップアップは未承認候補（Nano 自動抽出の approved:false）も対象にする。
    // 層B置換（utils/glossary-substitute.js）が approved を要求するのは訳文を書き換えるためで、
    // 解説は誤った語なら background 側の検証ゲートで落ちて何も表示されない。危険度が違う。
    // ※ 層B置換側の approved ゲートは維持すること（訳文汚染を防ぐ唯一の関門）
    //
    // 【課金の上界】この経路は先読みと違い nanoOnly:false で、Nano が使えない環境では
    // 未承認語でも翻訳用 API が呼ばれる（approved がかつて担っていた歯止めが外れる）。
    // 上界は「**全シリーズ**の glossary 登録語の異なり数 × 1 回」（用語集を横断させたため、
    // 以前の「1 シリーズぶん」から広がっている）:
    //   - glossEnabled が既定 false、かつ en.wikipedia.org の権限許可が要る
    //   - Wikipedia 取得と検証ゲートが先で、素材が取れない語は API に到達しない
    //   - 下の buildGlossTermList で 1 回の要求は 30 語に上限化
    //   - 成功も失敗も glossDefs にキャッシュ（失敗は FAILED_TTL_MS=24h の負キャッシュ）
    //     されるため、同じ語で繰り返し課金されない
    // API フォールバックを approved 限定に戻さないこと。Nano 不可環境で自動抽出語の解説が
    // 無言で出なくなり、この機能を導入した動機（承認作業なしに解説を出す）が消える。
    const terms = Object.keys(langMap).filter((k) => {
      const e = langMap[k];
      return e && typeof e.translated === 'string' && e.translated !== '';
    });
    if (terms.length === 0) return;
    // 応答を待つ前に控える。background は生成できた語から GLOSS_DEFS_PARTIAL を
    // 送ってくるので、バッチが返る前に到着する
    currentGlossLangMap = langMap;

    // いまページに出ている語だけ要求する。
    //
    // 用語集は巻をまたいで育つため（実機で 75 語）、全語を投げると出てこない語の
    // 解説まで生成することになる。Nano は内部で直列化しており（実測: 逐次 6 回
    // 5798ms / 並列 6 回 5846ms＝同じ）1 語あたり約 1.9 秒かかるので、これが
    // そのまま下線が出るまでの待ち時間になっていた。
    //
    // 照合は splitByTerms 本体に任せる（findVisibleTerms）。以前は includes で
    // 判定していたが、下線側にカタカナの食い込み防止を入れた時点で両者がずれ、
    // 「要求されるが決して下線にならない語」が生まれる。その語の生成は
    // Wikipedia 取得も API 課金も発生して表示には出ない、丸ごと無駄な支出になる。
    // ここで落とした語は splitByTerms も拾わない＝下線にならないので取りこぼしは無い。
    // 出てこなかった語は次にそのページを開いたときに生成される。
    const pageText = renderedOverlayText();
    let visible;
    if (pageText === '') {
      visible = terms; // オーバーレイ未描画（想定外）なら従来どおり全語
    } else {
      const found = findVisibleTerms(pageText, terms.map((k) => ({ match: langMap[k].translated, key: k })));
      visible = terms.filter((k) => found.has(k));
    }
    if (visible.length === 0) return;

    let response = null;
    try {
      response = await chrome.runtime.sendMessage({
        type: 'GET_GLOSS_DEFS',
        seriesId: series.seriesId,
        seriesName: series.name,
        terms: visible,
        targetLang,
        langLabel: LANG_LABELS[targetLang] || '日本語',
        // 他作品由来の語は、その語を覚えた作品名で Wikipedia を引かせる
        homeNames: Object.fromEntries(
          visible.filter((k) => typeof langMap[k].seriesName === 'string' && langMap[k].seriesName)
            .map((k) => [k, langMap[k].seriesName])
        ),
      });
    } catch {
      return; // 失敗は表示しない（設計書 §10）
    }

    if (!response || !response.defs) return;
    // 置き換えではなくマージする。GLOSS_DEFS_PARTIAL で先に届いたぶんや、
    // 並行して走っている先読みの結果を取りこぼさないため
    currentGlossDefs = { ...currentGlossDefs, ...response.defs };
    currentGlossTerms = buildGlossTermList(currentGlossDefs, langMap);
    applyGlossToRenderedOverlays();
  }

  // DETECT_SERIES / DETECT_SERIES_NANO の応答には glossary が含まれないため、
  // GET_SERIES で取り直してから prefetchGlossDefs に渡す
  async function triggerGlossPrefetch(seriesId, seriesName) {
    try {
      const { targetLang = 'ja' } = await chrome.storage.local.get('targetLang');
      const series = await chrome.runtime.sendMessage({ type: 'GET_SERIES', payload: { seriesId } });
      if (!series) return;
      // prefetchGlossDefs は非同期になったが（glossEnabled 判定のため）、
      // ここで await して例外を上の try/catch に集約する（未処理rejection防止）
      await prefetchGlossDefs({ seriesId, name: seriesName, glossary: series.glossary }, targetLang);
    } catch { /* 失敗は表示しない */ }
  }

  // RECORD_SERIES_TRANSLATION 後の最新 glossary を GET_SERIES で取り直してから loadGlossDefs に渡す
  async function triggerGlossLoad(seriesId, seriesName) {
    try {
      const { targetLang = 'ja' } = await chrome.storage.local.get('targetLang');
      const series = await chrome.runtime.sendMessage({ type: 'GET_SERIES', payload: { seriesId } });
      if (!series) return;
      await loadGlossDefs({ seriesId, name: seriesName, glossary: series.glossary }, targetLang);
    } catch { /* 失敗は表示しない */ }
  }

  // ============================================================
  // コミック画像の検出（カテゴリー優先度 × カテゴリー内最大面積選択）
  // 優先度: Blob URL img（Kindle等）> SVG image（Marvel等）> 通常img > canvas
  // ============================================================
  function findLargestVisibleImage() {
    const minArea = Math.max(200 * 200, window.innerWidth * window.innerHeight * 0.1);

    function bestInGroup(els, type) {
      let best = null;
      let maxArea = 0;
      for (const el of els) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 200 || rect.height < 200) continue;
        // ビューポート外（Kindleの前ページ・次ページ）を除外
        if (rect.left < 0 || rect.left >= window.innerWidth) continue;
        if (rect.top < -rect.height || rect.top >= window.innerHeight) continue;
        const area = rect.width * rect.height;
        // ビューポートの10%未満の要素（バナー等）を除外
        if (area < minArea) continue;
        if (area > maxArea) {
          maxArea = area;
          best = { type, element: el };
        }
      }
      return best;
    }

    const groups = [
      { type: 'img',    els: [...document.querySelectorAll('img')].filter(el => el.src && el.src.startsWith('blob:')) },
      { type: 'svg',    els: [...document.querySelectorAll('svg image')] },
      { type: 'img',    els: [...document.querySelectorAll('img')].filter(el => el.src && !el.src.startsWith('blob:')) },
      { type: 'canvas', els: [...document.querySelectorAll('canvas')] },
    ];

    for (const { type, els } of groups) {
      const result = bestInGroup(els, type);
      if (result) return result;
    }

    return null;
  }

  // ============================================================
  // 画像キャプチャ
  // ============================================================

  // 送信する画像の形式。**WebP にしないこと。**
  //
  // Ollama のローカルモデル（llama.cpp 経路）は WebP をデコードできず、翻訳が
  // HTTP 400 で失敗する。実測（Ollama 0.32.13 / qwen3.6:35b-a3b、同一画像で 3/3）:
  //   {"error":{"code":400,"message":"Failed to load image or audio file"}}
  //   server.log: mtmd_helper_bitmap_init_from_buf: failed to decode buffer
  //
  // これまで表面化していなかったのは、別オリジンの画像だと canvas が汚染されて
  // SecurityError で catch に落ち、image.js の URL フェッチ（JPEG 0.92）へ
  // フォールバックしていたから。同一オリジンで画像を配信するサイトでは
  // この経路が生き、Ollama では翻訳できない状態だった。
  //
  // JPEG は全プロバイダが受け付ける。品質は image.js の変換と揃える。
  // WebP 0.65 より高品質なので OCR には有利で、base64 は約 2.5 倍になる。
  const CAPTURE_MIME = 'image/jpeg';
  const CAPTURE_QUALITY = 0.92;

  // 送信する画像の長辺の上限。**プロバイダで出し分ける。**
  //
  // クラウド API はトークン課金で、画素数にほぼ比例して費用が増える
  // （Claude は概ね w×h/750 トークン）。一方 Ollama はローカル実行で課金が無く、
  // 実測でもプリフィルは 0.1 秒のまま変わらなかった（qwen3.6:35b-a3b、
  // 1024→2048 で画像トークン 1127→3239、プリフィルはどちらも 0.1 秒。
  // 所要時間は出力トークン数で決まるデコード側が支配的）。
  //
  // 一方で 1024 への縮小は OCR 精度を実際に落としている。実測（2514×1920 の
  // コミックページ・実在キーワード 8 語）: qwen3.6 は 1024px で 6/8、原寸で 8/8。
  //
  // ローカル側の上限 2048 はモデルの設定から決めた。Ollama のログに
  // `image_max_pixels: 4194304`（＝2048×2048 相当）とあり、それ以上送っても
  // モデル側で縮小されるだけで無駄になる。縦長のコミック 1 ページなら
  // 長辺 2048 で約 2.9 Mpx となり、この上限に収まる。
  const MAX_DIM_CLOUD = 1024;
  const MAX_DIM_LOCAL = 2048;
  // captureComic が設定から解決して入れる。既定は安全側（クラウド相当）に倒す
  let captureMaxDim = MAX_DIM_CLOUD;

  async function captureSvgImage(info, preprocess = false) {
    const imageEl = info.element;

    // まずCanvasで既レンダリング済み画像をキャプチャ（URLトークン失効でも動作する）
    try {
      const bitmap = await createImageBitmap(imageEl);
      let w = bitmap.width, h = bitmap.height;
      if (w > captureMaxDim || h > captureMaxDim) {
        const scale = Math.min(captureMaxDim / w, captureMaxDim / h);
        w = Math.round(w * scale);
        h = Math.round(h * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (preprocess) ctx.filter = 'contrast(1.4) brightness(1.05)';
      ctx.drawImage(bitmap, 0, 0, w, h);
      ctx.filter = 'none';
      bitmap.close();
      return canvas.toDataURL(CAPTURE_MIME, CAPTURE_QUALITY);
    } catch {
      // SecurityError (CORS) 等 → URLフェッチにフォールバック
    }

    // URLからフェッチ（フォールバック）
    const imageUrl = imageEl.getAttribute('xlink:href') || imageEl.getAttribute('href');
    if (!imageUrl) throw new Error('コミック画像のURLが取得できません');

    const response = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE', url: imageUrl });
    if (response.error) {
      if (response.error.includes('401') || response.error.includes('403') || response.error.includes('認証')) {
        throw new Error('画像の認証が切れています。ページを更新（F5）してから再度お試しください。');
      }
      throw new Error(response.error);
    }
    return response.imageData;
  }

  function captureRasterElement(element, preprocess = false) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const srcW = element instanceof HTMLCanvasElement ? element.width : (element.naturalWidth || element.width);
    const srcH = element instanceof HTMLCanvasElement ? element.height : (element.naturalHeight || element.height);
    if (srcW === 0 || srcH === 0) {
      throw new Error('画像サイズが取得できません。画像のロードが完了していない可能性があります。');
    }

    let w = srcW, h = srcH;
    if (w > captureMaxDim || h > captureMaxDim) {
      const scale = Math.min(captureMaxDim / w, captureMaxDim / h);
      w = Math.round(w * scale);
      h = Math.round(h * scale);
    }

    canvas.width = w;
    canvas.height = h;
    try {
      if (preprocess) ctx.filter = 'contrast(1.4) brightness(1.05)';
      ctx.drawImage(element, 0, 0, w, h);
      ctx.filter = 'none';
      return canvas.toDataURL(CAPTURE_MIME, CAPTURE_QUALITY);
    } catch (err) {
      if (err.name === 'SecurityError') throw err;
      throw new Error(`画像の変換に失敗しました: ${err.message}`);
    }
  }

  async function captureComic(info) {
    const { imagePreprocess = true, apiProvider = 'gemini' } =
      await chrome.storage.local.get({ imagePreprocess: true, apiProvider: 'gemini' });
    // Ollama はローカル実行で課金が無いので解像度を上げる。クラウドは従来どおり
    captureMaxDim = apiProvider === 'ollama' ? MAX_DIM_LOCAL : MAX_DIM_CLOUD;
    if (info.type === 'svg') return { imageData: await captureSvgImage(info, imagePreprocess), capturedRect: null };
    try {
      return { imageData: captureRasterElement(info.element, imagePreprocess), capturedRect: null };
    } catch (err) {
      // SecurityError (CORS) → ビューポートキャプチャ + 要素領域クロップにフォールバック
      if (err.name !== 'SecurityError') throw err;
      // img 要素かつ https URL の場合は background.js の fetch を優先する（CDNサブドメイン対応）
      const imgUrl = info.element.tagName === 'IMG'
        ? (info.element.currentSrc || info.element.src || '')
        : '';
      if (imgUrl.startsWith('https://')) {
        const fetchRes = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE', url: imgUrl });
        if (!fetchRes.error) return { imageData: fetchRes.imageData, capturedRect: null };
      }
      const rect = info.element.getBoundingClientRect();
      // CAPTURE_REGION はビューポートにクリップされた範囲のみ取得するため、
      // capturedRect にクロップ情報を記録してオーバーレイ位置合わせに使用する
      const capturedOffsetY = Math.max(0, -rect.top);
      const visibleTop = Math.max(0, rect.top);
      const capturedHeight = Math.min(rect.top + rect.height, window.innerHeight) - visibleTop;
      const response = await chrome.runtime.sendMessage({
        type: 'CAPTURE_REGION',
        elementRect: {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          dpr: window.devicePixelRatio || 1,
        },
      });
      if (response.error) {
        // 権限不足の場合はポップアップへの誘導メッセージを表示
        if (response.error.includes('all_urls') || response.error.includes('activeTab')) {
          throw new Error('スクリーンキャプチャ権限が必要です。拡張機能アイコンをクリックして「スクリーンキャプチャ権限を追加」ボタンを押してください。');
        }
        throw new Error(response.error);
      }
      return {
        imageData: response.imageData,
        capturedRect: { offsetY: capturedOffsetY, height: capturedHeight },
      };
    }
  }

  function getOverlayTarget(info) {
    return info.element;
  }

  // ============================================================
  // 翻訳メイン処理
  // ============================================================
  async function translateCurrentPage(forceRefresh = false) {
    if (isTranslating) return;

    const comicInfo = findLargestVisibleImage();
    if (!comicInfo) {
      showNotification('コミック画像が見つかりません', 'error');
      return;
    }

    // v2 Phase 1: 翻訳時にも最新の document.title で再検出（SPA でタイトルが変わる場合に追随）
    await detectAndUpdateSeriesIndicator();

    isTranslating = true;
    const btn = document.getElementById('mut-btn-translate');
    btn.classList.add('loading');
    btn.querySelector('svg').style.display = 'none';

    // 翻訳中プログレスバー（赤）を表示
    const bar = document.getElementById('mut-prefetch-bar');
    const fill = document.getElementById('mut-prefetch-fill');
    if (bar && fill) {
      fill.style.background = '#ffd700';
      fill.style.width = '0%';
      bar.style.display = '';
      bar.style.opacity = '';
      bar.classList.add('mut-prefetch-active');
    }

    try {
      showNotification('画像をキャプチャ中...', 'info');
      if (fill) fill.style.width = '30%';
      const { imageData, capturedRect } = await captureComic(comicInfo);

      let imageUrl = null;
      if (comicInfo.type === 'svg' && comicInfo.element) {
        imageUrl = comicInfo.element.getAttribute('xlink:href') || comicInfo.element.getAttribute('href');
      } else if (comicInfo.type === 'img' && comicInfo.element) {
        imageUrl = comicInfo.element.src || null;
      }

      // Gemini Vision でOCR＋翻訳を一括処理
      showNotification('テキストを認識・翻訳中...', 'info');
      if (fill) fill.style.width = '60%';
      const response = await translateImage(imageData, imageUrl, forceRefresh);

      if (!response || response.error) {
        showNotification(response?.error || '翻訳応答がありません', 'error');
        return;
      }

      if (!response.translations || !Array.isArray(response.translations) || response.translations.length === 0) {
        showNotification('翻訳結果がありません', 'warn');
        return;
      }

      if (fill) fill.style.width = '90%';
      await sampleBubbleColors(imageData, response.translations).catch(() => {});
      // フェーズ1: デバッグ用に最終翻訳状態を保存
      _lastImageDataUrl = imageData;
      _lastTranslations = response.translations;
      _lastPanelGroups = null;
      clearPanelDebug();
      const adjustments = imageUrl ? await loadAdjustments(imageUrl) : {};
      const onAdjusted = imageUrl ? (idx, style) => saveAdjustment(imageUrl, idx, style) : null;
      renderOverlays(getOverlayTarget(comicInfo), response.translations, adjustments, onAdjusted, capturedRect);
      showExtraButtons();
      // パネルのグルーピングは bbox デバッグ表示（showPanelDebug）で使うため残す。
      // パネル単位の再翻訳ボタンは廃止し、再翻訳は吹き出し単位に一本化した
      computePanelGroups(imageData, response.translations).then(pg => {
        _lastPanelGroups = pg;
      }).catch((err) => { console.debug('[doug] パネル分割に失敗（bbox デバッグ表示のみに影響）:', err); });

      // v2 Phase 2A: 翻訳成功時にシリーズを記録（seriesInfo が検出済みの場合のみ）
      if (seriesInfo && seriesInfo.seriesId) {
        chrome.runtime.sendMessage({
          type: 'RECORD_SERIES_TRANSLATION',
          payload: {
            seriesId: seriesInfo.seriesId,
            name: seriesInfo.series,
            detectionSource: seriesInfo.source,
            url: location.href,
            glossaryHits: (response && response.glossaryHits) ? response.glossaryHits : 0,
            // Phase 4: 翻訳ペア（生データ）を付与してペアバッファリングに使用
            pairs: (response && Array.isArray(response.pairs)) ? response.pairs : [],
          },
        }).then((rec) => {
          // 解説 → 用語抽出 の順に流す。Nano は内部で直列化しているため両者は同じ
          // 資源を奪い合い、抽出が先に走ると（コールドスタート時 16〜19 秒）その間
          // ずっと下線が出ない。下線に直結する解説を先に通す。
          // 抽出が次のページまで遅れても実害は無い（recentPairs は最大 50 件保持）
          const due = !!(rec && rec.extractionDue);
          return triggerGlossLoad(seriesInfo.seriesId, seriesInfo.series)
            .catch(() => { /* 解説の失敗で抽出まで止めない */ })
            .then(() => {
              if (!due) return;
              return chrome.runtime.sendMessage({
                type: 'RUN_EXTRACTION',
                payload: { seriesId: seriesInfo.seriesId, seriesName: seriesInfo.series },
              });
            });
        }).catch(() => { /* 記録失敗は翻訳結果に影響させない */ });
      }

      const message = response.fromCache
        ? `${response.translations.length}件のテキストを表示しました（キャッシュ）`
        : `${response.translations.length}件のテキストを翻訳しました`;
      showNotification(message, 'success');
      // 翻訳が出たらツールバーを畳む（失敗時は操作できるよう開いたまま）
      setToolbarCollapsed(true);
      // 翻訳・表示完了後に先読みをトリガー（現在ページのAPI処理が終わってから）
      triggerPrefetch(imageUrl);
    } catch (err) {
      showNotification('翻訳に失敗: ' + err.message, 'error');
    } finally {
      isTranslating = false;
      btn.classList.remove('loading');
      btn.querySelector('svg').style.display = '';
      // プログレスバー完了→フェードアウト→色をリセット
      if (bar && fill) {
        fill.style.width = '100%';
        bar.classList.remove('mut-prefetch-active');
        setTimeout(() => {
          bar.style.opacity = '0';
          setTimeout(() => {
            bar.style.display = 'none';
            bar.style.opacity = '';
            fill.style.width = '0%';
            fill.style.background = '';
          }, 400);
        }, 800);
      }
    }
  }

  // ============================================================
  // 先読み翻訳
  // ============================================================
  // PerformanceObserverでコミック画像URLを増分収集
  const comicPageUrls = new Map(); // pathname → full URL

  // 同じパスに縮小版 URL（?type=… など）と原寸 URL が両方見えるサイトがある。
  // 先に見えた縮小版を先読みすると、読み取りが崩れた訳が原寸ページのキャッシュに入るため、
  // パラメータ数が少ない方を残す（utils/image-variant.js のコピー。変更時は同期すること）
  function queryParamCount(url) {
    try {
      return [...new URL(url).searchParams.keys()].length;
    } catch {
      const q = String(url).split('#')[0].split('?')[1];
      return q ? q.split('&').filter(Boolean).length : 0;
    }
  }

  function pickPreferredPageUrl(existing, candidate) {
    if (!existing) return candidate;
    return queryParamCount(candidate) < queryParamCount(existing) ? candidate : existing;
  }

  const perfObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const url = entry.name;
      // Blob URLはキャッシュキーに使えないためスキップ
      if (url.startsWith('blob:')) continue;
      // 画像系の拡張子のみ収集
      if (!/\.(jpg|jpeg|png|webp)(\?|$)/i.test(url)) continue;
      if (url.includes('/thumbnails/')) continue;
      let p;
      try { p = new URL(url).pathname; } catch { p = url.split('?')[0]; }
      comicPageUrls.set(p, pickPreferredPageUrl(comicPageUrls.get(p), url));
    }
  });
  perfObserver.observe({ type: 'resource', buffered: true });
  trackObserver(perfObserver);

  function getComicPageUrls() {
    return Array.from(comicPageUrls.values());
  }

  let lastQueueKey = '';  // 前回送信したキューのキー（重複送信防止）

  // セーフモード先読み用：viewport右外にある最も近いBlob URL imgを返す（count枚）
  // Kindleはスライダー方式（前ページ=left外、現在=center、次ページ=right外）のため
  // DOM順ではなく位置ベースで次ページを特定する
  function findNextBlobImages(count) {
    const vw = window.innerWidth;
    return [...document.querySelectorAll('img')]
      .filter(img => img.src && img.src.startsWith('blob:') && img.complete)
      .map(img => ({ img, left: img.getBoundingClientRect().left }))
      .filter(({ left }) => left >= vw)
      .sort((a, b) => a.left - b.left)
      .slice(0, count)
      .map(({ img }) => img);
  }

  let safeModePreloadTimer = null;

  async function scheduleSafeModeNextPage() {
    clearTimeout(safeModePreloadTimer);
    // prefetch設定を確認（デフォルトOFF）
    const { prefetch } = await chrome.storage.local.get({ prefetch: false });
    if (!prefetch) return;
    safeModePreloadTimer = setTimeout(async () => {
      try {
        const nextImgs = findNextBlobImages(2);
        if (nextImgs.length === 0) return;
        for (const img of nextImgs) {
          // Canvas変換してBase64取得（Blob URLはCORS制限なし）
          const imageData = captureRasterElement(img);
          // background.jsに送信（内部でキャッシュチェック・session保存）
          const port = chrome.runtime.connect({ name: 'translate' });
          port.postMessage({ type: 'TRANSLATE_IMAGE', imageData, imageUrl: img.src, seriesId: seriesInfo && seriesInfo.seriesId ? seriesInfo.seriesId : null });
          port.onMessage.addListener(() => { port.disconnect(); });
          port.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
        }
      } catch(e) {
        console.error('[doug] safeMode prefetch エラー:', e.message);
      }
    }, 2000); // 2秒ディレイ（先読み：APIへの追加アクセスなし、Gemini RPMも安全圏）
  }

  function triggerPrefetch(currentImageUrl) {
    try {
      // Blob URL（Kindle等）はセーフモード先読みフローへ
      if (currentImageUrl && currentImageUrl.startsWith('blob:')) {
        scheduleSafeModeNextPage();
        return;
      }

      const allPages = getComicPageUrls();
      if (allPages.length === 0) return;

      // URLからファイル名部分を抽出（トークンを除去して比較）
      const getFilename = (url) => {
        try { return new URL(url).pathname.split('/').pop(); }
        catch { return url.split('/').pop().split('?')[0]; }
      };

      // 現在のページのindexを特定
      let currentIndex = -1;
      const currentFile = currentImageUrl ? getFilename(currentImageUrl) : null;
      if (currentFile) {
        currentIndex = allPages.findIndex(url => getFilename(url) === currentFile);
      }
      if (currentIndex === -1) return;

      // 優先度付きキュー: 現在ページ → 次2（最大3ページ）
      const queueUrls = [];
      const addIfValid = (idx) => {
        if (idx >= 0 && idx < allPages.length) {
          queueUrls.push(allPages[idx]);
        }
      };

      // 1. 現在ページ
      addIfValid(currentIndex);
      // 2. 次ページ × 2
      for (let i = 1; i <= 2; i++) addIfValid(currentIndex + i);

      if (queueUrls.length === 0) return;

      // 前回と同じキューなら送信スキップ（ファイル名ベースで比較）
      const queueKey = queueUrls.map(u => getFilename(u)).join(',');
      if (queueKey === lastQueueKey) return;
      lastQueueKey = queueKey;

      chrome.runtime.sendMessage({
        type: 'PRELOAD_QUEUE',
        imageUrls: queueUrls,
      }).catch(() => {});
    } catch {
      // 先読みトリガーの失敗は無視
    }
  }

  // ============================================================
  // 吹き出し位置・サイズ調整値の保存・復元
  // ============================================================
  async function getAdjKey(imageUrl) {
    if (!imageUrl) return null;
    let normalized;
    try { const u = new URL(imageUrl); normalized = u.origin + u.pathname; }
    catch { normalized = imageUrl.split('?')[0]; }
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
    const hex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `adj:${hex.substring(0, 32)}`;
  }

  async function loadAdjustments(imageUrl) {
    try {
      const key = await getAdjKey(imageUrl);
      if (!key) return {};
      const result = await chrome.storage.local.get(key);
      return result[key] || {};
    } catch { return {}; }
  }

  async function saveAdjustment(imageUrl, index, style) {
    try {
      const key = await getAdjKey(imageUrl);
      if (!key) return;
      const result = await chrome.storage.local.get(key);
      const adjs = result[key] || {};
      adjs[index] = style;
      await chrome.storage.local.set({ [key]: adjs });
    } catch { /* context invalidated 等は無視 */ }
  }

  // ============================================================
  // オーバーレイ描画
  // ============================================================
  // LLM が返す CSS 値から url() を除去してネットワーク要求を防ぐ
  function sanitizeCssValue(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    // HEXカラー（3桁または6桁のみ）
    if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(v)) return v;
    // rgb() / rgba()
    if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*[\d.]+)?\s*\)$/.test(v)) return v;
    // linear-gradient()（方向・HEX・rgb()/rgba()・named color・% のみ許可するホワイトリスト方式）
    if (/^linear-gradient\(\s*(?:to\s+(?:top|bottom|left|right|(?:top|bottom)\s+(?:left|right))|\d+(?:\.\d+)?deg)\s*(?:,\s*(?:#[0-9a-fA-F]{3,6}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*[\d.]+)?\s*\)|transparent|white|black)(?:\s+\d+%)?\s*)+\)$/i.test(v)) return v;
    // 安全な名前付き色
    if (/^(transparent|white|black|none)$/.test(v)) return v;
    return null;
  }

  // 背景色(CSS値)から少し暗くしたボーダー色を生成
  // 背景色から適切なテキスト色（白 or 黒）を返す
  // HEX文字列（3桁・6桁・8桁）を6桁HEXに正規化して返す。不正な場合は null
  function normalizeHex(hex) {
    if (hex.length === 4) {
      return '#' + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
    }
    if (hex.length === 7) return hex;
    if (hex.length === 9) return hex.slice(0, 7); // アルファを除去
    return null;
  }

  function getContrastColor(cssValue) {
    const match = cssValue.match(/#[0-9a-fA-F]{3,8}/);
    if (!match) return null;
    const hex6 = normalizeHex(match[0]);
    if (!hex6) return null;
    const r = parseInt(hex6.slice(1, 3), 16);
    const g = parseInt(hex6.slice(3, 5), 16);
    const b = parseInt(hex6.slice(5, 7), 16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
    // WCAG相対輝度（0.299/0.587/0.114 近似）
    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    return luminance < 128 ? 'white' : 'black';
  }

  // 枠線を検出できなかったときの代替色。背景から輝度を離して境界を見せる。
  // 一律に暗くすると黒地キャプションでは背景と同化して枠線が消えるため、
  // 暗い背景では逆に明るくする
  function darkenColor(cssValue) {
    // linear-gradient の場合、最初のHEXを抽出
    const match = cssValue.match(/#[0-9a-fA-F]{3,8}/);
    if (!match) return null;
    const hex6 = normalizeHex(match[0]);
    if (!hex6) return null;
    const r = parseInt(hex6.slice(1, 3), 16);
    const g = parseInt(hex6.slice(3, 5), 16);
    const b = parseInt(hex6.slice(5, 7), 16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
    const isDark = 0.299 * r + 0.587 * g + 0.114 * b < 128;
    // 明るい背景は 30% 暗く、暗い背景は白へ 35% 寄せる
    const d = (v) => Math.round(isDark ? v + (255 - v) * 0.35 : v * 0.7).toString(16).padStart(2, '0');
    return `#${d(r)}${d(g)}${d(b)}`;
  }

  // 0-255 の数値を 2桁 hex 文字列に変換
  function toHex(n) { return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'); }

  // 明るい側 / 暗い側のどちらか一方だけを見て最頻色を返す（{ hex, n } or null）。
  //
  // 量子化を 16 階調（>> 4）にしているのは、色を拾う元が翻訳送信用の WebP 品質 0.65 だから。
  // 非可逆圧縮で単色の塗りが数百の色ビンに散り、64 階調（>> 2）では最頻シェアが 20% を割って
  // null に落ちていた（実測: 黄色 15.8% / 344 ビン、ピンク 18.3%）。
  // ビンは分類にしか使わず、返す色はビン内の平均なので、粗くしても精度は落ちない
  // （実測: 実際の塗りとの差は最大 R1 G3 B1）。
  function dominantColor(data, w, h, wantDark) {
    const hist = {};
    let count = 0;
    const STEP = 2;
    for (let ly = 0; ly < h; ly += STEP) {
      for (let lx = 0; lx < w; lx += STEP) {
        const idx = (ly * w + lx) * 4;
        if (data[idx + 3] < 10) continue;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        if ((0.299 * r + 0.587 * g + 0.114 * b < 40) !== wantDark) continue;
        const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        if (!hist[key]) hist[key] = { rSum: 0, gSum: 0, bSum: 0, count: 0 };
        hist[key].rSum += r; hist[key].gSum += g; hist[key].bSum += b;
        hist[key].count++;
        count++;
      }
    }
    if (count < 5) return null;
    const best = Object.values(hist).reduce((a, b) => a.count >= b.count ? a : b);
    if (best.count / count < 0.20) return null;
    return {
      hex: `#${toHex(best.rSum / best.count)}${toHex(best.gSum / best.count)}${toHex(best.bSum / best.count)}`,
      n: best.count,
    };
  }

  // テキスト bbox 内側から吹き出しの塗り色を取得（hex 文字列 or null）
  //
  // 「暗いピクセルは文字だから捨てる」という前提を置くと、黒地キャプションでは塗りごと
  // 消えて白い文字のほうを塗りと誤認する（実測: #121218 の吹き出しに対し #f6f5fa を返す）。
  // 明暗どちらが塗りかは決め打ちせず、面積が広いほうを塗りとみなす。
  // 文字が bbox の 6 割超を占める極端な吹き出しでは文字色を拾うが、実際のレタリングの
  // インク比率は 15〜35% 程度で、黒地キャプションが常に外れる現状より実害が小さい。
  function sampleBackground(ctx, x1, y1, x2, y2) {
    const w = x2 - x1;
    const h = y2 - y1;
    if (!(w >= 1) || !(h >= 1)) return null;
    const data = ctx.getImageData(x1, y1, w, h).data;
    const lit = dominantColor(data, w, h, false);
    const dark = dominantColor(data, w, h, true);
    if (!lit) return dark ? dark.hex : null;
    if (!dark) return lit.hex;
    return (lit.n >= dark.n ? lit : dark).hex;
  }

  // 拡張 bbox（ex1/ey1/ex2/ey2）の外縁から枠線色を取得
  // 吹き出しの枠線は拡張領域の外縁付近に位置するため、内縁ではなく外縁をスキャンする
  function sampleBorder(ctx, ex1, ey1, ex2, ey2, bgHex) {
    const bgR = parseInt(bgHex.slice(1, 3), 16);
    const bgG = parseInt(bgHex.slice(3, 5), 16);
    const bgB = parseInt(bgHex.slice(5, 7), 16);
    const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
    const SCAN = 3;
    const ew = ex2 - ex1;
    const eh = ey2 - ey1;
    if (!(ew >= 1) || !(eh >= 1)) return null;  // NaN も排除
    // 拡張領域を一括取得（sampleBackground と同領域なのでキャッシュ効果あり）
    const data = ctx.getImageData(ex1, ey1, ew, eh).data;
    const candidates = [];
    const STEP = 4;
    // 上下辺（各 SCAN 行）
    for (let lx = 0; lx < ew; lx += STEP) {
      for (let dy = 0; dy < Math.min(SCAN, eh); dy++) {
        for (const ly of [dy, eh - 1 - dy]) {
          if (ly < 0) continue;
          const idx = (ly * ew + lx) * 4;
          if (data[idx + 3] < 10) continue;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          if (Math.abs(lum - bgLum) > 40) candidates.push({ r: data[idx], g: data[idx + 1], b: data[idx + 2], lum });
        }
      }
    }
    // 左右辺（各 SCAN 列）
    for (let ly = SCAN; ly < eh - SCAN; ly += STEP) {
      for (let dx = 0; dx < Math.min(SCAN, ew); dx++) {
        for (const lx of [dx, ew - 1 - dx]) {
          if (lx < 0) continue;
          const idx = (ly * ew + lx) * 4;
          if (data[idx + 3] < 10) continue;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          if (Math.abs(lum - bgLum) > 40) candidates.push({ r: data[idx], g: data[idx + 1], b: data[idx + 2], lum });
        }
      }
    }
    if (candidates.length < 3) return null;
    // 枠線は背景から輝度が離れた側にある。明るい吹き出しなら暗い枠線、黒地キャプション
    // なら明るい枠線。常に暗い側を採ると、黒地では「背景より明るい候補のうち最も暗い色」
    // を枠線にしてしまい、黒い吹き出しに白っぽい枠が付く
    candidates.sort((a, b) => bgLum < 128 ? b.lum - a.lum : a.lum - b.lum);
    const picked = candidates.slice(0, Math.ceil(candidates.length / 3));
    const n = picked.length;
    const avg = picked.reduce((acc, c) => ({ r: acc.r + c.r, g: acc.g + c.g, b: acc.b + c.b }), { r: 0, g: 0, b: 0 });
    return `#${toHex(avg.r / n)}${toHex(avg.g / n)}${toHex(avg.b / n)}`;
  }

  // imageDataUrl の Canvas から各 item の bbox ピクセルをサンプリングして
  // item.background / item.border を付与する
  async function sampleBubbleColors(imageDataUrl, items) {
    if (!imageDataUrl || !items || items.length === 0) return;
    let img;
    try {
      img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = imageDataUrl;
      });
    } catch { return; }

    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const W = canvas.width;
    const H = canvas.height;

    try {
      for (const item of items) {
        if (!item.bbox || item.type === 'sfx') continue;
        // bbox は % 単位（0–100）→ ピクセル座標に変換
        const x1 = Math.round((item.bbox.left / 100) * W);
        const y1 = Math.round((item.bbox.top / 100) * H);
        const x2 = Math.round(((item.bbox.left + item.bbox.width) / 100) * W);
        const y2 = Math.round(((item.bbox.top + item.bbox.height) / 100) * H);
        // NaN や無効座標（bbox プロパティが欠落している場合）はスキップ
        if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2) || x2 <= x1 || y2 <= y1) continue;

        const bg = sampleBackground(ctx, x1, y1, x2, y2);
        if (bg) {
          item.background = bg;
          // 枠線スキャン用に bbox を 20% 拡張した領域を計算
          const padX = Math.max(3, Math.round((x2 - x1) * 0.20));
          const padY = Math.max(3, Math.round((y2 - y1) * 0.20));
          const ex1 = Math.max(0, x1 - padX);
          const ey1 = Math.max(0, y1 - padY);
          const ex2 = Math.min(W, x2 + padX);
          const ey2 = Math.min(H, y2 + padY);
          item.border = sampleBorder(ctx, ex1, ey1, ex2, ey2, bg) || darkenColor(bg) || undefined;
        }
      }
    } catch { /* サンプリング失敗時も翻訳表示は継続 */ }
  }

  // ============================================================
  // Flood Fill — パネルbbox推定（フェーズ1）
  // ============================================================

  // Flood Fill起点（seed）を決定する
  // data: ImageData.data（Uint8ClampedArray）, W/H: 画像サイズ
  // bboxPx: { x1, y1, x2, y2 } 吹き出しピクセル座標
  // 返値: { seedX, seedY, seedColor: {r,g,b} } または null
  function findFloodSeed(data, W, H, bboxPx) {
    const { x1, y1, x2, y2 } = bboxPx;
    const cx = Math.round((x1 + x2) / 2);
    const cy = Math.round((y1 + y2) / 2);
    const half = Math.floor(SEED_SAMPLE_SIZE / 2); // 2

    const sx = Math.max(0, cx - half);
    const sy = Math.max(0, cy - half);
    const ex = Math.min(W - 1, cx + half);
    const ey = Math.min(H - 1, cy + half);

    const pixels = [];
    for (let py = sy; py <= ey; py++) {
      for (let px = sx; px <= ex; px++) {
        const idx = (py * W + px) * 4;
        if (data[idx + 3] < 10) continue;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        pixels.push({ px, py, r, g, b, lum });
      }
    }
    if (pixels.length === 0) return null;

    // 輝度上位50%を候補として絞り込む
    pixels.sort((a, b) => b.lum - a.lum);
    const candidates = pixels.slice(0, Math.max(1, Math.ceil(pixels.length * 0.5)));

    // Medoid: 全候補とのマンハッタン距離合計が最小のピクセルの色を内部色とする（O(n²)、n≤25固定）
    let medoidColor = candidates[0];
    let minTotalDist = Infinity;
    for (const a of candidates) {
      let dist = 0;
      for (const b of candidates) {
        dist += Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
      }
      if (dist < minTotalDist) { minTotalDist = dist; medoidColor = a; }
    }

    // Medoid色に最も近く、輝度 >= 40（濃いグレー・カラーテキストも除外）ピクセルをseedとする
    let bestDist = Infinity;
    let seed = null;
    for (const p of candidates) {
      if (p.lum < 40) continue;
      const d = Math.abs(p.r - medoidColor.r) + Math.abs(p.g - medoidColor.g) + Math.abs(p.b - medoidColor.b);
      if (d < bestDist) { bestDist = d; seed = p; }
    }
    // 候補内になければ全ピクセルから次点を探す
    if (!seed) {
      for (const p of pixels.slice(candidates.length)) {
        if (p.lum >= 40) { seed = p; break; }
      }
    }
    if (!seed) return null;

    return { seedX: seed.px, seedY: seed.py, seedColor: { r: seed.r, g: seed.g, b: seed.b } };
  }

  // イテレーティブBFSでFlood Fillを実行しパネルbboxを推定する
  // data: ImageData.data, W/H: 画像サイズ, seedX/Y: 起点座標
  // seedColor: {r,g,b}, bubbleBboxPx: {x1,y1,x2,y2} 吹き出しのピクセルbbox（上限計算用）
  // colorThreshold: 色距離停止閾値（省略時は FLOOD_COLOR_THRESHOLD、caption は低値を渡す）
  // 返値: { x1, y1, x2, y2 } ピクセル座標
  function floodFillPanel(data, W, H, seedX, seedY, seedColor, bubbleBboxPx, colorThreshold = FLOOD_COLOR_THRESHOLD) {
    const { r: r0, g: g0, b: b0 } = seedColor;
    const pageArea = W * H;
    const bubbleArea = Math.max(
      (bubbleBboxPx.x2 - bubbleBboxPx.x1) * (bubbleBboxPx.y2 - bubbleBboxPx.y1),
      1
    );
    const maxFillPixels = Math.min(bubbleArea * FILL_AREA_RATIO, pageArea * PAGE_AREA_MAX_RATIO);
    const queueSize = Math.min(Math.ceil(pageArea * 0.5), pageArea);

    const visited = new Uint8Array(W * H);
    // TypedArray キューでオブジェクト配列より高速に処理
    const qX = new Int32Array(queueSize);
    const qY = new Int32Array(queueSize);
    let head = 0, tail = 0;

    const enqueue = (x, y) => { if (tail < queueSize) { qX[tail] = x; qY[tail] = y; tail++; } };
    enqueue(seedX, seedY);
    visited[seedY * W + seedX] = 1;

    let filledCount = 0;
    let minX = seedX, maxX = seedX, minY = seedY, maxY = seedY;
    let bndTop = false, bndBottom = false, bndLeft = false, bndRight = false;

    // 安定判定用循環バッファ（BBOX_STABLE_STEPS 個の bbox 面積を保持）
    const stableWindow = new Float32Array(BBOX_STABLE_STEPS);
    let stableIdx = 0;

    // 方向: 左・右・上・下
    const DX = [-1, 1, 0, 0];
    const DY = [ 0, 0,-1, 1];

    let shouldStop = false;
    while (head < tail && !shouldStop) {
      if (filledCount >= maxFillPixels) break;

      const x = qX[head], y = qY[head]; head++;
      filledCount++;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      // STABLE_CHECK_INTERVAL ピクセルごとに安定判定
      if (filledCount % STABLE_CHECK_INTERVAL === 0) {
        const bboxArea = (maxX - minX + 1) * (maxY - minY + 1);
        const slotIdx = stableIdx % BBOX_STABLE_STEPS;
        if (stableIdx >= BBOX_STABLE_STEPS) {
          // 現在スロット位置には BBOX_STABLE_STEPS 周期前の値が残っている
          const oldest = stableWindow[slotIdx];
          const growthRate = oldest > 0 ? (bboxArea - oldest) / oldest : 1;
          if (growthRate < BBOX_STABLE_GROWTH_MAX) {
            const sides = (bndTop ? 1 : 0) + (bndBottom ? 1 : 0) + (bndLeft ? 1 : 0) + (bndRight ? 1 : 0);
            if (sides >= 3) shouldStop = true;
          }
        }
        stableWindow[slotIdx] = bboxArea;
        stableIdx++;
      }
      if (shouldStop) break;

      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d];
        const ny = y + DY[d];

        // 画像外 → 境界辺を記録してスキップ
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) {
          if (d === 0) bndLeft = true;
          if (d === 1) bndRight = true;
          if (d === 2) bndTop = true;
          if (d === 3) bndBottom = true;
          continue;
        }

        const nIdx = ny * W + nx;
        if (visited[nIdx]) continue;
        visited[nIdx] = 1; // 訪問済みをマーク（重複展開防止）

        const pIdx = nIdx * 4;
        const colorDist = Math.abs(data[pIdx] - r0) + Math.abs(data[pIdx + 1] - g0) + Math.abs(data[pIdx + 2] - b0);
        if (colorDist > colorThreshold) {
          // 色距離超過 → 境界と判定、展開しない
          if (d === 0) bndLeft = true;
          if (d === 1) bndRight = true;
          if (d === 2) bndTop = true;
          if (d === 3) bndBottom = true;
          continue;
        }

        enqueue(nx, ny);
      }
    }

    return { x1: minX, y1: minY, x2: maxX, y2: maxY };
  }

  // ============================================================
  // フェーズ2 — 同一パネルグルーピング
  // ============================================================

  // 2つのパネルbboxが同一パネルか判定する
  // a, b: { x1, y1, x2, y2 } ピクセル座標
  function isSamePanel(a, b) {
    const interX1 = Math.max(a.x1, b.x1);
    const interY1 = Math.max(a.y1, b.y1);
    const interX2 = Math.min(a.x2, b.x2);
    const interY2 = Math.min(a.y2, b.y2);
    const interArea = Math.max(0, interX2 - interX1) * Math.max(0, interY2 - interY1);

    const aArea = Math.max((a.x2 - a.x1) * (a.y2 - a.y1), 1);
    const bArea = Math.max((b.x2 - b.x1) * (b.y2 - b.y1), 1);
    const unionArea = Math.max(aArea + bArea - interArea, 1);
    const iou = interArea / unionArea;

    // Primary: IoU ≥ PANEL_IOU_THRESHOLD
    if (iou >= PANEL_IOU_THRESHOLD) return true;

    // Fallback: IoU 0.15〜PANEL_IOU_THRESHOLD のグレーゾーン複合判定
    if (iou >= 0.15) {
      const aCx = (a.x1 + a.x2) / 2, aCy = (a.y1 + a.y2) / 2;
      const bCx = (b.x1 + b.x2) / 2, bCy = (b.y1 + b.y2) / 2;
      const centerDist = Math.sqrt((aCx - bCx) ** 2 + (aCy - bCy) ** 2);
      const minW = Math.min(a.x2 - a.x1, b.x2 - b.x1);
      const overlapRatio = interArea / Math.min(aArea, bArea);
      if (centerDist < minW * 0.5 && overlapRatio > 0.3) return true;
    }

    return false;
  }

  // panelBboxes 配列を同一パネル判定でグルーピングする（Union-Find）
  // 返値: 各インデックスのグループID配列（find後の正規化済みルートID）
  function groupBubblesByPanel(panelBboxes) {
    const n = panelBboxes.length;
    const parent = Array.from({ length: n }, (_, i) => i);

    function find(i) {
      while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
      return i;
    }
    function union(i, j) {
      const ri = find(i), rj = find(j);
      if (ri !== rj) parent[ri] = rj;
    }

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (isSamePanel(panelBboxes[i], panelBboxes[j])) union(i, j);
      }
    }

    return Array.from({ length: n }, (_, i) => find(i));
  }

  // ============================================================
  // フェーズ3: パネルグループ計算（flood fill + グルーピング共通処理）
  // ============================================================
  // imageDataUrl から各 bubble の flood fill を実行してグループ化する
  // 返値: { W, H, groups: Array<{ groupId, members, unionBboxPx, unionBboxPct }> }
  //   members: Array<{ item, bubbleBboxPx, seedX, seedY, seedColor, panelBboxPx }>
  //   unionBboxPct: { left, top, width, height } — % 単位（overlayContainer の % 位置指定に直結）
  async function computePanelGroups(imageDataUrl, translations) {
    if (!imageDataUrl || !translations || translations.length === 0) return null;

    let img;
    try {
      img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = imageDataUrl;
      });
    } catch { return null; }

    const W = img.naturalWidth;
    const H = img.naturalHeight;
    if (W === 0 || H === 0) return null;

    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = W; srcCanvas.height = H;
    const srcCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
    srcCtx.drawImage(img, 0, 0);
    const data = srcCtx.getImageData(0, 0, W, H).data;

    const validItems = translations.filter(item =>
      item.bbox && item.type !== 'sfx' &&
      isFinite(item.bbox.top) && isFinite(item.bbox.left) &&
      isFinite(item.bbox.width) && isFinite(item.bbox.height) &&
      item.bbox.width > 0 && item.bbox.height > 0
    );

    // Flood fill 結果を収集
    const allMembers = [];
    for (const item of validItems) {
      const bx1 = Math.round((item.bbox.left / 100) * W);
      const by1 = Math.round((item.bbox.top / 100) * H);
      const bx2 = Math.round(((item.bbox.left + item.bbox.width) / 100) * W);
      const by2 = Math.round(((item.bbox.top + item.bbox.height) / 100) * H);
      if (bx2 <= bx1 || by2 <= by1) continue;

      const bubbleBboxPx = { x1: bx1, y1: by1, x2: bx2, y2: by2 };
      const seedResult = findFloodSeed(data, W, H, bubbleBboxPx);
      if (!seedResult) continue;

      const { seedX, seedY, seedColor } = seedResult;
      const threshold = item.type === 'caption' ? CAPTION_FLOOD_COLOR_THRESHOLD : FLOOD_COLOR_THRESHOLD;
      const panelBboxPx = floodFillPanel(data, W, H, seedX, seedY, seedColor, bubbleBboxPx, threshold);
      allMembers.push({ item, bubbleBboxPx, seedX, seedY, seedColor, panelBboxPx });
    }

    if (allMembers.length === 0) return { W, H, groups: [] };

    // グルーピング（Union-Find）
    const rawGroupIds = groupBubblesByPanel(allMembers.map(m => m.panelBboxPx));

    // gid → 連番カラーインデックス + グループデータ集約
    const groupMap = new Map();
    allMembers.forEach((m, i) => {
      const gid = rawGroupIds[i];
      if (!groupMap.has(gid)) {
        groupMap.set(gid, { members: [], unionBboxPx: { ...m.panelBboxPx } });
      }
      const g = groupMap.get(gid);
      g.members.push(m);
      g.unionBboxPx.x1 = Math.min(g.unionBboxPx.x1, m.panelBboxPx.x1);
      g.unionBboxPx.y1 = Math.min(g.unionBboxPx.y1, m.panelBboxPx.y1);
      g.unionBboxPx.x2 = Math.max(g.unionBboxPx.x2, m.panelBboxPx.x2);
      g.unionBboxPx.y2 = Math.max(g.unionBboxPx.y2, m.panelBboxPx.y2);
    });

    let colorIdx = 0;
    const groups = [];
    for (const g of groupMap.values()) {
      const { x1, y1, x2, y2 } = g.unionBboxPx;
      groups.push({
        groupId: colorIdx++,
        members: g.members,
        unionBboxPx: g.unionBboxPx,
        unionBboxPct: {
          left:   x1 / W * 100,
          top:    y1 / H * 100,
          width:  (x2 - x1) / W * 100,
          height: (y2 - y1) / H * 100,
        },
      });
    }

    return { W, H, groups };
  }

  // ============================================================
  // パネルbboxデバッグ可視化（フェーズ2: グループ色分け）
  // overlayContainer上にキャンバスを追加してseed・bbox・色見本を表示
  // ============================================================
  async function showPanelDebug(imageDataUrl, translations) {
    clearPanelDebug();
    if (!overlayContainer || !imageDataUrl || !translations || translations.length === 0) return;

    // flood fill + グルーピング（キャッシュがあれば再利用）
    const pgResult = _lastPanelGroups || await computePanelGroups(imageDataUrl, translations);
    if (!pgResult || pgResult.groups.length === 0) return;

    const { W, H, groups } = pgResult;

    // デバッグキャンバスを overlayContainer に合わせて生成
    const cW = overlayContainer.clientWidth;
    const cH = overlayContainer.clientHeight;
    if (cW === 0 || cH === 0) return;

    _debugCanvas = document.createElement('canvas');
    _debugCanvas.width = cW;
    _debugCanvas.height = cH;
    Object.assign(_debugCanvas.style, {
      position: 'absolute',
      top: '0', left: '0',
      width: '100%', height: '100%',
      pointerEvents: 'none',
      zIndex: '1000',
    });
    const ctx = _debugCanvas.getContext('2d');

    // 画像ピクセル → コンテナCSSpx のスケール
    const scaleX = cW / W;
    const scaleY = cH / H;

    // グループunion bbox を色付き塗り + 枠線で描画（背面）
    for (const group of groups) {
      const [cr, cg, cb] = GROUP_COLORS[group.groupId % GROUP_COLORS.length];
      const { x1, y1, x2, y2 } = group.unionBboxPx;
      ctx.save();
      ctx.fillStyle = `rgba(${cr},${cg},${cb},0.15)`;
      ctx.fillRect(x1 * scaleX, y1 * scaleY, (x2 - x1) * scaleX, (y2 - y1) * scaleY);
      ctx.strokeStyle = `rgba(${cr},${cg},${cb},0.75)`;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(x1 * scaleX, y1 * scaleY, (x2 - x1) * scaleX, (y2 - y1) * scaleY);
      ctx.restore();
    }

    // bubble bbox・seed・スウォッチをグループ色で描画（前面）
    for (const group of groups) {
      const [cr, cg, cb] = GROUP_COLORS[group.groupId % GROUP_COLORS.length];
      for (const m of group.members) {
        const { bubbleBboxPx: bb, seedX, seedY, seedColor } = m;

        // 吹き出しbbox（グループ色・破線）
        ctx.save();
        ctx.strokeStyle = `rgba(${cr},${cg},${cb},0.9)`;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(bb.x1 * scaleX, bb.y1 * scaleY, (bb.x2 - bb.x1) * scaleX, (bb.y2 - bb.y1) * scaleY);
        ctx.restore();

        // seed（グループ色の点 + 黒縁）
        const sx = seedX * scaleX;
        const sy = seedY * scaleY;
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${cr},${cg},${cb},1)`;
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.8)';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();

        // 内部色スウォッチ（seed 右上 12×12px）
        const swX = Math.min(sx + 8, cW - 14);
        const swY = Math.max(sy - 20, 2);
        ctx.save();
        ctx.fillStyle = `rgb(${seedColor.r},${seedColor.g},${seedColor.b})`;
        ctx.fillRect(swX, swY, 12, 12);
        ctx.strokeStyle = 'rgba(0,0,0,0.7)';
        ctx.lineWidth = 1;
        ctx.strokeRect(swX, swY, 12, 12);
        ctx.restore();
      }
    }

    overlayContainer.appendChild(_debugCanvas);
  }

  function clearPanelDebug() {
    if (_debugCanvas) {
      if (_debugCanvas.parentNode) _debugCanvas.remove();
      _debugCanvas = null;
    }
  }


  // ============================================================
  // フェーズ4: パネル crop / 座標変換 / マージ / 再翻訳
  // ============================================================

  // transformBboxToFullPage — utils/panel-utils.js と同一内容（IIFE制約のためコピー）
  // utils/panel-utils.js 側を変更した場合はこちらも必ず同期すること
  function transformBboxToFullPage(cropBbox, cropBox, W, H) {
    const cropW = cropBox.x2 - cropBox.x1;
    const cropH = cropBox.y2 - cropBox.y1;
    return {
      left:   (cropBox.x1 + cropBbox.left   / 100 * cropW) / W * 100,
      top:    (cropBox.y1 + cropBbox.top    / 100 * cropH) / H * 100,
      width:  cropBbox.width  / 100 * cropW / W * 100,
      height: cropBbox.height / 100 * cropH / H * 100,
    };
  }

  // mergeTranslations / calcIou — utils/panel-utils.js と同一内容（IIFE制約のためコピー）
  function mergeTranslations(existing, incoming) {
    const result = existing.slice();
    const changedIndices = new Set();

    for (const newItem of incoming) {
      if (!newItem.bbox) { result.push(newItem); changedIndices.add(result.length - 1); continue; }

      let bestIdx = -1;
      let bestIou = 0;
      for (let i = 0; i < result.length; i++) {
        if (!result[i].bbox) continue;
        const iou = calcIou(result[i].bbox, newItem.bbox);
        if (iou >= 0.3 && iou > bestIou) { bestIou = iou; bestIdx = i; }
      }

      if (bestIdx >= 0) {
        result[bestIdx] = newItem;
        changedIndices.add(bestIdx);
      } else {
        result.push(newItem);
        changedIndices.add(result.length - 1);
      }
    }

    return { translations: result, changedIndices };
  }

  function calcIou(a, b) {
    const ax2 = a.left + a.width,  ay2 = a.top + a.height;
    const bx2 = b.left + b.width,  by2 = b.top + b.height;
    const ix1 = Math.max(a.left, b.left), iy1 = Math.max(a.top, b.top);
    const ix2 = Math.min(ax2, bx2),       iy2 = Math.min(ay2, by2);
    const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (inter === 0) return 0;
    const union = a.width * a.height + b.width * b.height - inter;
    return union <= 0 ? 0 : inter / union;
  }

  // 解説ソースの表示情報。background.js の GLOSS_SOURCES（utils/wiki-source.js の
  // SOURCE_ID）と対応させる。ソースを増やすときはここに 1 行足す。
  // content.js は Classic Script で import できないため、この対応表だけは複製する
  const GLOSS_SOURCES = {
    'en-wikipedia': { host: 'en.wikipedia.org', label: 'Wikipedia (CC BY-SA)' },
    // Comic Vine は API 利用規約が出典へのリンクバックを必須にしている
    // （"On any page you use our data, please link back to us."）。ここを消さないこと
    'comicvine': { host: 'comicvine.gamespot.com', label: 'Comic Vine' },
  };

  // 解説の生成結果（原語 → { identity, powers, url, source }）と、
  // 訳文の分割に使う { match: 訳語, key: 原語 } のリスト
  let currentGlossDefs = {};
  let currentGlossTerms = [];
  // GLOSS_DEFS_PARTIAL で 1 語ずつ届いたときに用語リストを組み直すため、
  // 直近に使った glossary の言語マップを保持する
  let currentGlossLangMap = null;

  // glossDefs と glossaryLangMap から分割用リストを作る。
  // 解説の生成に成功した語だけを対象にする（設計書 §7.3）
  function buildGlossTermList(defs, glossaryLangMap) {
    if (!defs || !glossaryLangMap) return [];
    const list = [];
    for (const original of Object.keys(defs)) {
      const entry = glossaryLangMap[original];
      if (!entry || typeof entry.translated !== 'string' || entry.translated === '') continue;
      list.push({ match: entry.translated, key: original });
    }
    return list;
  }

  // 既に描画済みのオーバーレイを後追いで span 化する。
  // textContent を読み直して再分割するため、何度呼んでも結果は変わらない（冪等）
  function applyGlossToRenderedOverlays() {
    if (currentGlossTerms.length === 0) return;
    const nodes = document.querySelectorAll('#mut-overlay-container .mut-overlay-text');
    nodes.forEach((el) => {
      const text = el.textContent;
      if (typeof text !== 'string' || text === '') return;
      renderTranslatedText(el, text, currentGlossTerms);
    });
  }

  // 解説つき用語を <span> で包んで描画する。innerHTML は使わない（R-SEC-2）
  // .mut-overlay-text は display:flex のため、分割ノードをそのまま子要素にすると
  // 各ノードが個別の flex item になり折り返しが崩れる。1個の inner span にまとめて
  // flex item を1つに保ち、内部で従来通り折り返させる。
  function renderTranslatedText(textEl, translated, glossTerms) {
    // パネル再翻訳等でこの textEl 配下の span を丸ごと差し替える場合、その中に現在
    // ポップアップ中の span が含まれていれば replaceChildren で detach される前に明示的に
    // 閉じる。mouseout は要素が消えたときに確実には発火しないため頼れない
    // （最終レビュー Important 4 と同種の孤立ポップアップ問題）
    if (glossPopupSpanEl && textEl.contains(glossPopupSpanEl)) hideGlossPopup();

    const parts = splitByTerms(translated, glossTerms);
    if (parts.length === 0) { textEl.textContent = translated; return; }

    const nodes = parts.map((part) => {
      if (!part.key) return document.createTextNode(part.text);
      const span = document.createElement('span');
      span.className = 'doug-gloss-term';
      span.textContent = part.text;
      span.dataset.glossKey = part.key;
      span.tabIndex = 0;
      return span;
    });
    const inner = document.createElement('span');
    inner.className = 'doug-gloss-line';
    inner.append(...nodes);
    textEl.replaceChildren(inner);
  }

  // ============================================================
  // 固有名詞解説の hover ポップアップ（設計書 §7）
  // イベントは委譲で 1 個だけ張る（オーバーレイは動的に増えるため）
  // ============================================================
  let glossPopupEl = null;
  let glossHoverTimer = null;
  // 再翻訳モード中は解説を出さない（パネル再翻訳ボタンと競合させないため）
  let retranslateMode = false;
  // role="tooltip" の内容をスクリーンリーダーに関連付けるための id（設計書 §7.2）。
  // ポップアップは常に1個しか存在しないため固定 id で足りる
  const GLOSS_POPUP_ID = 'doug-gloss-popup';
  let glossPopupSpanEl = null; // aria-describedby を設定した span（hideGlossPopup で解除する）

  function hideGlossPopup() {
    if (glossHoverTimer) { clearTimeout(glossHoverTimer); glossHoverTimer = null; }
    if (glossPopupSpanEl) { glossPopupSpanEl.removeAttribute('aria-describedby'); glossPopupSpanEl = null; }
    if (glossPopupEl) { glossPopupEl.remove(); glossPopupEl = null; }
  }

  function showGlossPopup(spanEl) {
    // 再翻訳モード中は解説を出さない（下線は残すが hover しても反応しない）
    if (retranslateMode) return;
    // 150ms の遅延中に renderTranslatedText の再描画で span が差し替えられている場合、
    // getBoundingClientRect() が全ゼロを返しポップアップが左上に取り残されるため何もしない
    if (!spanEl.isConnected) {
      console.debug('[gloss] ポップアップ中止: span が DOM から外れている');
      return;
    }
    const key = spanEl.dataset.glossKey;
    const def = currentGlossDefs[key];
    if (!def) {
      // 下線は出るのにポップアップが出ない、を無言にしないための記録。
      // span は currentGlossDefs から作られるので、ここに来るのは
      // 解説が後から破棄された（clearOverlays 等）ときに限られるはず
      console.debug('[gloss] ポップアップ中止: 解説なし key=', key,
        '保持数=', Object.keys(currentGlossDefs).length);
      return;
    }
    hideGlossPopup();

    const popup = document.createElement('div');
    popup.id = GLOSS_POPUP_ID;
    popup.className = 'doug-gloss-popup';
    popup.setAttribute('role', 'tooltip');

    if (def.identity) {
      const line = document.createElement('div');
      line.className = 'doug-gloss-identity';
      line.textContent = def.identity;
      popup.appendChild(line);
    }
    if (def.powers) {
      const line = document.createElement('div');
      line.className = 'doug-gloss-powers';
      line.textContent = def.powers;
      popup.appendChild(line);
    }

    // 出典と帰属表示（CC BY-SA。設計書 §7.2）。
    // ホスト名とラベルは def.source から引く。直書きすると 2 つ目のソースを
    // 足したときに Wikipedia の表記のまま別ソースの解説を出してしまう
    const cite = document.createElement('div');
    cite.className = 'doug-gloss-cite';
    const src = GLOSS_SOURCES[def.source] || null;
    let safeHref = null;
    try {
      const u = new URL(def.url);
      // 生成元 origin 以外を踏ませない。未知の source はリンクにしない
      if (src && u.protocol === 'https:' && u.hostname === src.host) safeHref = u.href;
    } catch { /* 不正 URL はリンクにしない */ }

    const citeText = `出典: ${src ? src.label : '不明なソース'}`;
    if (safeHref) {
      const a = document.createElement('a');
      a.href = safeHref;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = citeText;
      cite.appendChild(a);
    } else {
      cite.textContent = citeText;
    }
    popup.appendChild(cite);

    // overlayContainer は position:fixed でビューポート座標に追従する（observePosition）。
    // ポップアップもビューポート座標系に揃え、document.body ではなく getUIParent() の
    // 配下に置く（<dialog open> のリーダーでは top layer の下に document.body 配置の
    // UI が隠れるため。最終レビュー Important 2）
    const rect = spanEl.getBoundingClientRect();
    popup.style.left = `${rect.left}px`;
    popup.style.top = `${rect.bottom + 4}px`;
    getUIParent().appendChild(popup);
    glossPopupEl = popup;

    // スクリーンリーダーで span にフォーカスしたときポップアップの内容が読み上げられるよう
    // 関連付ける（設計書 §7.2。最終レビュー Minor 5）
    spanEl.setAttribute('aria-describedby', GLOSS_POPUP_ID);
    glossPopupSpanEl = spanEl;
  }

  addDocumentListener('mouseover', (e) => {
    try {
      const span = e.target.closest && e.target.closest('.doug-gloss-term');
      if (!span) return;
      // 通り過ぎでは出さない
      if (glossHoverTimer) clearTimeout(glossHoverTimer);
      glossHoverTimer = setTimeout(() => showGlossPopup(span), 150);
    } catch { /* 表示に失敗しても翻訳表示には影響させない */ }
  });

  addDocumentListener('mouseout', (e) => {
    try {
      const span = e.target.closest && e.target.closest('.doug-gloss-term');
      if (span) hideGlossPopup();
    } catch { /* 表示に失敗しても翻訳表示には影響させない */ }
  });

  addDocumentListener('focusin', (e) => {
    try {
      const span = e.target.closest && e.target.closest('.doug-gloss-term');
      if (span) showGlossPopup(span);
    } catch { /* 表示に失敗しても翻訳表示には影響させない */ }
  });

  addDocumentListener('focusout', () => {
    try { hideGlossPopup(); } catch { /* noop */ }
  });

  addDocumentListener('keydown', (e) => {
    try {
      if (e.key === 'Escape') hideGlossPopup();
    } catch { /* noop */ }
  });

  // changedIndices のオーバーレイに黄色ハイライトを付与し、3秒後フェードアウト
  // 新規追加分（既存 DOM に対応する data-index がない）はオーバーレイ要素を生成して追加
  function addRetranslatedOverlays(container, translations, changedIndices) {
    if (!container || !translations || !changedIndices || changedIndices.size === 0) return;

    for (const idx of changedIndices) {
      const item = translations[idx];
      if (!item || !item.bbox) continue;

      // 既存 DOM 要素を data-index で探す
      const existing = container.querySelector(`.mut-overlay[data-index="${idx}"]`);

      if (existing) {
        // 置き換え対象: テキストを更新してハイライト
        const textEl = existing.querySelector('.mut-overlay-text');
        const origEl = existing.querySelector('.mut-overlay-original');
        if (textEl) renderTranslatedText(textEl, item.translated, currentGlossTerms);
        if (origEl) origEl.textContent = item.original;
        // 即時黄色表示（transition なし）
        existing.classList.add('mut-retranslated');
        // 3秒後: transition を追加してからクラスを削除（フェードアウト）
        setTimeout(() => {
          if (textEl) textEl.style.transition = 'background-color 1s ease';
          existing.classList.remove('mut-retranslated');
          // transition 完了後にインラインスタイルをクリーンアップ
          setTimeout(() => {
            if (textEl) textEl.style.transition = '';
          }, 1100);
        }, 3000);
      } else {
        // 新規追加: オーバーレイ要素を生成（renderOverlays と同じスタイル適用）
        const overlay = document.createElement('div');
        const safeType = (item.type || 'speech').replace(/[^a-z0-9-]/gi, '') || 'speech';
        overlay.className = `mut-overlay mut-type-${safeType} mut-retranslated`;
        overlay.dataset.index = idx;
        const { left, top, width, height } = item.bbox;
        Object.assign(overlay.style, {
          position: 'absolute',
          top:    top    + '%',
          left:   left   + '%',
          width:  width  + '%',
          height: height + '%',
          pointerEvents: 'auto',
        });
        const textEl = document.createElement('div');
        textEl.className = 'mut-overlay-text';
        renderTranslatedText(textEl, item.translated, currentGlossTerms);
        // AI が返す background / border を適用（sanitizeCssValue は content.js 内で定義済み）
        const safeBg     = sanitizeCssValue(item.background);
        const safeBorder = sanitizeCssValue(item.border);
        if (safeBg) {
          textEl.style.background = safeBg;
          const contrastColor = getContrastColor(safeBg);
          if (contrastColor) textEl.style.color = contrastColor;
          const borderColor = safeBorder || darkenColor(safeBg);
          if (borderColor) textEl.style.border = `2px solid ${borderColor}`;
        } else if (safeBorder) {
          textEl.style.border = `2px solid ${safeBorder}`;
        }
        overlay.appendChild(textEl);
        const origEl = document.createElement('div');
        origEl.className = 'mut-overlay-original';
        origEl.textContent = item.original;
        overlay.appendChild(origEl);
        // 吹き出し単体再翻訳ボタン
        overlay.appendChild(createBubbleRetranslateButton(idx));
        container.appendChild(overlay);
        setTimeout(() => {
          if (textEl) textEl.style.transition = 'background-color 1s ease';
          overlay.classList.remove('mut-retranslated');
          setTimeout(() => {
            if (textEl) textEl.style.transition = '';
          }, 1100);
        }, 3000);
      }
    }
  }

  // パネル再翻訳のオーケストレーター

  // ============================================================
  // 吹き出し単体の再翻訳
  // ============================================================

  // bboxPct(%): { left, top, width, height } 単一吹き出しを crop する
  // 返値: Promise<{ dataUrl, cropBox:{x1,y1,x2,y2}, W, H } | null>
  function cropBubbleImage(imageDataUrl, bboxPct, paddingRatio = BUBBLE_CROP_PADDING) {
    return new Promise((resolve) => {
      if (!imageDataUrl || !bboxPct) { resolve(null); return; }
      const img = new Image();
      img.onload = () => {
        try {
          const W = img.naturalWidth, H = img.naturalHeight;
          const x1px = (bboxPct.left / 100) * W;
          const y1px = (bboxPct.top  / 100) * H;
          const wpx  = (bboxPct.width  / 100) * W;
          const hpx  = (bboxPct.height / 100) * H;
          const padX = wpx * paddingRatio;
          const padY = hpx * paddingRatio;
          const cropX1 = Math.max(0, Math.round(x1px - padX));
          const cropY1 = Math.max(0, Math.round(y1px - padY));
          const cropX2 = Math.min(W, Math.round(x1px + wpx + padX));
          const cropY2 = Math.min(H, Math.round(y1px + hpx + padY));
          const cropW  = cropX2 - cropX1;
          const cropH  = cropY2 - cropY1;
          if (cropW <= 0 || cropH <= 0) { resolve(null); return; }
          const canvas = document.createElement('canvas');
          canvas.width  = cropW;
          canvas.height = cropH;
          canvas.getContext('2d').drawImage(img, cropX1, cropY1, cropW, cropH, 0, 0, cropW, cropH);
          resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.92), cropBox: { x1: cropX1, y1: cropY1, x2: cropX2, y2: cropY2 }, W, H });
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = imageDataUrl;
    });
  }

  // 単一の吹き出し（_lastTranslations[origIndex]）を再翻訳して該当オーバーレイを更新する
  async function retranslateBubble(origIndex) {
    if (isTranslating) return;
    if (!_lastImageDataUrl || !_lastTranslations) {
      showNotification('翻訳データがありません。先にページ全体を翻訳してください。', 'warn');
      return;
    }
    const item = _lastTranslations[origIndex];
    if (!item || !item.bbox) {
      showNotification('対象の吹き出しが見つかりません', 'error');
      return;
    }

    isTranslating = true;
    try {
      const cropResult = await cropBubbleImage(_lastImageDataUrl, item.bbox);
      if (!cropResult) {
        showNotification('吹き出しの切り抜きに失敗しました', 'error');
        return;
      }
      const { dataUrl: cropDataUrl, cropBox, W, H } = cropResult;

      const response = await translateImage(cropDataUrl, null, true);
      if (!response || response.error) {
        showNotification(response?.error || '翻訳応答がありません', 'error');
        return;
      }

      const rawItems = response.translations;
      if (!rawItems || rawItems.length === 0) {
        showNotification('テキストが見つかりませんでした', 'info');
        return;
      }

      const incoming = rawItems.map(it => ({
        ...it,
        bbox: it.bbox ? transformBboxToFullPage(it.bbox, cropBox, W, H) : it.bbox,
      }));

      // 元 bbox に最も近い結果を1件選び、テキストのみ差し替える
      // （単体再翻訳は「この吹き出しの訳文だけ更新」が目的。
      //   AI が返す微妙にズレた bbox を採用すると旧位置の原文が露出するため、
      //   位置は元のままに固定する）
      let best = null;
      let bestIou = -1;
      for (const it of incoming) {
        if (!it.bbox) continue;
        const iou = calcIou(item.bbox, it.bbox);
        if (iou > bestIou) { bestIou = iou; best = it; }
      }
      if (!best) best = incoming[0];
      // bbox は元の overlay のものを温存
      best = { ...best, bbox: item.bbox };

      const merged = _lastTranslations.slice();
      merged[origIndex] = best;
      const changedIndices = new Set([origIndex]);
      _lastTranslations = merged;

      if (overlayContainer) {
        // 既存 DOM を残したまま addRetranslatedOverlays に渡すと、
        // 既存 overlay のテキスト更新 + ハイライトのパスに乗る（位置は維持される）
        addRetranslatedOverlays(overlayContainer, merged, changedIndices);
      }

      showNotification('テキストを更新しました', 'success');
    } catch (err) {
      showNotification('翻訳に失敗: ' + err.message, 'error');
    } finally {
      isTranslating = false;
    }
  }

  // 吹き出し単体再翻訳ボタン要素を生成（オーバーレイの子として追加する）
  function createBubbleRetranslateButton(origIndex) {
    const btn = document.createElement('button');
    btn.className = 'mut-bubble-retranslate-btn';
    btn.title = 'この吹き出しを再翻訳';
    btn.insertAdjacentHTML('afterbegin',
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">' +
      '<path d="M23 4v6h-6"/>' +
      '<path d="M1 20v-6h6"/>' +
      '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>' +
      '</svg>');
    // ドラッグ起動を抑止（overlay の mousedown ハンドラに到達させない）
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      // 再翻訳は API 往復で数秒かかる。押した手応えが無いと二度押しされるため、
      // 完了までアイコンを回す（retranslateBubble は内部で例外を握るが、
      // 念のため finally で必ず戻す）
      btn.classList.add('mut-btn-spinning');
      try {
        await retranslateBubble(origIndex);
      } finally {
        btn.classList.remove('mut-btn-spinning');
      }
    });
    return btn;
  }

  function renderOverlays(targetEl, translations, adjustments = {}, onAdjusted = null, capturedRect = null) {
    if (!targetEl || !translations) return;
    clearOverlays();
    const rect = targetEl.getBoundingClientRect();

    // CAPTURE_REGION 使用時はビューポートにクリップされた範囲のみキャプチャしているため、
    // capturedRect がある場合はその範囲をコンテナに使用してオーバーレイ位置を合わせる
    const containerTop = capturedRect ? rect.top + capturedRect.offsetY : rect.top;
    const containerHeight = capturedRect ? capturedRect.height : rect.height;

    overlayContainer = document.createElement('div');
    overlayContainer.id = 'mut-overlay-container';
    // 翻訳のたびにコンテナを作り直すため、現在のモードをここで載せ直す
    applyRetranslateMode();
    Object.assign(overlayContainer.style, {
      position: 'fixed',
      top: containerTop + 'px',
      left: rect.left + 'px',
      width: rect.width + 'px',
      height: containerHeight + 'px',
      pointerEvents: 'none',
      zIndex: '99998',
      overflow: 'hidden',
    });

    // 各アイテムのbbox（%単位）を計算し、重なりを検出してから描画
    const expandRateX = 0.20; // 左右20%拡大
    const expandRateY = 0.35; // 上下35%拡大（日本語は縦に長くなりやすいため多めに確保）
    const layoutItems = translations
      .map((item, origIndex) => ({ ...item, origIndex }))
      .filter(item => item.bbox && item.bbox.top != null && item.bbox.left != null && item.type !== 'sfx')
      .map(item => {
        const expandX = (item.bbox.width || 5) * expandRateX;
        const expandY = (item.bbox.height || 5) * expandRateY;
        let top = (item.bbox.top || 0) - expandY;
        let left = (item.bbox.left || 0) - expandX;
        let bboxW = (item.bbox.width || 5) + expandX * 2;
        let bboxH = (item.bbox.height || 5) + expandY * 2;
        // 画像範囲内にクランプ
        if (top < 0) { bboxH += top; top = 0; }
        if (left < 0) { bboxW += left; left = 0; }
        if (left + bboxW > 100) bboxW = 100 - left;
        if (top + bboxH > 100) bboxH = 100 - top;
        return { ...item, layout: { top, left, width: bboxW, height: bboxH } };
      });

    // 重なり検出：垂直方向に重なる場合、上下を縮小（O(n²)のため50件で打ち切り、最大3パス）
    const overlapLimit = Math.min(layoutItems.length, 50);
    for (let pass = 0; pass < 3; pass++) {
      let hadOverlap = false;
      for (let i = 0; i < overlapLimit; i++) {
        for (let j = i + 1; j < overlapLimit; j++) {
          const a = layoutItems[i].layout;
          const b = layoutItems[j].layout;
          // 水平方向に重なりがあるか
          const hOverlap = a.left < b.left + b.width && a.left + a.width > b.left;
          if (!hOverlap) continue;
          // 垂直方向の重なり量
          const aBottom = a.top + a.height;
          const bBottom = b.top + b.height;
          const vOverlap = Math.min(aBottom, bBottom) - Math.max(a.top, b.top);
          if (vOverlap <= 0) continue;
          hadOverlap = true;
          // 重なりを半分ずつ縮小
          const half = vOverlap / 2 + 0.3; // 0.3%の余白
          if (a.top < b.top) {
            a.height -= half;
            b.top += half;
            b.height -= half;
          } else {
            b.height -= half;
            a.top += half;
            a.height -= half;
          }
        }
      }
      if (!hadOverlap) break;
    }

    layoutItems.forEach((item, index) => {
      const overlay = document.createElement('div');
      // type を英数字・ハイフンのみに制限してクラス名インジェクションを防ぐ
      const safeType = (item.type || 'speech').replace(/[^a-z0-9-]/gi, '') || 'speech';
      overlay.className = `mut-overlay mut-type-${safeType}`;
      overlay.dataset.index = item.origIndex;  // 再翻訳時の特定用
      const { top, left, width, height } = item.layout;
      Object.assign(overlay.style, {
        position: 'absolute',
        top: top + '%',
        left: left + '%',
        width: width + '%',
        height: height + '%',
        pointerEvents: 'auto',
      });
      // 保存済み調整値があれば上書き適用
      const adj = adjustments[index];
      if (adj) {
        overlay.dataset.userAdjusted = '1'; // 重なり解消の対象外にする
        if (adj.top != null)    overlay.style.top    = adj.top;
        if (adj.left != null)   overlay.style.left   = adj.left;
        if (adj.width != null)  overlay.style.width  = adj.width;
        if (adj.height != null) overlay.style.height = adj.height;
      }

      const textEl = document.createElement('div');
      textEl.className = 'mut-overlay-text';
      renderTranslatedText(textEl, item.translated, currentGlossTerms);
      // LLM 応答の CSS 値を sanitize（url() によるネットワーク要求を防ぐ）
      const safeBg = sanitizeCssValue(item.background);
      const safeBorder = sanitizeCssValue(item.border);
      if (safeBg) {
        textEl.style.background = safeBg;
        // 背景色のコントラストに応じてテキスト色を設定（黒背景→白文字）
        const contrastColor = getContrastColor(safeBg);
        if (contrastColor) textEl.style.color = contrastColor;
        // 背景色からボーダー色を自動生成（少し暗くした色）
        const borderColor = safeBorder || darkenColor(safeBg);
        if (borderColor) {
          textEl.style.border = `2px solid ${borderColor}`;
        }
      } else if (safeBorder) {
        textEl.style.border = `2px solid ${safeBorder}`;
      }
      overlay.appendChild(textEl);

      const origEl = document.createElement('div');
      origEl.className = 'mut-overlay-original';
      origEl.textContent = item.original;
      overlay.appendChild(origEl);

      const resizeHandle = document.createElement('div');
      resizeHandle.className = 'mut-resize-handle';
      overlay.appendChild(resizeHandle);

      // 吹き出し単体再翻訳ボタン（ホバーで右上に表示）
      overlay.appendChild(createBubbleRetranslateButton(item.origIndex));

      makeDraggableResizable(overlay, resizeHandle, index, onAdjusted);
      overlayContainer.appendChild(overlay);
    });

    // 再翻訳ボタン（右下にホバーで表示）
    const reloadBtn = document.createElement('button');
    reloadBtn.className = 'mut-reload-btn';
    // キャッシュを使わないことを明示する。訳文が壊れて表示されたとき（モデルが
    // 不正な応答を返すと、その結果がキャッシュされて開くたびに再現する）に、
    // 利用者がここで復旧できると気づけるようにするため
    reloadBtn.title = 'ページを再翻訳（キャッシュを使わず作り直す）';
    reloadBtn.insertAdjacentHTML('afterbegin',
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M23 4v6h-6"/>' +
      '<path d="M1 20v-6h6"/>' +
      '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>' +
      '</svg>');
    reloadBtn.addEventListener('click', () => translateCurrentPage(true));
    overlayContainer.appendChild(reloadBtn);

    getUIParent().appendChild(overlayContainer);
    overlaysVisible = true;
    // ブラウザのレイアウト確定後にフォントフィットを実行
    requestAnimationFrame(() => fitAllOverlayText());
    observePosition(targetEl, capturedRect);
  }

  function makeDraggableResizable(overlay, resizeHandle, index = 0, onAdjusted = null) {
    const getContainerRect = () => overlayContainer.getBoundingClientRect();

    // ドラッグで移動
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === resizeHandle) return;
      e.preventDefault();
      e.stopPropagation();
      overlay.dataset.dragging = '1';
      const rect = getContainerRect();
      const startX = e.clientX, startY = e.clientY;
      const startLeft = parseFloat(overlay.style.left);
      const startTop = parseFloat(overlay.style.top);
      const onMove = (e) => {
        overlay.style.left = Math.max(0, startLeft + (e.clientX - startX) / rect.width * 100) + '%';
        overlay.style.top  = Math.max(0, startTop  + (e.clientY - startY) / rect.height * 100) + '%';
      };
      const onUp = () => {
        delete overlay.dataset.dragging;
        overlay.dataset.userAdjusted = '1';
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (onAdjusted) onAdjusted(index, {
          top: overlay.style.top, left: overlay.style.left,
          width: overlay.style.width, height: overlay.style.height,
        });
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // 右下ハンドルでリサイズ
    resizeHandle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = getContainerRect();
      const startX = e.clientX, startY = e.clientY;
      const startW = parseFloat(overlay.style.width);
      const startH = parseFloat(overlay.style.height);
      const onMove = (e) => {
        overlay.style.width  = Math.max(5, startW + (e.clientX - startX) / rect.width  * 100) + '%';
        overlay.style.height = Math.max(3, startH + (e.clientY - startY) / rect.height * 100) + '%';
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        overlay.dataset.userAdjusted = '1';
        requestAnimationFrame(() => fitAllOverlayText());
        if (onAdjusted) onAdjusted(index, {
          top: overlay.style.top, left: overlay.style.left,
          width: overlay.style.width, height: overlay.style.height,
        });
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // separateRects — utils/overlay-separate.js と同一内容（IIFE制約のためコピー）
  function separateRects(rects, bounds, opts = {}) {
    const gap = opts.gap ?? 3;
    const maxShift = opts.maxShift ?? Infinity;
    const iterations = opts.iterations ?? 40;
    const cur = rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));

    const clampRect = (i) => {
      const o = rects[i];
      if (o.fixed) return; // 手動で置いた位置は範囲外でも動かさない
      const c = cur[i];
      c.x = Math.min(Math.max(c.x, 0), Math.max(bounds.w - c.w, 0));
      c.y = Math.min(Math.max(c.y, 0), Math.max(bounds.h - c.h, 0));
      c.x = Math.min(Math.max(c.x, o.x - maxShift), o.x + maxShift);
      c.y = Math.min(Math.max(c.y, o.y - maxShift), o.y + maxShift);
    };

    for (let iter = 0; iter < iterations; iter++) {
      let moved = false;
      for (let i = 0; i < cur.length; i++) {
        for (let j = i + 1; j < cur.length; j++) {
          if (rects[i].fixed && rects[j].fixed) continue;
          const a = cur[i];
          const b = cur[j];
          const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + gap;
          const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + gap;
          if (ox <= 0 || oy <= 0) continue;

          // 移動量が小さい軸で押し離す。中心が同じなら並びの早い方を左／上に置く
          const horizontal = ox < oy;
          const amount = horizontal ? ox : oy;
          const aCenter = horizontal ? a.x + a.w / 2 : a.y + a.h / 2;
          const bCenter = horizontal ? b.x + b.w / 2 : b.y + b.h / 2;
          const sign = aCenter <= bCenter ? -1 : 1; // a が動く向き（b は逆向き）
          const aShare = rects[i].fixed ? 0 : rects[j].fixed ? 1 : 0.5;
          const bShare = 1 - aShare;
          if (horizontal) {
            a.x += sign * amount * aShare;
            b.x -= sign * amount * bShare;
          } else {
            a.y += sign * amount * aShare;
            b.y -= sign * amount * bShare;
          }
          clampRect(i);
          clampRect(j);
          moved = true;
        }
      }
      if (!moved) break;
    }

    return cur.map((c, i) => ({ dx: c.x - rects[i].x, dy: c.y - rects[i].y }));
  }

  function fitAllOverlayText() {
    if (!overlayContainer) return;
    const overlays = overlayContainer.querySelectorAll('.mut-overlay');

    // フェーズ1: 読み取り（ボックスサイズ取得）+ 初期フォントサイズ設定
    const items = [];
    overlays.forEach((overlay) => {
      const textEl = overlay.querySelector('.mut-overlay-text');
      if (!textEl) return;
      const boxW = overlay.clientWidth;
      const boxH = overlay.clientHeight;
      if (boxW === 0 || boxH === 0) return;
      // padding(5px*2)+border(2px*2)=14px 水平、padding(5px*2)+border(2px*2)=14px 垂直
      const innerW = Math.max(boxW - 18, 10);
      const innerH = Math.max(boxH - 14, 10);
      const charCount = (textEl.textContent || '').length;
      // 0.58: 日本語は英語より文字幅が大きいため保守的な初期値にする
      let fontSize = Math.min(Math.sqrt((innerW * innerH) / Math.max(charCount, 1)) * 0.58, 16);
      fontSize = Math.max(fontSize, 11);
      textEl.style.fontSize = fontSize + 'px';
      items.push({ overlay, textEl, boxW, boxH, fontSize });
    });

    // フェーズ2: 読み取り→書き込みを要素ごとに縮小（バッチ化で最小限のリフロー）
    for (const item of items) {
      for (let i = 0; i < 30; i++) {
        if (item.textEl.scrollWidth <= item.boxW + 1 && item.textEl.scrollHeight <= item.boxH + 1) break;
        item.fontSize -= 0.3;
        if (item.fontSize < 11) break;
        item.textEl.style.fontSize = item.fontSize + 'px';
      }
      // フィット後に15%縮小して余裕を確保（最低11px）
      const relaxed = Math.max(item.fontSize * 0.85, 11);
      item.textEl.style.fontSize = relaxed + 'px';
    }

    // フェーズ3: テキストがボックスに収まらない場合にボックスを拡大
    const cW = overlayContainer.clientWidth || 1;
    const cH = overlayContainer.clientHeight || 1;
    for (const item of items) {
      // 現在の left/top を取得（%文字列→数値）
      const curLeft = parseFloat(item.overlay.style.left) || 0;
      const curTop  = parseFloat(item.overlay.style.top)  || 0;
      // 高さ拡大: height:auto でテキストが増えた場合は常に拡大
      if (item.textEl.scrollHeight > item.boxH + 1) {
        const newH = (item.textEl.scrollHeight + 8) / cH * 100;
        item.overlay.style.height = Math.min(newH, 100 - curTop) + '%';
      }
      // 幅拡大: 最小フォントでも幅が足りない場合のみ拡大
      if (item.fontSize <= 12 && item.textEl.scrollWidth > item.boxW + 1) {
        const newW = (item.textEl.scrollWidth + 8) / cW * 100;
        item.overlay.style.width = Math.min(newW, 100 - curLeft) + '%';
      }
      // 折り返し過多チェック: 1行に伸ばしたときの自然幅がボックスの2倍を超える場合は幅を広げる
      item.textEl.style.whiteSpace = 'nowrap';
      const naturalW = item.textEl.scrollWidth;
      item.textEl.style.whiteSpace = '';
      if (naturalW > item.boxW * 1.5) {
        const targetW = Math.min(naturalW + 10, cW * 0.30, cW - item.overlay.offsetLeft);
        item.overlay.style.width = (targetW / cW * 100) + '%';
      }
    }

    // フェーズ4: 描画された吹き出し（.mut-overlay-text の実矩形）同士の重なりを押し広げて解消する。
    // 枠の計算値ではなく実矩形で見るのは、フェーズ3 の拡大と fit-content の中央寄せで見た目が枠とずれるため。
    // 手動でドラッグ／リサイズした吹き出しは動かさず、元位置からの移動量には上限を設ける
    const cRect = overlayContainer.getBoundingClientRect();
    const rects = items.map(({ overlay, textEl }) => {
      const r = textEl.getBoundingClientRect();
      return {
        x: r.left - cRect.left, y: r.top - cRect.top, w: r.width, h: r.height,
        fixed: overlay.dataset.userAdjusted === '1',
      };
    });
    const shifts = separateRects(rects, { w: cW, h: cH }, { maxShift: Math.max(cW, cH) * 0.12 });
    items.forEach(({ overlay }, i) => {
      const { dx, dy } = shifts[i];
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      overlay.style.left = ((parseFloat(overlay.style.left) || 0) + dx / cW * 100) + '%';
      overlay.style.top  = ((parseFloat(overlay.style.top)  || 0) + dy / cH * 100) + '%';
    });
  }

  function observePosition(targetEl, capturedRect = null) {
    function updatePosition() {
      if (!overlayContainer) return;
      const rect = targetEl.getBoundingClientRect();
      const containerTop = capturedRect ? rect.top + capturedRect.offsetY : rect.top;
      const containerHeight = capturedRect ? capturedRect.height : rect.height;
      Object.assign(overlayContainer.style, {
        top: containerTop + 'px',
        left: rect.left + 'px',
        width: rect.width + 'px',
        height: containerHeight + 'px',
      });
    }
    updatePosition();
    const resizeObserver = new ResizeObserver(() => updatePosition());
    resizeObserver.observe(targetEl);
    const scrollHandler = () => updatePosition();
    window.addEventListener('scroll', scrollHandler, { passive: true });
    window.addEventListener('resize', scrollHandler, { passive: true });

    // マウス位置でリロードボタンを表示/非表示
    let reloadHideTimer = null;
    const mouseMoveHandler = (e) => {
      if (!overlayContainer) return;
      const btn = overlayContainer.querySelector('.mut-reload-btn');
      if (!btn) return;
      const r = targetEl.getBoundingClientRect();
      const inRect = e.clientX >= r.left && e.clientX <= r.right &&
                     e.clientY >= r.top  && e.clientY <= r.bottom;
      if (inRect) {
        clearTimeout(reloadHideTimer);
        btn.classList.add('mut-reload-visible');
      } else {
        clearTimeout(reloadHideTimer);
        reloadHideTimer = setTimeout(() => btn.classList.remove('mut-reload-visible'), 300);
      }
    };
    document.addEventListener('mousemove', mouseMoveHandler, { passive: true });

    overlayContainer._cleanup = () => {
      resizeObserver.disconnect();
      window.removeEventListener('scroll', scrollHandler);
      window.removeEventListener('resize', scrollHandler);
      document.removeEventListener('mousemove', mouseMoveHandler);
      clearTimeout(reloadHideTimer);
    };
  }

  function toggleOverlays() {
    if (!overlayContainer) return;
    overlaysVisible = !overlaysVisible;
    overlayContainer.style.display = overlaysVisible ? '' : 'none';
    // オーバーレイを非表示にしても span は DOM に残ったままなので mouseout が
    // 起きずポップアップだけ残る（Finding 4 と同種）。currentGlossDefs/currentGlossTerms は
    // 再表示時に下線を復活させる必要があるためリセットしない（再レビュー Minor）
    if (!overlaysVisible) hideGlossPopup();
  }

  function clearOverlays() {
    clearPanelDebug();
    _lastPanelGroups = null;
    // glossPopupEl は overlayContainer の外（getUIParent() 直下）にあるため、
    // overlayContainer を消しても連動して消えない。カーソル下から要素が消えても
    // mouseout は確実には発火しないため、ここで明示的に消して孤立させない。
    // currentGlossDefs/currentGlossTerms も同時にリセットし、SPA遷移後に前ページの
    // キャラ解説が残らないようにする（最終レビュー Important 4）
    hideGlossPopup();
    currentGlossDefs = {};
    currentGlossTerms = [];
    if (overlayContainer) {
      if (overlayContainer._cleanup) overlayContainer._cleanup();
      overlayContainer.remove();
      overlayContainer = null;
    }
    const toggleBtn = document.getElementById('mut-btn-toggle');
    const clearBtn = document.getElementById('mut-btn-clear');
    const modeBtn = document.getElementById('mut-btn-mode');
    const debugBtn = document.getElementById('mut-btn-debug');
    if (toggleBtn) toggleBtn.style.display = 'none';
    if (clearBtn) clearBtn.style.display = 'none';
    if (modeBtn) modeBtn.style.display = 'none';
    if (debugBtn) debugBtn.style.display = 'none';
    // 翻訳が無くなった＝ページ遷移やクリア。次の操作に備えて開く。
    // ただし自動翻訳中は数百ms後にまた翻訳が出るので、開閉のちらつきを避けて畳んだままにする
    if (!autoTranslate) setToolbarCollapsed(false);
  }

  function toggleAutoTranslate() {
    autoTranslate = !autoTranslate;
    const btn = document.getElementById('mut-btn-auto');
    if (!btn) return;
    btn.classList.toggle('mut-btn-active', autoTranslate);
    btn.title = autoTranslate ? '自動翻訳: ON（クリックでOFF）' : '自動翻訳: OFF（クリックでON）';
    if (autoTranslate && !overlayContainer && !isTranslating) {
      scheduleAutoTranslate();
    }
  }

  function scheduleAutoTranslate() {
    clearTimeout(autoTranslateTimer);
    // 画像が完全にロードされるまで少し待ってから翻訳を実行
    autoTranslateTimer = setTimeout(() => {
      translateCurrentPage();
    }, 600);
  }

  // ============================================================
  // 通知
  // ============================================================
  let contextInvalidatedShown = false;
  function handleContextInvalidated() {
    if (contextInvalidatedShown) return;
    contextInvalidatedShown = true;
    stopPrefetchKeepAlive();
    showNotification('拡張機能が更新されました。ページを再読み込みしてください。', 'error');
  }

  function showNotification(message, type = 'info') {
    let notif = document.getElementById('mut-notification');
    if (!notif) {
      notif = document.createElement('div');
      notif.id = 'mut-notification';
      getUIParent().appendChild(notif);
    }
    notif.textContent = message;
    notif.className = `mut-notif-${type}`;
    notif.classList.add('mut-notif-show');
    clearTimeout(notif._timer);
    if (type !== 'error') {
      notif._timer = setTimeout(() => notif.classList.remove('mut-notif-show'), 4000);
    }
  }

  // ============================================================
  // UI配置
  // ============================================================
  function getUIParent() {
    // showModal()で開いたdialogはtop-layerを使うため、body配置のUIが隠れる。
    // 条件は :modal に限る。dialog[open] だと、リーダーが開いたまま
    // visibility:hidden で伏せている非モーダル dialog まで拾ってしまい、
    // その配下に置いた UI が visibility を継承して不可視になる（実機で発生）
    return document.querySelector('dialog:modal') || document.body;
  }

  // ============================================================
  // 汎用ページ遷移検知
  // ============================================================
  function startUniversalPageWatcher() {
    // URL変化を検知（念のため: Marvel等でのSPA遷移に対応）
    const onUrlChange = () => {
      clearOverlays();
      isTranslating = false;
      lastQueueKey = '';
      if (autoTranslate) scheduleAutoTranslate();
    };
    addWindowListener('popstate', onUrlChange);
    addWindowListener('hashchange', onUrlChange);

    // Blob URL img / SVG image 要素の新規追加を監視
    // ※ Kindleはページをめくるたびに新しいBlob URL imgを3〜4件DOM追加する
    // ※ Marvel ULはページ遷移時に SVG <image> 要素を削除→新規追加で入れ替える
    let clearTimer = null;
    const bodyObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          const hasBlobImg =
            (node.tagName === 'IMG' && node.src?.startsWith('blob:')) ||
            node.querySelector?.('img[src^="blob:"]');
          // SVG image要素の追加（オーバーレイ表示中 or 自動翻訳ON のみ反応して誤発火を防ぐ）
          const hasSvgImage = (overlayContainer || autoTranslate) && (
            node.tagName?.toLowerCase() === 'image' ||
            !!node.querySelector?.('image')
          );
          if (hasBlobImg || hasSvgImage) {
            // デバウンス: 複数追加を1回のclearにまとめる
            clearTimeout(clearTimer);
            clearTimer = setTimeout(() => {
              clearOverlays();
              isTranslating = false;
              lastQueueKey = '';
              if (autoTranslate) scheduleAutoTranslate();
            }, 100);
            return;
          }
        }
      }
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true });
    trackObserver(bodyObserver);

    // SVG image要素のhref変化を監視（Marvel等でのSPA内ページ遷移に対応）
    // ※ MutationObserver の attributeFilter は xlink:href を直接監視できないブラウザもあるため
    //   href と xlink:href の両方を指定し、SVG image要素のみでclearする
    const svgObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.target.tagName?.toLowerCase() === 'image') {
          clearOverlays();
          isTranslating = false;
          lastQueueKey = '';
          if (autoTranslate) scheduleAutoTranslate();
          return;
        }
      }
    });
    svgObserver.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['href', 'xlink:href'],
    });
    trackObserver(svgObserver);

    // 通常img要素のsrc変化を監視（ComicBookPlus等のimg.src直接書き換えに対応）
    // ※ turnpage() は document.getElementById("maincomic").src を直接書き換えてページ遷移する
    const imgSrcObserver = new MutationObserver((mutations) => {
      // 翻訳オーバーレイ表示中 or 自動翻訳ON のみ反応（遅延ロードやバナー差し替えによる誤発火を防ぐ）
      if (!overlayContainer && !autoTranslate) return;
      for (const m of mutations) {
        if (m.target.tagName === 'IMG') {
          const rect = m.target.getBoundingClientRect();
          if (rect.width > 200 && rect.height > 200) {
            clearOverlays();
            isTranslating = false;
            lastQueueKey = '';
            if (autoTranslate) scheduleAutoTranslate();
            return;
          }
        }
      }
    });
    imgSrcObserver.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
    trackObserver(imgSrcObserver);

    // dialog[open]の変化を監視してtoolbarを適切な親に移動
    // ※ showModal()で開いたdialogはtop-layerを使うためbody配置のUIが隠れる
    const dialogWatcher = new MutationObserver(() => {
      if (!toolbar) return;
      const parent = document.querySelector('dialog[open]') || document.body;
      if (toolbar.parentElement !== parent) {
        parent.appendChild(toolbar);
      }
    });
    dialogWatcher.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    trackObserver(dialogWatcher);
  }

  // ============================================================
  // 初期化
  // ============================================================
  function init() {
    createToolbar();
    startUniversalPageWatcher();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // 先読み中のService Worker Keepalive（4.2秒待機中のスリープ防止）
  let prefetchKeepAliveId = null;
  let prefetchKeepAliveTimeout = null;

  function startPrefetchKeepAlive() {
    if (prefetchKeepAliveId) return;
    prefetchKeepAliveId = setInterval(() => {
      try { chrome.runtime.sendMessage({ type: 'KEEP_ALIVE' }).catch(() => {}); }
      catch { stopPrefetchKeepAlive(); handleContextInvalidated(); }
    }, 10000);
    // 安全弁: 5分後に強制停止
    prefetchKeepAliveTimeout = setTimeout(stopPrefetchKeepAlive, 5 * 60 * 1000);
  }

  function stopPrefetchKeepAlive() {
    clearInterval(prefetchKeepAliveId);
    clearTimeout(prefetchKeepAliveTimeout);
    prefetchKeepAliveId = null;
    prefetchKeepAliveTimeout = null;
  }

  // background.js からのメッセージ受信
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'SITE_DISABLED') {
      // サイトがホワイトリストから削除された → UI全撤去
      clearOverlays();
      stopPrefetchKeepAlive();
      if (toolbar) { toolbar.remove(); toolbar = null; }
      const bar = document.getElementById('mut-prefetch-bar');
      if (bar) bar.remove();
      const notif = document.getElementById('mut-notification');
      if (notif) notif.remove();
      // document へのリスナーを外してからフラグを戻す。順序が逆でも動くが、
      // 外し忘れると再注入のたびにリスナーが積み上がる
      runTeardown();
      // 再有効化時に再注入できるようフラグをリセット
      window.__dougInitialized = false;
      return;
    }

    // 用語抽出で新語が増えた → 解説を取り直して描画済みオーバーレイを貼り直す。
    // 抽出は翻訳の完了後に走るので、これが無いと今読んでいるページの新出語には
    // 次の翻訳まで下線が付かない。applyGlossToRenderedOverlays は冪等なので、
    // 既に下線が付いている語を二重に包むことはない
    if (message.type === 'GLOSSARY_UPDATED') {
      const p = message.payload || {};
      if (p.seriesId) triggerGlossLoad(p.seriesId, p.seriesName || '');
      return;
    }

    // 解説が 1 語できるたびに届く。1 語あたり約 1.9 秒（Wikipedia 取得 + Nano 要約）
    // かかるため、バッチ全体を待つと 13 語で 8〜9 秒どの下線も出ない。
    // 届いたぶんだけ即座に反映する（applyGlossToRenderedOverlays は冪等）
    if (message.type === 'GLOSS_DEFS_PARTIAL') {
      const p = message.payload || {};
      if (!p.term || !p.def || !currentGlossLangMap) return;
      currentGlossDefs = { ...currentGlossDefs, [p.term]: p.def };
      currentGlossTerms = buildGlossTermList(currentGlossDefs, currentGlossLangMap);
      applyGlossToRenderedOverlays();
      return;
    }

    if (message.type === 'PRELOAD_PROGRESS') {
      const bar = document.getElementById('mut-prefetch-bar');
      const fill = document.getElementById('mut-prefetch-fill');
      if (!bar || !fill) return;

      const { state, current, total } = message;
      if (total <= 0) return;

      if (state === 'active') {
        startPrefetchKeepAlive();
        fill.style.background = '';  // 白（CSS既定）に戻す
        bar.style.display = '';
        bar.style.opacity = '';
        bar.classList.add('mut-prefetch-active');
        const pct = Math.round((current / total) * 100);
        fill.style.width = Math.max(pct, 2) + '%';
      }

      if (state === 'done') {
        stopPrefetchKeepAlive();
        fill.style.width = '100%';
        bar.classList.remove('mut-prefetch-active');
        setTimeout(() => {
          bar.style.opacity = '0';
          setTimeout(() => {
            bar.style.display = 'none';
            bar.style.opacity = '';
            fill.style.width = '0%';
          }, 400);
        }, 800);
      }
    }
  });
})();
