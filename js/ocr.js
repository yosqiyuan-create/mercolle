// 端末内の文字認識（tesseract.js + 同梱の日本語データ）。外部サーバーや有料 API は使わない。
import { parseLines, priceFromText } from './parse.js';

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
