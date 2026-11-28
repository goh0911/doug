// 描画された吹き出し（矩形）同士の重なりを押し広げて解消する（pure 関数。chrome.* / DOM は持ち込まない）
//
// renderOverlays の重なり検出は「枠（bbox を拡大したもの）」を縦に縮めるだけで、
// その後 fitAllOverlayText が枠の高さ・幅を広げるし、可視の吹き出しは枠の中央に fit-content で
// 置かれるため、画面に出る矩形の重なりは誰も見ていなかった。ここでは描画後の実矩形を受け取り、
// 重なる組を「移動量が小さい軸」で押し離す。
// content.js は Classic Script のため import できず、同内容のコピーを置く（copy-sync.test.js が突き合わせる）。

/**
 * @param {{x:number,y:number,w:number,h:number,fixed?:boolean}[]} rects 吹き出しの矩形（コンテナ左上基準の px）。fixed は動かさない
 * @param {{w:number,h:number}} bounds コンテナの大きさ（矩形はこの内側に収める）
 * @param {{gap?:number,maxShift?:number,iterations?:number}} [opts] gap: 最小の隙間 px / maxShift: 元位置からの移動量の上限 px / iterations: 反復回数の上限
 * @returns {{dx:number,dy:number}[]} 各矩形の移動量（入力は変更しない）
 */
export function separateRects(rects, bounds, opts = {}) {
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
