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
