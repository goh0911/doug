// 同じ画像パスに複数のバリアント URL がある場合の選別（pure 関数。chrome.* は持ち込まない）
//
// marvelcomicsapp.com は同じパスを `?type=b513_q60_webp&__token__=…`（334×513・q60 の縮小版）と
// `?__token__=…`（原寸 1665×2560）の 2 通りで読み込む。先読みは「パスごとに最初に見えた URL」を
// 使っていたため、縮小版を翻訳して原寸ページのキャッシュキー（クエリを捨てる）に保存し、
// 読み取りが崩れた訳（HOLT→HULK、`[...]` 混じり）が表示された。
// バリアントはパラメータを足す側なので、クエリのパラメータ数が少ない方を原寸とみなす。

/**
 * @param {string} url
 * @returns {number} クエリのパラメータ数
 */
export function queryParamCount(url) {
  try {
    return [...new URL(url).searchParams.keys()].length;
  } catch {
    const q = String(url).split('#')[0].split('?')[1];
    return q ? q.split('&').filter(Boolean).length : 0;
  }
}

/**
 * 同じパスの URL が複数見えたときに、先読みで使う方を返す。
 * パラメータ数が少ない方を優先し、同数なら先に見えた方（既存）を残す。
 * @param {string|undefined} existing 既に記録している URL
 * @param {string} candidate 新しく見えた URL
 * @returns {string}
 */
export function pickPreferredPageUrl(existing, candidate) {
  if (!existing) return candidate;
  return queryParamCount(candidate) < queryParamCount(existing) ? candidate : existing;
}
