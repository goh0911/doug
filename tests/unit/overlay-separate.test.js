// tests/unit/overlay-separate.test.js
// 描画された吹き出し同士の重なりを押し広げる separateRects の検証。
import { describe, it, expect } from 'vitest';
import { separateRects } from '../../utils/overlay-separate.js';

const BOUNDS = { w: 1264, h: 1900 };

function apply(rects, shifts) {
  return rects.map((r, i) => ({ ...r, x: r.x + shifts[i].dx, y: r.y + shifts[i].dy }));
}
function overlapping(a, b) {
  return Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x)
    && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);
}
function anyOverlap(rects) {
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++)
      if (overlapping(rects[i], rects[j])) return true;
  return false;
}

describe('separateRects', () => {
  it('重なっていなければ動かさない', () => {
    const rects = [{ x: 0, y: 0, w: 100, h: 50 }, { x: 200, y: 0, w: 100, h: 50 }];
    expect(separateRects(rects, BOUNDS)).toEqual([{ dx: 0, dy: 0 }, { dx: 0, dy: 0 }]);
  });

  it('縦に重なる 2 つは縦方向に離れ、隙間 gap を確保する', () => {
    const rects = [{ x: 100, y: 100, w: 200, h: 80 }, { x: 110, y: 150, w: 200, h: 80 }];
    const out = apply(rects, separateRects(rects, BOUNDS, { gap: 3 }));
    expect(overlapping(out[0], out[1])).toBe(false);
    expect(out[1].y - (out[0].y + out[0].h)).toBeGreaterThanOrEqual(3 - 1e-9);
    expect(out[0].x).toBe(100); // 重なりの小さい縦軸だけで解消する
  });

  it('横に重なる 2 つは横方向に離れる', () => {
    const rects = [{ x: 100, y: 100, w: 100, h: 200 }, { x: 180, y: 110, w: 100, h: 200 }];
    const shifts = separateRects(rects, BOUNDS);
    const out = apply(rects, shifts);
    expect(overlapping(out[0], out[1])).toBe(false);
    expect(shifts[0].dy).toBe(0);
    expect(shifts[1].dy).toBe(0);
  });

  it('fixed（手動で置いた吹き出し）は動かさず、相手だけが全量動く', () => {
    const rects = [{ x: 100, y: 100, w: 200, h: 80, fixed: true }, { x: 100, y: 150, w: 200, h: 80 }];
    const shifts = separateRects(rects, BOUNDS);
    expect(shifts[0]).toEqual({ dx: 0, dy: 0 });
    expect(overlapping(apply(rects, shifts)[0], apply(rects, shifts)[1])).toBe(false);
  });

  it('fixed が範囲外にあっても clamp で動かさない', () => {
    const rects = [{ x: -20, y: -10, w: 100, h: 50, fixed: true }];
    expect(separateRects(rects, BOUNDS)).toEqual([{ dx: 0, dy: 0 }]);
  });

  it('コンテナの外へは押し出さない', () => {
    const rects = [{ x: 0, y: 0, w: 200, h: 80 }, { x: 0, y: 40, w: 200, h: 80 }];
    const out = apply(rects, separateRects(rects, BOUNDS));
    for (const r of out) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(BOUNDS.w);
      expect(r.y + r.h).toBeLessThanOrEqual(BOUNDS.h);
    }
    expect(overlapping(out[0], out[1])).toBe(false);
  });

  it('元位置からの移動量は maxShift を超えない（解消しきれなくても離れすぎない）', () => {
    const rects = [{ x: 100, y: 100, w: 200, h: 200 }, { x: 100, y: 100, w: 200, h: 200 }];
    const shifts = separateRects(rects, BOUNDS, { maxShift: 20 });
    for (const s of shifts) {
      expect(Math.abs(s.dx)).toBeLessThanOrEqual(20 + 1e-9);
      expect(Math.abs(s.dy)).toBeLessThanOrEqual(20 + 1e-9);
    }
  });

  it('完全に同じ位置の 2 つも離れる（並びの早い方が左／上）', () => {
    const rects = [{ x: 300, y: 300, w: 100, h: 100 }, { x: 300, y: 300, w: 100, h: 100 }];
    const out = apply(rects, separateRects(rects, BOUNDS));
    expect(overlapping(out[0], out[1])).toBe(false);
    expect(out[0].y).toBeLessThan(out[1].y);
  });

  it('入力を書き換えない', () => {
    const rects = [{ x: 100, y: 100, w: 200, h: 80 }, { x: 110, y: 150, w: 200, h: 80 }];
    const snapshot = JSON.parse(JSON.stringify(rects));
    separateRects(rects, BOUNDS);
    expect(rects).toEqual(snapshot);
  });

  it('空配列・1 件でも落ちない', () => {
    expect(separateRects([], BOUNDS)).toEqual([]);
    expect(separateRects([{ x: 1, y: 1, w: 10, h: 10 }], BOUNDS)).toEqual([{ dx: 0, dy: 0 }]);
  });

  // 2026-11-28 の Doctor Strange of Asgard #2 p.7 の中段パネルを再現した概算矩形
  // （スクリーンショットから読み取った見た目の位置。厳密な座標ではない）
  it('実ページ相当の密集（中段パネル 5 件 + 上段 2 件）で重なりが残らない', () => {
    const rects = [
      { x: 357, y: 735, w: 208, h: 120 }, // 「ストレンジ」「ストレンジ」…
      { x: 273, y: 800, w: 120, h: 105 }, // ストレンジです
      { x: 350, y: 900, w: 230, h: 150 }, // ちゃんと発音できていますよ
      { x: 562, y: 837, w: 140, h: 160 }, // お前はドクター・ちび…
      { x: 627, y: 910, w: 182, h: 108 }, // 別に、そこまで背は違わな
      { x: 710, y: 468, w: 225, h: 105 }, // ミッドガルドでは、十分な資格を…
      { x: 803, y: 543, w: 343, h: 135 }, // ヒルを扱う腕は確かだろうが…
    ];
    expect(anyOverlap(rects)).toBe(true); // 前提: 入力は重なっている
    const maxShift = Math.max(BOUNDS.w, BOUNDS.h) * 0.12;
    const shifts = separateRects(rects, BOUNDS, { maxShift });
    expect(anyOverlap(apply(rects, shifts))).toBe(false);
    for (const s of shifts) {
      expect(Math.abs(s.dx)).toBeLessThanOrEqual(maxShift + 1e-9);
      expect(Math.abs(s.dy)).toBeLessThanOrEqual(maxShift + 1e-9);
    }
  });
});
