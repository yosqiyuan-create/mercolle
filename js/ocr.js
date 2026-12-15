// 端末内の文字認識（tesseract.js + 同梱の日本語データ）。外部サーバーや有料 API は使わない。
import { parseLines, priceFromText, plausiblePrice, modelTokens, garbleCheck, stripHeadJunk } from './parse.js';

let workerP = null;

function abs(p) { return new URL(p, location.href).href; }

export function getWorker(onStatus) {
  if (workerP) return workerP;
  if (!window.Tesseract) return Promise.reject(new Error('文字認識エンジン（vendor/tesseract/tesseract.min.js）を読み込めませんでした。'));
  workerP = (async () => {
    const w = await window.Tesseract.createWorker('jpn', 1, {
      workerPath: abs('vendor/tesseract/worker.min.js'),
      corePath: abs('vendor/tesseract/'),
      langPath: abs('vendor/lang/'),
      workerBlobURL: false,
      gzip: true,
      logger: m => { if (onStatus && m && m.status) onStatus(m); },
      errorHandler: e => console.error(e),
    });
    await w.setParameters({ preserve_interword_spaces: '0', tessedit_pageseg_mode: '6' });
    return w;
  })();
  workerP.catch(() => { workerP = null; });
  return workerP;
}

export async function terminate() {
  if (!workerP) return;
  try { (await workerP).terminate(); } catch (_) {}
  workerP = null;
}

async function blobToCanvas(blob) {
  if (blob && blob.getContext) return blob; // すでに canvas（元の解像度の切り抜き）
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  return c;
}

// 文字認識しやすいよう、拡大・グレー化・（暗い背景なら）白黒反転する
function prep(src, box, scale) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(box.w * scale));
  c.height = Math.max(1, Math.round(box.h * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
  const id = ctx.getImageData(0, 0, c.width, c.height);
  const d = id.data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  const dark = sum / (d.length / 4) < 110;
  for (let i = 0; i < d.length; i += 4) {
    let g = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    if (dark) g = 255 - g;
    // コントラストを少し強める
    g = Math.max(0, Math.min(255, (g - 128) * 1.35 + 128));
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}

// 画像に重なった白抜き文字（価格の札・SOLD の帯）だけを黒い文字として残す。白っぽい商品画像で使えない時は null
export function prepOverlay(src, box, scale) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(box.w * scale));
  c.height = Math.max(1, Math.round(box.h * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
  const id = ctx.getImageData(0, 0, c.width, c.height);
  const d = id.data;
  const W = c.width, Hh = c.height, n = W * Hh;
  const white = new Uint8Array(n), dark = new Uint8Array(n);
  let on = 0;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const mn = Math.min(d[i], d[i + 1], d[i + 2]), mx = Math.max(d[i], d[i + 1], d[i + 2]);
    if (mn > 200 && mx - mn < 40) { white[p] = 1; on++; }
    if (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 110) dark[p] = 1;
  }
  let keep = white;
  if (on / n > 0.08) {
    // 白っぽい商品画像：暗い札の中にある白（＝文字）だけを残す（上下左右とも近くに暗い画素がある物）
    const r = Math.max(6, Math.round(Hh * 0.3));
    keep = new Uint8Array(n);
    const near = (x, y, dx, dy) => { for (let k = 1; k <= r; k++) { const xx = x + dx * k, yy = y + dy * k; if (xx < 0 || yy < 0 || xx >= W || yy >= Hh) return false; if (dark[yy * W + xx]) return true; } return false; };
    for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (white[p] && ((near(x, y, -1, 0) && near(x, y, 1, 0)) || (near(x, y, 0, -1) && near(x, y, 0, 1)))) keep[p] = 1;
    }
  }
  let x0 = W, y0 = Hh, x1 = -1, y1 = -1;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    d[i] = d[i + 1] = d[i + 2] = keep[p] ? 0 : 255;
    if (keep[p]) { const x = p % W, y = (p / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0 || (x1 - x0) < 8 || (y1 - y0) < 8) return null; // 重なった文字は無い
  ctx.putImageData(id, 0, 0);
  // 文字のある所だけに切り詰める（余白が多いと読み違えやすい）
  const pad = 12;
  const o = document.createElement('canvas');
  o.width = x1 - x0 + 1 + pad * 2; o.height = y1 - y0 + 1 + pad * 2;
  const octx = o.getContext('2d');
  octx.fillStyle = '#fff'; octx.fillRect(0, 0, o.width, o.height);
  octx.drawImage(c, x0, y0, x1 - x0 + 1, y1 - y0 + 1, pad, pad, x1 - x0 + 1, y1 - y0 + 1);
  return o;
}

// rowBlob: 行の切り抜き画像、textBox: その中の文字部分（切り抜き画像の座標）
// overlayBox: 商品画像の上に重ねて書かれた価格・SOLD（グリッド表示）。無ければ null
export async function readItem(rowBlob, textBox, onStatus, rules, overlayBox) {
  const w = await getWorker(onStatus);
  const src = await blobToCanvas(rowBlob);
  const fit = b => {
    const x = Math.max(0, Math.round(b.x)), y = Math.max(0, Math.round(b.y || 0));
    return { x, y, w: Math.max(1, Math.min(src.width - x, Math.round(b.w))), h: Math.max(1, Math.min(src.height - y, Math.round(b.h === undefined ? src.height : b.h))) };
  };
  let ov = null;
  if (overlayBox) {
    // 画像に重なった文字（白抜きの価格・SOLD 帯）は、まばらな文字として読む
    const ob = fit(overlayBox);
    const oimg = prepOverlay(src, ob, ob.h < 200 ? 2 : 1.5);
    if (oimg) {
      await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
      const ro = await w.recognize(oimg);
      ov = { text: ro.data.text || '', price: priceFromText(ro.data.text), conf: ro.data.confidence };
      // 価格は数字限定でもう一度
      await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '0123456789,¥' });
      const rp = await w.recognize(oimg);
      const v = priceFromText(rp.data.text);
      // 数字限定だと「¥」を「1」と読む事がある（¥1,980 → 11980）。1回目の読みが末尾に一致すれば1回目を採る
      if (v !== null && v !== ov.price) {
        if (ov.price === null) ov.price = v;
        else if (!String(v).endsWith(String(ov.price))) { ov.mismatch = true; ov.price = v; }
      }
      await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
    }
  }
  if (!textBox) {
    return { name: '', price: ov ? ov.price : null, priceConf: ov ? Math.min(ov.conf, 60) : 0, priceMismatch: !!(ov && ov.mismatch), raw: ov ? ov.text : '' };
  }
  const box = fit(textBox);
  const scale = box.h < 260 ? 2 : 1.5;
  const img = prep(src, box, scale);
  await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  const r = await w.recognize(img);
  const lines = (r.data.lines || []).map(l => ({
    text: l.text || '',
    y: l.bbox.y0,
    h: l.bbox.y1 - l.bbox.y0,
    bbox: l.bbox,
    conf: l.confidence,
  }));
  const parsed = parseLines(lines, rules);
  let price = parsed.price;
  let priceConf = parsed.priceLine ? parsed.priceLine.conf : 0;
  let priceMismatch = false;
  // 価格行だけを数字限定でもう一度読む（桁の読み間違い対策）
  if (parsed.priceLine) {
    const b = parsed.priceLine.bbox;
    const pad = 6;
    const pc = document.createElement('canvas');
    pc.width = b.x1 - b.x0 + pad * 2; pc.height = b.y1 - b.y0 + pad * 2;
    const pctx = pc.getContext('2d');
    pctx.fillStyle = '#fff'; pctx.fillRect(0, 0, pc.width, pc.height);
    pctx.drawImage(img, b.x0 - pad, b.y0 - pad, pc.width, pc.height, 0, 0, pc.width, pc.height);
    await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: '0123456789,¥' });
    const r2 = await w.recognize(pc);
    const v = priceFromText(r2.data.text);
    if (v !== null) {
      // 2回の読みが食い違う場合は、確認画面で注意を出す
      if (price !== null && v !== price) { priceConf = Math.min(priceConf, 40); priceMismatch = true; }
      else priceConf = Math.max(priceConf, r2.data.confidence);
      price = v;
    }
    await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  }
  if (price === null && ov && ov.price !== null) { price = ov.price; priceConf = Math.min(ov.conf, 60); }
  return { name: parsed.name, price, priceConf, priceMismatch, raw: r.data.text + (ov ? '\n' + ov.text : '') };
}


// ---------- v1.10.0：カード1件ずつ、価格バッジと商品名を別々に読む ----------

function fitBox(src, b) {
  const x = Math.max(0, Math.floor(b.x)), y = Math.max(0, Math.floor(b.y));
  return { x, y, w: Math.max(1, Math.min(src.width - x, Math.ceil(b.w))), h: Math.max(1, Math.min(src.height - y, Math.ceil(b.h))) };
}

// 切り抜き → 拡大（scale 倍）→ グレー化 → コントラスト調整（明るさの下2%・上2%を黒・白に引き伸ばす）。暗い背景なら白黒反転
export function prepGray(src, box, scale) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(box.w * scale));
  c.height = Math.max(1, Math.round(box.h * scale));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
  const id = ctx.getImageData(0, 0, c.width, c.height);
  const d = id.data, n = d.length / 4;
  const g = new Float32Array(n), hist = new Uint32Array(256);
  let sum = 0;
  for (let p = 0, i = 0; p < n; p++, i += 4) { const v = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; g[p] = v; sum += v; hist[v | 0]++; }
  const dark = sum / n < 110;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
  if (hi - lo < 40) { lo = Math.max(0, lo - 20); hi = Math.min(255, hi + 20); }
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    let v = (g[p] - lo) * 255 / (hi - lo);
    v = Math.max(0, Math.min(255, v));
    if (dark) v = 255 - v;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}


async function ocr(w, img, psm, whitelist) {
  await w.setParameters({ tessedit_pageseg_mode: String(psm), tessedit_char_whitelist: whitelist || '' });
  const r = await w.recognize(img);
  return r.data;
}

// 価格バッジの白い文字を、文字の塊（つながった画素）ごとに分ける。
// 左端の塊（重なる物も含む）は「¥」として外し、残りを「数字」（背の高い塊）と「カンマ」（低い所の小さな塊）に分ける。
// 返り値 { yen, digits:[塊], commas:[塊], H, layoutOk, render(塊の一覧, 倍率) } 。文字が見つからなければ null
export function badgeGlyphs(src, box, whiteMin) {
  const ctx = src.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(box.x, box.y, box.w, box.h);
  const W = box.w, H = box.h, n = W * H;
  const dark = new Uint8Array(n), white = new Uint8Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const L = r * 0.299 + g * 0.587 + b * 0.114, mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    if (L < 150 && !(r > 150 && r - g > 80 && r - b > 70)) dark[p] = 1;
    if (L > whiteMin && mx - mn < 60) white[p] = 1;
  }
  const rad = Math.max(3, Math.round(H * 0.35));
  const near = (x, y, dx, dy) => { for (let k = 1; k <= rad; k++) { const xx = x + dx * k, yy = y + dy * k; if (xx < 0 || yy < 0 || xx >= W || yy >= H) return false; if (dark[yy * W + xx]) return true; } return false; };
  const ink = new Uint8Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (white[p] && ((near(x, y, -1, 0) && near(x, y, 1, 0)) || (near(x, y, 0, -1) && near(x, y, 0, 1)))) ink[p] = 1;
  }
  // つながった塊（8方向）
  const lab = new Int32Array(n).fill(-1);
  let comps = [];
  const stack = [];
  for (let p0 = 0; p0 < n; p0++) {
    if (!ink[p0] || lab[p0] >= 0) continue;
    const id = comps.length, c = { x0: W, y0: H, x1: -1, y1: -1, px: [] };
    lab[p0] = id; stack.push(p0);
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      c.px.push(p);
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const q = yy * W + xx;
        if (ink[q] && lab[q] < 0) { lab[q] = id; stack.push(q); }
      }
    }
    comps.push(c);
  }
  comps = comps.filter(c => c.px.length >= 4);
  if (comps.length < 2) return null;
  comps.sort((a, b) => a.x0 - b.x0);
  // x がほとんど重なる塊はまとめる（¥ の横棒が離れた時など）
  const merged = [];
  for (const c of comps) {
    const m = merged.find(o => Math.min(o.x1, c.x1) - Math.max(o.x0, c.x0) + 1 >= Math.min(o.x1 - o.x0, c.x1 - c.x0) * 0.6);
    if (m) { m.x0 = Math.min(m.x0, c.x0); m.x1 = Math.max(m.x1, c.x1); m.y0 = Math.min(m.y0, c.y0); m.y1 = Math.max(m.y1, c.y1); m.px = m.px.concat(c.px); }
    else merged.push({ ...c });
  }
  merged.sort((a, b) => a.x0 - b.x0);
  const Hmax = Math.max(...merged.map(c => c.y1 - c.y0 + 1));
  const base = Math.max(...merged.map(c => c.y1));
  const tall = c => c.y1 - c.y0 + 1 >= Hmax * 0.6;
  // ¥ を形で見分ける（左端だからと決め打ちしない）：
  //   上の方の行が左右2本に分かれている（V の腕）・下の方は真ん中の細い1本（縦棒）
  const shape = (px) => {
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (const p of px) { const x = p % W, y = (p / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const m = new Uint8Array(w * h);
    for (const p of px) m[(((p / W) | 0) - y0) * w + (p % W) - x0] = 1;
    const rowRuns = y => { const rs = []; let st = -1; for (let x = 0; x <= w; x++) { const on = x < w && m[y * w + x]; if (on && st < 0) st = x; if (!on && st >= 0) { rs.push([st, x - 1]); st = -1; } } return rs; };
    const topN = Math.max(2, Math.round(h * 0.2));
    let two = 0; for (let y = 0; y < topN; y++) if (rowRuns(y).length >= 2) two++;
    let narrow = 0, nb = 0, cx = 0;
    for (let y = Math.round(h * 0.82); y < h; y++) { const rs = rowRuns(y); if (!rs.length) continue; nb++; const r0 = rs[0], r1 = rs[rs.length - 1]; const rw = r1[1] - r0[0] + 1; if (rs.length === 1 && rw <= w * 0.5) narrow++; cx += (r0[0] + r1[1]) / 2 / w; }
    const center = nb ? cx / nb : 0;
    const yen = two / topN >= 0.5 && nb && narrow / nb >= 0.6 && center > 0.36 && center < 0.64;
    return { x0, y0, x1, y1, px, yen, w, h };
  };
  const tallAll = merged.filter(tall);
  const ws0 = tallAll.map(c => c.x1 - c.x0 + 1).sort((a, b) => a - b);
  const mw0 = ws0.length ? ws0[ws0.length >> 1] : 0;
  let yen = null, yenIdx = -1, how = '';
  // 左から2つ目までの塊で ¥ を探す（ノイズの小さな塊が先にある事もある）
  for (let i = 0; i < Math.min(2, merged.length) && !yen; i++) {
    const c = merged[i];
    const sh = shape(c.px);
    if (sh.yen && (c.x1 - c.x0 + 1) <= mw0 * 1.35) { yen = sh; yenIdx = i; how = '¥'; break; }
    // ¥ と次の数字がくっついている：左側が ¥ の形になる切れ目を探す
    if ((c.x1 - c.x0 + 1) > mw0 * 1.3 || (!sh.yen && i === 0)) {
      const colInk = new Map();
      for (const p of c.px) { const x = p % W; colInk.set(x, (colInk.get(x) || 0) + 1); }
      const cand = [];
      for (let x = c.x0 + Math.round((c.x1 - c.x0) * 0.25); x <= c.x0 + Math.round((c.x1 - c.x0) * 0.75); x++) cand.push([colInk.get(x) || 0, x]);
      cand.sort((a, b) => a[0] - b[0]);
      for (const [, cut] of cand.slice(0, 6)) {
        const left = c.px.filter(p => p % W < cut), right = c.px.filter(p => p % W > cut);
        if (left.length < 4 || right.length < 4) continue;
        const sl = shape(left);
        if (sl.yen) {
          const sr = shape(right);
          // 切り分けた右側（最初の数字）が他の数字より明らかに細い時は、数字の一部まで削った恐れがある：採用しない
          const others = merged.filter((o, k) => k !== i && tall(o)).map(o => o.x1 - o.x0 + 1).sort((a, b) => a - b);
          const om = others.length ? others[others.length >> 1] : 0;
          if (om && sr.w < om * 0.8) return { noYen: true, splitDoubt: true, H: Hmax, digits: [], commas: [] };
          yen = sl; yenIdx = i; how = '¥（数字とくっついていたので切り分け）'; merged.splice(i, 1, sr); merged.splice(i, 0, sl); break;
        }
      }
    }
  }
  if (!yen) return { noYen: true, H: Hmax, digits: [], commas: [] };
  // ¥ とそれより左の物は数字ではない
  merged.splice(0, yenIdx + 1);
  const digits = [], commas = [];
  for (const c of merged) {
    const h = c.y1 - c.y0 + 1;
    if (tall(c)) digits.push(c);
    else if (h <= Hmax * 0.55 && c.y1 >= base - Hmax * 0.25) commas.push(c);
    else digits.push(c); // 判断できない塊は数字として数える（読みの桁数で確かめる）
  }
  // 太すぎる塊は数字2つ以上がくっついた物
  const dws = digits.map(c => c.x1 - c.x0 + 1).sort((a, b) => a - b);
  const dmw = dws.length ? dws[dws.length >> 1] : 1;
  const expect = digits.reduce((a, c) => a + Math.max(1, Math.round((c.x1 - c.x0 + 1) / dmw)), 0);
  // カンマの位置：右から3桁ごと
  let layoutOk = true;
  const after = commas.map(cm => digits.filter(d => d.x0 > cm.x1).reduce((a, c) => a + Math.max(1, Math.round((c.x1 - c.x0 + 1) / dmw)), 0)).sort((a, b) => a - b);
  after.forEach((k, i) => { if (k !== 3 * (i + 1)) layoutOk = false; });
  const lead = expect - 3 * commas.length;
  if (lead < 1 || lead > 3) layoutOk = false;
  if (!commas.length && expect > 3) layoutOk = false;
  const render = (list, scale) => {
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (const c of list) { x0 = Math.min(x0, c.x0); x1 = Math.max(x1, c.x1); y0 = Math.min(y0, c.y0); y1 = Math.max(y1, c.y1); }
    y0 = Math.min(y0, base - Hmax + 1); y1 = Math.max(y1, base);
    const sw = x1 - x0 + 1, sh = y1 - y0 + 1;
    const t = document.createElement('canvas'); t.width = sw; t.height = sh;
    const tctx = t.getContext('2d'); const id = tctx.createImageData(sw, sh);
    id.data.fill(255);
    for (const c of list) for (const p of c.px) { const x = p % W - x0, y = ((p / W) | 0) - y0; const j = (y * sw + x) * 4; id.data[j] = id.data[j + 1] = id.data[j + 2] = 0; }
    tctx.putImageData(id, 0, 0);
    const pad = Math.max(14, Math.round(sh * scale * 0.5));
    const o = document.createElement('canvas'); o.width = Math.round(sw * scale) + pad * 2; o.height = Math.round(sh * scale) + pad * 2;
    const octx = o.getContext('2d'); octx.fillStyle = '#fff'; octx.fillRect(0, 0, o.width, o.height);
    octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
    octx.drawImage(t, 0, 0, sw, sh, pad, pad, Math.round(sw * scale), Math.round(sh * scale));
    return o;
  };
  return { yen, how, digits, commas, H: Hmax, expect, layoutOk, render };
}

// 価格バッジを読む（v1.10.2）。¥ の塊を外し、カンマの塊も消して、数字だけ（0〜9 に制限）を読む。
//  1回目：数字を1行として読む。2回目：倍率と読み方を変えてもう一度。
//  2回の読みが一致し、桁数が数字の塊の数と合い、カンマが右から3桁ごとにある時だけ採用。そうでなければ白の基準を変えて読み直し、だめなら「価格を要確認」
// 返り値 status: 'ok'／'unreadable' 数字として読めない／'mismatch' 2回の読みが違う／'implausible' あり得ない値段
export async function readBadgePrice(src, badgeBox, rules, onStatus) {
  const w = await getWorker(onStatus);
  const b = fitBox(src, badgeBox);
  const tries = [];
  let found = null, firstRead = null, mism = null;
  const valid = [];
  for (const whiteMin of [175, 145, 205]) {
    // 白の基準を変えた案を2つ以上読み、読めた案どうしが一致するかを見る（1つ目と2つ目が一致したら3つ目は読まない）
    if (valid.length >= 2) break;
    const g = badgeGlyphs(src, b, whiteMin);
    if (!g) { tries.push(`白${whiteMin}:文字なし`); continue; }
    if (g.noYen) { tries.push(`白${whiteMin}:${g.splitDoubt ? '¥と最初の数字が重なって切り分けられない' : '¥の形が見つからない'}`); continue; }
    if (!g.digits.length) { tries.push(`白${whiteMin}:数字なし`); continue; }
    const scale = Math.max(2, Math.min(3, 56 / Math.max(1, g.H)));
    await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: '0123456789' });
    const r1 = ((await w.recognize(g.render(g.digits, scale))).data.text || '').replace(/\s+/g, '');
    // 2回目：倍率を変え、別の読み方（1行そのまま）で
    let r2 = '';
    for (const [psm, sc] of [['13', scale >= 3 ? 2 : 4], ['7', scale + 1], ['13', scale + 1.5]]) {
      await w.setParameters({ tessedit_pageseg_mode: psm, tessedit_char_whitelist: '0123456789' });
      r2 = ((await w.recognize(g.render(g.digits, sc))).data.text || '').replace(/\s+/g, '');
      if (r2 === r1) break;
    }
    const withCommas = t => t.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    tries.push(`白${whiteMin}:読み1「${r1}」読み2「${r2}」桁${g.expect}${g.commas.length ? '・カンマ' + g.commas.length : ''}${g.layoutOk ? '' : '・カンマ位置おかしい'}`);
    if (firstRead === null) firstRead = r1;
    const okDigits = t => /^\d+$/.test(t) && t.length === g.expect && !/^0/.test(t);
    if (okDigits(r1) && r1 === r2 && g.layoutOk) valid.push(parseInt(r1, 10));
    if (okDigits(r1) && okDigits(r2) && r1 !== r2 && !mism) mism = `${withCommas(r1)}／${withCommas(r2)}`;
  }
  if (valid.length) {
    const vs = [...new Set(valid)];
    if (vs.length === 1) found = { value: vs[0] };
    else mism = vs.map(v => v.toLocaleString('en-US')).join('／');
  }
  await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  const raw = tries.join(' / ');
  if (!found) return { price: null, status: mism ? 'mismatch' : 'unreadable', mis: mism, conf: 0, first: firstRead, raw };
  if (!plausiblePrice(found.value, rules)) return { price: null, status: 'implausible', read: found.value, conf: 0, first: firstRead, raw };
  return { price: found.value, status: 'ok', conf: 90, first: firstRead, raw };
}

// 商品名の欄（画像の下の文字）。文字のある行だけに詰める
function textRows(src, b) {
  const ctx = src.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(b.x, b.y, b.w, b.h);
  const rows = [];
  for (let y = 0; y < b.h; y++) {
    let ink = 0, bright = 0;
    for (let x = 0; x < b.w; x += 2) { const i = (y * b.w + x) * 4; const v = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114; if (v < 150) ink++; if (v > 200) bright++; }
    rows.push({ ink: ink / (b.w / 2), bright: bright / (b.w / 2) });
  }
  // 上から：画像の残り（明るい背景でない行）は飛ばす。文字の行＝明るい背景に少し黒
  let y0 = 0;
  // 画像の下端の残り（明るい背景が8割未満の行）を飛ばしてから、文字の行を探す
  while (y0 < rows.length && rows[y0].bright < 0.8) y0++;
  while (y0 < rows.length && rows[y0].ink === 0) y0++;
  let y1 = rows.length - 1;
  while (y1 > y0 && rows[y1].ink === 0) y1--;
  if (y1 - y0 < 4) return null;
  const pad = 4;
  return { x: b.x, y: Math.max(b.y, b.y + y0 - pad), w: b.w, h: Math.min(b.h, y1 - y0 + 1 + pad * 2) };
}

// 商品名を読む。型番（英数字）は英数字だけに絞った読みでも確かめる
export async function readNameBox(src, nameBox, onStatus) {
  const w = await getWorker(onStatus);
  const b0 = fitBox(src, nameBox);
  const b = textRows(src, b0);
  if (!b) return { name: '', raw: '', status: 'empty' };
  const scale = b.h * 3 < 400 ? 3 : 2;
  const img = prepGray(src, b, scale);
  const r = await ocr(w, img, 6, '');
  let name = tidyName((r.lines || []).map(l => l.text).join(' ') || r.text);
  let raw = r.text || '';
  const tok = modelTokens(name);
  // 英数字だけの読み：型番らしき物を拾い、日本語の読みの型番が崩れていれば置き換える
  const a = await ocr(w, img, 6, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-');
  const tokA = modelTokens(a.text);
  raw += '\n[英数字] ' + (a.text || '');
  for (const ta of tokA) {
    const near = tok.find(t => t !== ta && editDist(t, ta) <= 2 && Math.abs(t.length - ta.length) <= 2);
    if (near && ta.length === near.length) name = name.replace(near, ta);
  }
  await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  // 頭に付いた意味の無い文字（画像の端の模様を読んだ物など）を落とす
  name = stripHeadJunk(name);
  const g = garbleCheck(name);
  return { name: g.garbled ? '' : name, rawName: name, raw, status: g.empty ? 'empty' : g.garbled ? 'garbled' : 'ok', why: g.why, conf: r.confidence };
}

// 商品名の空白を整える：日本語どうしの間の空白は詰め、日本語と英数字の語の間の空白は残す（「カシオ Gショック GW-B5600」）
const CJKC = /[　-ヿ㐀-鿿豈-﫿＀-￯]/;
export function tidyName(s) {
  const toks = (s || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const out = [];
  for (const t of toks) {
    const prev = out[out.length - 1];
    if (prev && ((CJKC.test(prev.slice(-1)) && CJKC.test(t[0])) || (/^[A-Za-z]$/.test(prev) && CJKC.test(t[0])))) out[out.length - 1] = prev + t;
    else out.push(t);
  }
  // 【美品) のような閉じ括弧の読み違いを直す
  return out.join(' ').replace(/【([^【】()（）]{1,8}?)\s*[)）\]」]/g, '【$1】').replace(/【\s+/g, '【');
}

function editDist(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

// カード1件：価格バッジと商品名を別々に読む（src は元の解像度の画像、箱は src の座標）
export async function readCard(src, badgeBox, nameBox, rules, onStatus) {
  const p = await readBadgePrice(src, badgeBox, rules, onStatus);
  const n = nameBox ? await readNameBox(src, nameBox, onStatus) : { name: '', raw: '', status: 'none' };
  return {
    name: n.name, rawName: n.rawName || '', nameStatus: n.status, nameWhy: n.why || '',
    price: p.price, priceStatus: p.status, priceRead: p.read, priceConf: p.conf,
    priceMismatch: p.status !== 'ok', priceFirst: p.first, priceMis: p.mis, priceTries: p.raw,
    raw: (n.raw ? n.raw + '\n' : '') + '[価格] ' + p.raw,
  };
}
