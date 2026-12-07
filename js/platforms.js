// プラットフォーム（検索ボタンの飛び先と、読み取りルール）
// アプリは検索画面を開くだけ。各サービスへ自動でデータを取りに行く事はしない。
//
// 読み取りルール（rules）
//   soldMark : 'triangle' = サムネイル左上の赤い三角を色と形で判定
//              'text'     = 読み取った文字に soldWords のどれかがあれば SOLD
//              'both'     = どちらか一方で SOLD
//   soldWords: 'text' / 'both' の時に使う言葉
//   pricePrefer: 価格の行が複数ある時に優先する言葉（例：ヤフオクの「現在」）
//   skipWords: 商品名から外す行の言葉（送料・入札数など）

export const PLATFORMS = [
  {
    id: 'mercari', name: 'メルカリ', short: 'メルカリ',
    url: 'https://jp.mercari.com/search?keyword={q}',
    rules: { soldMark: 'triangle', soldWords: ['SOLD'], pricePrefer: [], skipWords: [] },
  },
  {
    id: 'yfleamarket', name: 'ヤフーフリマ', short: 'ヤフーフリマ',
    url: 'https://paypayfleamarket.yahoo.co.jp/search/{q}',
    rules: { soldMark: 'both', soldWords: ['SOLD', '売り切れ', '売切'], pricePrefer: [], skipWords: [] },
  },
  {
    id: 'rakuma', name: '楽天ラクマ', short: 'ラクマ',
    url: 'https://fril.jp/s?query={q}',
    rules: { soldMark: 'both', soldWords: ['SOLD', 'SOLD OUT', '売り切れ', '売切'], pricePrefer: [], skipWords: [] },
  },
  {
    id: 'yauction', name: 'ヤフオク', short: 'ヤフオク',
    url: 'https://auctions.yahoo.co.jp/search/search?p={q}',
    rules: { soldMark: 'text', soldWords: ['落札', '終了'], pricePrefer: ['落札', '現在'], skipWords: ['入札', '残り', '即決'] },
  },
];

export const OTHER_ID = 'other';
const GENERIC_RULES = { soldMark: 'both', soldWords: ['SOLD', '売り切れ', '売切', '落札', '終了'], pricePrefer: [], skipWords: [] };

function lsGet(k, d) { try { return localStorage.getItem(k) ?? d; } catch (_) { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }

// 「その他」ボタン（設定で名前と検索URLを登録）
export function getOther() {
  try { return JSON.parse(lsGet('otherPlatform', 'null')) || { name: '', url: '' }; } catch (_) { return { name: '', url: '' }; }
}
export function setOther(o) { lsSet('otherPlatform', JSON.stringify({ name: (o.name || '').trim(), url: (o.url || '').trim() })); }

export function allPlatforms() {
  const o = getOther();
  return [...PLATFORMS, { id: OTHER_ID, name: o.name || 'その他', short: o.name || 'その他', url: o.url || '', rules: GENERIC_RULES, custom: true }];
}

export function platformById(id) {
  return allPlatforms().find(p => p.id === id) || PLATFORMS[0];
}

// 古いデータ（v1.4.0 まで）は platform が無いのでメルカリ扱い
export function platformOf(rec) { return (rec && rec.platform) || 'mercari'; }

export function platformLabel(id) {
  if (!id) return PLATFORMS[0].short;
  const p = allPlatforms().find(x => x.id === id);
  return p ? p.short : id;
}

export function searchURL(p, q) {
  if (!p || !p.url) return '';
  const enc = encodeURIComponent(q || '');
  if (p.url.includes('{q}')) return p.url.split('{q}').join(enc);
  return p.url + enc; // {q} が無い時は末尾に付ける
}

export function textHasSold(raw, rules) {
  const t = (raw || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
  return (rules.soldWords || []).some(w => t.includes(w.normalize('NFKC').replace(/\s+/g, '').toUpperCase()));
}
