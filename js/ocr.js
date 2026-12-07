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

// rowBlob: 行の切り抜き画像、textBox: その中の文字部分（切り抜き画像の座標）
export async function readItem(rowBlob, textBox, onStatus, rules) {
  const w = await getWorker(onStatus);
  const src = await blobToCanvas(rowBlob);
  const box = {
    x: Math.max(0, Math.round(textBox.x)),
    y: 0,
    w: Math.min(src.width - Math.round(textBox.x), Math.round(textBox.w)),
    h: src.height,
  };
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
  return { name: parsed.name, price, priceConf, priceMismatch, raw: r.data.text };
}
