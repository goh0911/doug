// preload.js - 先読み翻訳（キュー制御）

import { getSettings } from './settings.js';
import { PROVIDER_KEY_MAP, handleImageTranslation } from './translate.js';
import { getCachedTranslation } from './cache.js';
import { fetchImageAsDataUrl } from './image.js';
import { isAllowedImageUrl } from './utils/url-utils.js';
import { parseImageDims, getImageDimsFromDataUrl, isTooSmallForPrefetch } from './utils/image-dims.js';

let preloadQueue = [];         // 翻訳待ちURL配列
let preloadProcessing = false; // 処理ループ実行中フラグ
let preloadTabId = null;       // 先読みリクエスト元のタブID
let preloadTotal = 0;          // キュー全体の件数
let preloadProcessed = 0;      // 処理済み件数
const prefetchedImages = new Map(); // 先行fetch済み画像 Map<url, dataUrl>
const PRELOAD_CONCURRENCY = 1;      // 並列翻訳数（Gemini無料枠15RPM対応のため直列）
const PRELOAD_MAX_QUEUE = 50;       // キュー上限
const PRELOAD_SESSION_KEY = 'doug-preload-session'; // SW再起動跨ぎのセッション保存キー
const PRELOAD_ALARM = 'doug-preload';               // chrome.alarms キー
let preloadDebounceTimer = null;    // デバウンス用タイマー

// SW再起動に備えてキュー状態をセッションストレージに保存
async function savePreloadSession() {
  try {
    await chrome.storage.session.set({
      [PRELOAD_SESSION_KEY]: {
        queue: preloadQueue.slice(),
        tabId: preloadTabId,
        total: preloadTotal,
        processed: preloadProcessed,
      },
    });
  } catch { /* 無視 */ }
}

// セッション保存とバックアップアラームをクリア
async function clearPreloadSession() {
  try {
    await chrome.storage.session.remove(PRELOAD_SESSION_KEY);
    await chrome.alarms.clear(PRELOAD_ALARM);
  } catch { /* 無視 */ }
}

// SW再起動後にアラームから呼び出され、セッション状態を復元して再開する
export async function resumePreloadQueue() {
  try {
    const data = await chrome.storage.session.get(PRELOAD_SESSION_KEY);
    const session = data[PRELOAD_SESSION_KEY];
    if (!session || !session.queue || session.queue.length === 0) return;
    preloadQueue = session.queue;
    preloadTabId = session.tabId;
    preloadTotal = session.total;
    preloadProcessed = session.processed;
    prefetchedImages.clear();
    if (!preloadProcessing) {
      preloadProcessing = true;
      processPreloadQueue();
    }
  } catch { /* 無視 */ }
}

export async function handlePreloadQueue(imageUrls, tabId) {
  if (!imageUrls || imageUrls.length === 0) return;
  // prefetch OFF なら何もしない（進捗バーも表示しない）
  const settings = await getSettings();
  if (!settings.prefetch) {
    clearTimeout(preloadDebounceTimer);
    return;
  }
  // Blob URLはbackground.jsからfetchできないため除外
  const normalUrls = imageUrls.filter(u => isAllowedImageUrl(u));
  if (normalUrls.length === 0) return;
  // キュー上限を超えるURLは切り捨て
  const clampedUrls = normalUrls.slice(0, PRELOAD_MAX_QUEUE);
  // デバウンス: 短時間の連続呼び出しを抑制（最後の呼び出しから500ms後に実行）
  clearTimeout(preloadDebounceTimer);
  preloadDebounceTimer = setTimeout(() => {
    // キューを置換 + 進捗リセット + 先行fetchキャッシュクリア + 古いセッションをクリア
    preloadQueue = clampedUrls;
    preloadTabId = tabId;
    preloadTotal = clampedUrls.length;
    preloadProcessed = 0;
    prefetchedImages.clear();
    clearPreloadSession();
    sendPreloadProgress('active');
    // 処理ループ未実行なら開始（実行中なら既存ループが新キューを処理）
    if (!preloadProcessing) {
      preloadProcessing = true; // 二重起動を確実に防ぐため呼び出し前にセット
      processPreloadQueue();
    }
  }, 500);
}

async function processPreloadQueue() {
  preloadProcessing = true;

  try {
    const settings = await getSettings();
    if (!settings.prefetch) return;

    const provider = settings.apiProvider || 'gemini';
    if (provider !== 'ollama') {
      const apiKey = settings[PROVIDER_KEY_MAP[provider]];
      if (!apiKey) return;
    }

    let isFirstBatch = true;

    while (preloadQueue.length > 0) {
      // キューから最大PRELOAD_CONCURRENCY件を取り出す
      const batch = preloadQueue.splice(0, PRELOAD_CONCURRENCY);

      // 次のバッチの画像を先行fetchする（現在処理中でないもの）
      const nextUrls = preloadQueue.slice(0, PRELOAD_CONCURRENCY);
      for (const nextUrl of nextUrls) {
        if (!prefetchedImages.has(nextUrl)) {
          // 先行fetchを非同期で開始（awaitしない）
          fetchImageAsDataUrl(nextUrl)
            .then(dataUrl => { prefetchedImages.set(nextUrl, dataUrl); })
            .catch(() => { /* 先行fetchの失敗は無視 */ });
        }
      }

      // リクエスト間ディレイ（初回以外）: Gemini無料枠15RPM制限に対応（4200ms = 余裕を持って14RPM）
      // SW再起動に備えてセッション保存 + バックアップアラームを設定（4.2s経過後にクリア）
      if (!isFirstBatch) {
        await savePreloadSession();
        chrome.alarms.create(PRELOAD_ALARM, { delayInMinutes: 1 }); // SW再起動時の復帰用バックアップ
        await new Promise(r => setTimeout(r, 4200));
        chrome.alarms.clear(PRELOAD_ALARM).catch(() => {});
      }
      isFirstBatch = false;

      // バッチ内の各アイテムを並列実行
      const promises = batch.map(url => processPreloadItem(url, settings));
      await Promise.allSettled(promises);
    }

  } finally {
    prefetchedImages.clear();
    preloadProcessed = preloadTotal; // キュー置換によるカウントズレを補正して必ず100%で終了
    sendPreloadProgress('done');
    preloadProcessing = false;
    clearPreloadSession().catch(() => {});
  }
}

// 先読みキューの1アイテムを処理
async function processPreloadItem(url, settings) {
  const shortUrl = url.split('/').pop()?.split('?')[0] || url;
  try {
    // キャッシュ済みならスキップ（進捗は進める）
    const preloadProvider = settings.apiProvider || 'gemini';
    const preloadModelMap = {
      gemini: settings.geminiModel || 'gemini-4-hydrogen',
      claude: settings.claudeModel || 'claude-haiku-5-5',
      openai: settings.openaiModel || 'gpt-6.1-terra',
      ollama: settings.ollamaModel || 'qwen3.6:35b-a3b',
    };
    const existing = await getCachedTranslation(url, settings.targetLang, preloadProvider, preloadModelMap[preloadProvider] || '');
    if (existing) {
      preloadProcessed++;
      sendPreloadProgress('active');
      return;
    }

    // 先行fetch済みの画像があればそれを使う、なければfetch
    let imageData;
    if (prefetchedImages.has(url)) {
      imageData = prefetchedImages.get(url);
      prefetchedImages.delete(url);
    } else {
      imageData = await fetchImageAsDataUrl(url);
    }

    // 縮小版（長辺が小さい画像）は読み取りが崩れ、その訳が原寸ページのキャッシュキーに入ってしまうので翻訳しない
    const realDims = parseImageDims(imageData);
    if (isTooSmallForPrefetch(realDims)) {
      console.warn(`[Doug preload] 小さい画像のため先読みを見送り: ${shortUrl} (${realDims.width}x${realDims.height})`);
      preloadProcessed++;
      sendPreloadProgress('active');
      return;
    }
    const dims = getImageDimsFromDataUrl(imageData);
    await handleImageTranslation(imageData, url, dims, { prefetch: true });
  } catch (err) {
    console.warn(`[Doug preload] エラー: ${shortUrl}`, err.message);
  }

  preloadProcessed++;
  sendPreloadProgress('active');
}

function sendPreloadProgress(state) {
  if (!preloadTabId) return;
  chrome.tabs.sendMessage(preloadTabId, {
    type: 'PRELOAD_PROGRESS',
    state,
    current: preloadProcessed,
    total: preloadTotal,
  }).catch(() => {});
}
