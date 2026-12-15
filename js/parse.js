// 文字認識結果から商品名と価格を取り出す、副作用のない関数群（node でもテスト可能）。

const CJK = /[　-ヿ㐀-鿿豈-﫿＀-￯]/;

// tesseract の日本語認識は文字の間に空白を入れがちなので、日本語同士の間の空白を詰める。
export function tidyText(s) {
  if (!s) return '';
  let t = s.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  // 日本語文字に挟まれた空白、日本語と英数字の間の空白を削除
  for (let i = 0; i < 3; i++) {
    t = t.replace(/(\S) (\S)/g, (m, a, b) => (CJK.test(a) || CJK.test(b) ? a + b : m));
  }
  return t;
}

// 商品名＋価格で突き合わせるための正規化キー
export function normName(name) {
  return (name || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/(\.\.\.|…|‥)+$/, '');
}

export function itemKey(name, price) {
  return normName(name) + '|' + (Number.isFinite(price) ? price : '');
}

const YEN = '[¥￥半羊Y×X\\\\]';

// 文字列から価格らしき数値を取り出す。見つからなければ null。
export function priceFromText(text) {
  if (!text) return null;
  const t = text.normalize('NFKC').replace(/[，､、]/g, ',').replace(/\s+/g, '');
  // 1) ¥ 記号（誤認識含む）の直後の数字
  let m = t.match(new RegExp(YEN + '([0-9][0-9,.]*)'));
  if (m) {
    const v = toInt(m[1]);
    if (v !== null) return v;
  }
  // 2) 3桁区切りのカンマを含む数字
  m = t.match(/(\d{1,3}(?:[,.]\d{3})+)/);
  if (m) return toInt(m[1]);
  // 3) 3桁以上の数字だけの並び
  m = t.match(/(\d{3,7})/);
  if (m) return toInt(m[1]);
  return null;
}

function toInt(s) {
  // 「12,345」「12.345」(カンマの誤認識) → 12345。末尾の区切りは無視
  const cleaned = s.replace(/[,.]+$/, '');
  if (!/^\d{1,3}([,.]\d{3})*$|^\d+$/.test(cleaned)) {
    const digits = cleaned.replace(/[^\d]/g, '');
    if (!digits) return null;
    const v = parseInt(digits, 10);
    return v > 0 && v < 100000000 ? v : null;
  }
  const v = parseInt(cleaned.replace(/[,.]/g, ''), 10);
  return Number.isFinite(v) && v > 0 && v < 100000000 ? v : null;
}

// 価格行・付随情報（いいね数、送料込み等）など、商品名ではない行か
function isNoiseLine(t) {
  const n = t.normalize('NFKC').replace(/\s+/g, '');
  if (!n) return true;
  if (/^(送料込み?|送料無料|送料込\(出品者負担\)|いいね|♡|❤|SOLD|sold|\d+分前|\d+時間前|\d+日前|PR|広告)/.test(n)) return true;
  const letters = n.replace(/[0-9¥￥,.:%()\-+\s♡❤]/g, '');
  return letters.length <= 1;
}

// lines: [{text, h, y}] (h=行の高さ, y=上端)。価格行は「¥」付き、無ければ文字の大きい数字行。
export function parseLines(lines, rules) {
  const prefer = (rules && rules.pricePrefer) || [];
  const skip = (rules && rules.skipWords) || [];
  const ls = lines
    .map(l => ({ ...l, text: tidyText(l.text) }))
    .filter(l => l.text.length > 0)
    .sort((a, b) => a.y - b.y);
  let priceIdx = -1;
  let price = null;
  // プラットフォームの指定（例：ヤフオクの「現在」）がある行を最優先
  if (prefer.length) ls.forEach((l, i) => {
    if (priceIdx >= 0) return;
    const n = l.text.normalize('NFKC');
    if (prefer.some(w => n.includes(w))) {
      const v = priceFromText(n.replace(/^[^0-9¥￥]*/, ''));
      if (v !== null) { priceIdx = i; price = v; }
    }
  });
  // ¥ 付きの行を優先
  ls.forEach((l, i) => {
    if (priceIdx >= 0) return;
    const n = l.text.normalize('NFKC');
    if (new RegExp(YEN + '\\s*[0-9]').test(n)) {
      const v = priceFromText(n);
      if (v !== null) { priceIdx = i; price = v; }
    }
  });
  if (priceIdx < 0) {
    // 数字主体の行のうち、最も文字が大きい行
    let best = -1, bestH = 0;
    ls.forEach((l, i) => {
      const n = l.text.normalize('NFKC').replace(/\s/g, '');
      const digits = (n.match(/\d/g) || []).length;
      if (digits >= 3 && digits / n.length >= 0.5 && l.h > bestH) { best = i; bestH = l.h; }
    });
    if (best >= 0) { priceIdx = best; price = priceFromText(ls[best].text); }
  }
  const noise = t => isNoiseLine(t) || skip.some(w => t.normalize('NFKC').replace(/\s+/g, '').startsWith(w));
  const titleLines = ls.filter((l, i) => i !== priceIdx && (priceIdx < 0 || l.y < ls[priceIdx].y) && !noise(l.text));
  // 価格行より上に無い場合は、価格行以外の最初の行
  let nameParts = titleLines.map(l => l.text);
  if (!nameParts.length) nameParts = ls.filter((l, i) => i !== priceIdx && !noise(l.text)).slice(0, 2).map(l => l.text);
  const name = tidyText(nameParts.join(' '));
  return { name, price, priceLine: priceIdx >= 0 ? ls[priceIdx] : null };
}

export function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

export function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function yen(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return '¥' + Math.round(v).toLocaleString('ja-JP');
}

// ---------- v1.10.0：価格は数字として厳密に読む・商品名の文字化けを見分ける ----------

const YEN_HEAD = /^[¥￥Y半羊]+/;

// 価格バッジの読み（「¥1,234」）を数字として取り出す。¥・数字・カンマ以外が混ざっていたら ok=false（読み直す）
export function strictPrice(text) {
  const t0 = (text || '').normalize('NFKC').replace(/\s+/g, '').replace(/[，､、]/g, ',');
  const yen = YEN_HEAD.test(t0);
  const t = t0.replace(YEN_HEAD, '').replace(/[.,]$/, '');
  if (!t) return { ok: false, value: null, yen, text: t0 };
  // 3桁区切り（カンマを点と読み違えた物も可）
  if (/^\d{1,3}([,.]\d{3})+$/.test(t)) return { ok: true, value: parseInt(t.replace(/[,.]/g, ''), 10), yen, text: t0 };
  // 区切り無しの数字（1,000未満、またはカンマを読み落とした物）
  if (/^\d{1,7}$/.test(t)) return { ok: true, value: parseInt(t, 10), yen, text: t0, noComma: t.length >= 4 };
  return { ok: false, value: null, yen, text: t0 };
}

// あり得る値段か（フリマごとの下限・上限）
export function plausiblePrice(v, rules) {
  const lo = (rules && rules.minPrice) || 1, hi = (rules && rules.maxPrice) || 99999999;
  return Number.isFinite(v) && v >= lo && v <= hi;
}

const BRANDS = /(CASIO|G-?SHOCK|BABY-?G|PRO ?TREK|OCEANUS|EDIFICE|SEIKO|CITIZEN|SONY|NIKE|ADIDAS|カシオ|[GＧ]ショック|ジーショック|ベビーG|セイコー|シチズン)/i;
// 英数字の型番（例 GA-100CB、GLX-5600、DW-5600UE-1JF、GW-M5610U-1JF）
const MODEL = /\b[A-Z]{1,5}-?[A-Z]{0,3}\d{2,5}[A-Z0-9]{0,6}(?:-[A-Z0-9]{1,6}){0,2}\b/g;

export function modelTokens(s) {
  return ((s || '').normalize('NFKC').toUpperCase().match(MODEL) || []).filter(t => /\d/.test(t) && /[A-Z]/.test(t));
}
export function hasBrand(s) { return BRANDS.test((s || '').normalize('NFKC')); }

// 文字の種類（文字化けの判定用）
function kind(ch) {
  if (/[一-鿿㐀-䶿々〆]/.test(ch)) return 'K';
  if (/[ぁ-ゖ]/.test(ch)) return 'H';
  if (/[ァ-ヺー]/.test(ch)) return 'T';
  if (/[A-Za-z]/.test(ch)) return 'A';
  if (/[0-9]/.test(ch)) return 'D';
  if (/[\-\/・【】()\[\]「」『』〔〕+&.,'!?！？%×]/.test(ch)) return 'P'; // 商品名によく出る記号
  return 'X'; // それ以外の記号（| ~ ^ _ * = < > { } など）
}

// 商品名が文字化けしているか。{ garbled, why, score }
// 記号の割合・1文字ごとに文字の種類が入れ替わる割合・意味の無い仮名の並びで判定し、型番やブランド名が読めていれば甘くする
export function garbleCheck(name) {
  const s = (name || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const t = s.replace(/\s/g, '');
  if (t.length < 2) return { garbled: false, empty: true, why: '空', score: 0 };
  const ks = [...t].map(kind);
  const n = ks.length;
  const sym = ks.filter(k => k === 'X').length / n;
  let sw = 0; for (let i = 1; i < n; i++) if (ks[i] !== ks[i - 1] && !(ks[i] === 'D' && ks[i - 1] === 'A') && !(ks[i] === 'A' && ks[i - 1] === 'D') && ks[i] !== 'P' && ks[i - 1] !== 'P') sw++;
  const switchRate = sw / Math.max(1, n - 1);
  const hira = ks.filter(k => k === 'H').length / n;
  // 同じ仮名・同じ字が続く（ミミミ、ででで）
  const repeats = (t.match(/([ぁ-ゖァ-ヺ一-鿿])\1/g) || []).length;
  // 1文字だけの断片が多い（空白で区切った語のうち1文字の物）
  const words = s.split(' ').filter(Boolean);
  const single = words.filter(w => w.length === 1 && !/[0-9A-Za-z]/.test(w)).length / Math.max(1, words.length);
  const known = modelTokens(s).length > 0 || hasBrand(s);
  // ひらがなと英数字が空白なしで接している（「ぴのG」「にに-M」）
  let adjHL = 0; for (let i = 1; i < n; i++) { const a = ks[i - 1], b = ks[i]; if ((a === 'H' && (b === 'A' || b === 'D')) || (b === 'H' && (a === 'A' || a === 'D'))) adjHL++; }
  // カタカナ・英字に挟まれた1文字だけの漢字（「カシオ人ショック」）
  let isoK = 0; for (let i = 1; i < n - 1; i++) if (ks[i] === 'K' && ks[i - 1] !== 'K' && ks[i + 1] !== 'K' && /[TAD]/.test(ks[i - 1]) && /[TAD]/.test(ks[i + 1])) isoK++;
  // 大文字と小文字が入り混じった英字（「VECEmOmIIE」「CQnnmpPP」）
  const mixCase = (s.match(/[A-Za-z]{3,}/g) || []).filter(w => /[a-z][A-Z]|[A-Z]{2}[a-z]/.test(w)).length;
  const per10 = 10 / Math.max(10, n);
  let score = sym * 3 + Math.max(0, switchRate - 0.25) * 2.5 + Math.max(0, hira - 0.3) * 1.5 + repeats * 0.15 + single * 0.8
    + (adjHL * 0.5 + isoK * 0.4 + mixCase * 0.5) * per10 * 1.5;
  if (known) score -= 0.3;
  const why = [];
  if (sym > 0.12) why.push('記号が多い');
  if (switchRate > 0.45) why.push('文字の種類がばらばら');
  if (hira > 0.4) why.push('意味の無い仮名');
  if (repeats >= 2) why.push('同じ字の繰り返し');
  if (single > 0.4) why.push('1文字の断片');
  if (adjHL + isoK + mixCase >= 2) why.push('あり得ない文字の並び');
  const garbled = score >= 0.6 || adjHL + isoK + mixCase >= 3;
  return { garbled, why: why.join('・') || (garbled ? '読めない' : ''), score: Math.round(score * 100) / 100, known };
}

// 商品名の頭に付いた意味の無い文字（例「ii二話CASIO …」）を落とす。
// ブランド名・型番より前にある物のうち、空白や【】で区切られていない短い断片、または文字化けと判定される断片を消す
export function stripHeadJunk(name) {
  const s = (name || '').trim();
  const re = new RegExp(BRANDS.source + '|\\b[A-Z]{1,5}-?[A-Z]{0,3}\\d{2,5}', 'i');
  const m = s.normalize('NFKC').match(re);
  if (!m || m.index === 0) return s;
  // NFKC で長さが変わらない前提（変わる時は触らない）
  if (s.normalize('NFKC').length !== s.length) return s;
  const head = s.slice(0, m.index), rest = s.slice(m.index);
  if (/[【】\[\]()（）]/.test(head)) return s; // 【美品】 などは残す
  const h = head.trim();
  if (!h) return rest;
  // 空白で区切られていない（ブランド名にくっついた）断片は、6文字以下なら落とす
  if (!/\s$/.test(head) && h.length <= 6) return rest;
  // 区切られている断片は、文字化けと判定された時だけ落とす
  if (garbleCheck(h).garbled || /^[a-z]{1,3}$|^[^\p{L}\p{N}]+$/u.test(h)) return rest;
  return s;
}
