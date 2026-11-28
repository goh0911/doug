// tests/unit/image-variant.test.js
// 同じパスの縮小版 URL と原寸 URL が両方見えるとき、原寸を先読みの対象に残す。
// 実測（2026-11-28, marvelcomicsapp.com 閲覧中の resource timing）:
//   同一パスが `?type=b513_q60_webp&__token__=…`（334x513）と `?__token__=…`（1665x2560）で読み込まれ、
//   28 パス中 20 パスで縮小版が先に見えた。
import { describe, it, expect } from 'vitest';
import { queryParamCount, pickPreferredPageUrl } from '../../utils/image-variant.js';

const BASE = 'https://dcp-content-phinf.pstatic.net/abc/def.webp';
const FULL = `${BASE}?__token__=exp=1~acl=/abc/*~hmac=aa`;
const SMALL = `${BASE}?type=b513_q60_webp&__token__=exp=1~acl=/abc/*~hmac=aa`;

describe('queryParamCount', () => {
  it('パラメータ数を数える', () => {
    expect(queryParamCount(BASE)).toBe(0);
    expect(queryParamCount(FULL)).toBe(1);
    expect(queryParamCount(SMALL)).toBe(2);
  });
  it('URL として解釈できない文字列でも数える', () => {
    expect(queryParamCount('/img/a.jpg?w=100&q=60')).toBe(2);
    expect(queryParamCount('/img/a.jpg')).toBe(0);
  });
});

describe('pickPreferredPageUrl', () => {
  it('縮小版が先に見えても、後から来た原寸に置き換わる（今回の不具合の再現）', () => {
    let kept = pickPreferredPageUrl(undefined, SMALL);
    expect(kept).toBe(SMALL);
    kept = pickPreferredPageUrl(kept, FULL);
    expect(kept).toBe(FULL);
  });
  it('原寸が先に見えたなら、後から来た縮小版では置き換わらない', () => {
    expect(pickPreferredPageUrl(FULL, SMALL)).toBe(FULL);
  });
  it('パラメータ数が同じなら先に見えた方を残す（従来動作）', () => {
    const other = `${BASE}?__token__=exp=2~acl=/abc/*~hmac=bb`;
    expect(pickPreferredPageUrl(FULL, other)).toBe(FULL);
  });
  it('初めて見る URL はそのまま採用する', () => {
    expect(pickPreferredPageUrl(undefined, FULL)).toBe(FULL);
    expect(pickPreferredPageUrl('', FULL)).toBe(FULL);
  });
  it('クエリの無い URL（他サイト）は従来どおり最初のものを残す', () => {
    expect(pickPreferredPageUrl(BASE, BASE)).toBe(BASE);
  });
});
