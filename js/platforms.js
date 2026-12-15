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
    rules: { soldMark: 'triangle', soldWords: ['SOLD'], pricePrefer: [], skipWords: [], minPrice: 300, maxPrice: 9999999, priceBadge: true },
  },
  {
    id: 'yfleamarket', name: 'ヤフーフリマ', short: 'ヤフーフリマ',
    url: 'https://paypayfleamarket.yahoo.co.jp/search/{q}',
    rules: { soldMark: 'both', soldWords: ['SOLD', '売り切れ', '売切'], pricePrefer: [], skipWords: [], minPrice: 100, maxPrice: 9999999 },
  },
  {
    id: 'rakuma', name: '楽天ラクマ', short: 'ラクマ',
    url: 'https://fril.jp/s?query={q}',
    rules: { soldMark: 'both', soldWords: ['SOLD', 'SOLD OUT', '売り切れ', '売切'], pricePrefer: [], skipWords: [], minPrice: 300, maxPrice: 9999999 },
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
export function setOther(o) { lsSet('otherPlatform', JSON.stringify({ name: (o.name || '').trim(), url: (o.url || '').trim(), sample: o.sample || '' })); }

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

// 「その他」の登録：そのサイトで一度検索した結果画面の URL を貼ってもらい、検索ワードの部分を見つけて {q} に置き換える。
// hint（取り込み画面に入っている検索ワード）が URL の中にあれば、そこを優先する。
const QUERY_KEYS = ['q', 'query', 'keyword', 'keywords', 'kw', 'k', 'p', 'search', 'search_query', 'searchword', 'word', 'words', 'text', 'term', 's', 'qt', 'sk'];

export function templateFromURL(pasted, hint) {
  const raw = String(pasted || '').trim().match(/https?:\/\/\S+/);
  if (!raw) throw new Error('URL が見つかりませんでした。そのサイトで一度検索して、結果画面の URL（https:// で始まる物）を貼ってください。');
  let u;
  try { u = new URL(raw[0]); } catch (e) { throw new Error('URL として読めませんでした: ' + raw[0]); }
  const dec = v => { try { return decodeURIComponent(String(v).replace(/\+/g, ' ')); } catch (_) { return String(v); } };
  const norm = v => dec(v).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const h = hint ? norm(hint) : '';
  const params = [...u.searchParams.entries()];
  const build = key => {
    const sp = new URLSearchParams(u.search);
    sp.set(key, '__Q__');
    return { url: u.origin + u.pathname + '?' + sp.toString().replace('__Q__', '{q}') + u.hash, word: dec(u.searchParams.get(key)), where: key };
  };
  // 1) 検索ワードと同じ値のパラメータ
  if (h) {
    const hit = params.find(([, v]) => norm(v) === h);
    if (hit) return build(hit[0]);
    // パスの中（例 /search/ポケモンカード）
    const segs = u.pathname.split('/');
    const i = segs.findIndex(sg => sg && norm(sg) === h);
    if (i >= 0) { segs[i] = '{q}'; return { url: u.origin + segs.join('/') + u.search + u.hash, word: dec(u.pathname.split('/')[i]), where: 'path' }; }
  }
  // 2) よくある検索パラメータ名
  for (const k of QUERY_KEYS) {
    const hit = params.find(([key, v]) => key.toLowerCase() === k && v && !/^\d+$/.test(v));
    if (hit) return build(hit[0]);
  }
  // 3) /search/ワード の形
  const m = u.pathname.match(/^(.*\/(?:search|s|q|keyword|list)\/)([^/]+)(\/?.*)$/i);
  if (m) return { url: u.origin + m[1] + '{q}' + m[3] + u.search + u.hash, word: dec(m[2]), where: 'path' };
  throw new Error('この URL の中に検索ワードの場所が見つかりませんでした。\n取り込み画面の検索ワードと同じ言葉でそのサイトを検索し、その結果画面の URL を貼ってください。\n\n' + u.href);
}
