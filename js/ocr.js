// 端末内の文字認識（tesseract.js + 同梱の日本語データ）。外部サーバーや有料 API は使わない。
import { parseLines, priceFromText, strictPrice, plausiblePrice, modelTokens, garbleCheck } from './parse.js';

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

// 読んだ文字列の幅の見積もり（文字の高さを1として）。数字は約0.6、カンマは約0.3
function widthEst(t) { let v = 0; for (const ch of t || '') v += ch === ',' || ch === '.' ? 0.3 : ch === '¥' || ch === 'Y' ? 0.55 : /\d/.test(ch) ? 0.62 : 0.6; return v; }

async function ocr(w, img, psm, whitelist) {
  await w.setParameters({ tessedit_pageseg_mode: String(psm), tessedit_char_whitelist: whitelist || '' });
  const r = await w.recognize(img);
  return r.data;
}

// 価格バッジの文字だけを黒、それ以外を白にした画像（元の解像度で判定してから拡大）。
// 返り値 { full: ¥を含む全体, cut: 先頭の文字（¥）を外した物, glyphH }。文字が見つからなければ null
export function prepBadge(src, box, scale, whiteMin) {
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
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (white[p] && ((near(x, y, -1, 0) && near(x, y, 1, 0)) || (near(x, y, 0, -1) && near(x, y, 0, 1)))) {
      ink[p] = 1; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x1 - x0 < 6 || y1 - y0 < 4) return null;
  // 列ごとの文字の量 → 先頭の文字（¥）の右端
  const colInk = new Uint16Array(W);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (ink[y * W + x]) colInk[x]++;
  // 文字の塊（空き列で区切る）
  // 薄いつながり（1〜2画素）は切れ目とみなす
  const thin = Math.max(1, Math.round((y1 - y0 + 1) * 0.08));
  const on = x => colInk[x] > thin;
  const runs = [];
  for (let x = x0; x <= x1;) { if (!on(x)) { x++; continue; } const st = x; while (x <= x1 && on(x)) x++; runs.push([st, x]); }
  let firstEnd = runs.length ? runs[0][1] : x1 + 1;
  // ¥ と次の数字がくっついている時（塊が数字より明らかに太い）は、塊の中の一番細い所で切る
  if (runs.length >= 2) {
    const ws = runs.slice(1).map(r => r[1] - r[0]).filter(v => v > 2).sort((a, b) => a - b);
    const mw = ws.length ? ws[ws.length >> 1] : 0;
    const [fs, fe] = runs[0];
    if (mw && fe - fs > mw * 1.45) {
      let best = -1, bv = 1e9;
      for (let x = Math.round(fs + (fe - fs) * 0.3); x <= Math.round(fs + (fe - fs) * 0.75); x++) if (colInk[x] < bv) { bv = colInk[x]; best = x; }
      if (best > 0) firstEnd = best;
    }
  }
  const render = (cx0) => {
    const sw = x1 - cx0 + 1, sh = y1 - y0 + 1, pad = Math.max(14, Math.round(sh * scale * 0.5));
    const t = document.createElement('canvas'); t.width = sw; t.height = sh;
    const tctx = t.getContext('2d'); const id = tctx.createImageData(sw, sh);
    for (let yy = 0; yy < sh; yy++) for (let xx = 0; xx < sw; xx++) { const v = ink[(y0 + yy) * W + cx0 + xx] ? 0 : 255; const j = (yy * sw + xx) * 4; id.data[j] = id.data[j + 1] = id.data[j + 2] = v; id.data[j + 3] = 255; }
    tctx.putImageData(id, 0, 0);
    const o = document.createElement('canvas'); o.width = Math.round(sw * scale) + pad * 2; o.height = Math.round(sh * scale) + pad * 2;
    const octx = o.getContext('2d'); octx.fillStyle = '#fff'; octx.fillRect(0, 0, o.width, o.height);
    octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
    octx.drawImage(t, 0, 0, sw, sh, pad, pad, Math.round(sw * scale), Math.round(sh * scale));
    return o;
  };
  let cutStart = firstEnd; while (cutStart <= x1 && !on(cutStart)) cutStart++;
  // 切れ目の列に残った薄い文字は消す
  for (let x = firstEnd; x < cutStart; x++) for (let y = y0; y <= y1; y++) ink[y * W + x] = 0;
  if (cutStart === firstEnd && firstEnd <= x1) for (let y = y0; y <= y1; y++) ink[y * W + firstEnd] = 0;
  const hasCut = cutStart <= x1 && cutStart - x0 < (x1 - x0) * 0.4;
  return { full: render(x0), cut: hasCut ? render(cutStart) : null, glyphH: y1 - y0 + 1, fullW: x1 - x0 + 1, cutW: x1 - cutStart + 1 };
}

// 価格バッジ（暗い札の上の白い「¥1,234」）を読む。バッジは必ず「¥」で始まるので、先頭の文字を外した数字だけの読みを本命にし、
// 全体の読み（¥付き）と食い違わないかを確かめる。食い違えば白の基準を変えて読み直し、それでもだめなら「価格を要確認」
// 返り値 status: 'ok' 読めた／'unreadable' 数字として読めない／'implausible' あり得ない値段
export async function readBadgePrice(src, badgeBox, rules, onStatus) {
  const w = await getWorker(onStatus);
  const b = fitBox(src, badgeBox);
  const tries = [];
  let found = null, fallback = null;
  for (const whiteMin of [175, 145, 205]) {
    const g0 = prepBadge(src, b, 1, whiteMin);
    if (!g0) { tries.push(`白${whiteMin}:文字なし`); continue; }
    // 文字の高さが 50〜60px 程度になるよう 2〜3倍に拡大
    const scale = Math.max(2, Math.min(3, 56 / Math.max(1, g0.glyphH)));
    const g = scale === 1 ? g0 : prepBadge(src, b, scale, whiteMin);
    const a = await ocr(w, g.full, 7, '¥0123456789,');
    const pa = strictPrice(a.text);
    let pc = { ok: false }, c = null;
    if (g.cut) { c = await ocr(w, g.cut, 7, '0123456789,'); pc = strictPrice(c.text); }
    const at = (pa.text || ''), ct = c ? (strictPrice(c.text).text || '') : '';
    tries.push(`白${whiteMin}:${at}／¥抜き:${ct || '-'}`);
    const commaOk = v => v.ok && !v.noComma;
    // 読んだ文字数が、文字の幅と合うか（1文字読み落とすと幅が足りなくなる）。1.0 前後なら合っている
    const fitCut = widthEst(ct) * g.glyphH / g.cutW;
    const fitYen = widthEst('¥' + at.replace(/^[¥Y]/, '')) * g.glyphH / g.fullW;
    const fitRaw = widthEst(at) * g.glyphH / g.fullW;
    const good = f => f >= 0.78 && f <= 1.25;
    // ① ¥を外した数字だけの読みが、幅とも合う
    if (commaOk(pc) && !pc.yen && good(fitCut)) { found = { value: pc.value, conf: c.confidence }; break; }
    if (commaOk(pa)) {
      // ② 全体の読み：¥付き、または ¥を読み落とした物として幅が合う
      if ((pa.yen || Math.abs(fitYen - 1) <= Math.abs(fitRaw - 1)) && good(fitYen)) { found = { value: pa.value, conf: a.confidence }; break; }
      // ③ ¥を数字に読み違えた（¥無しで幅が合う）：先頭の1文字を外す
      if (!pa.yen && good(fitRaw)) { const v = strictPrice(at.slice(1)); if (commaOk(v)) { found = { value: v.value, conf: Math.min(60, a.confidence) }; break; } }
    }
    // 決め手が無い時の候補（「価格を要確認」で出す）：幅が一番合う読み。カンマを読み落とした物はカンマ込みの幅で比べる
    const withComma = v => v.value >= 1000 ? v.value.toLocaleString('en-US') : String(v.value);
    const cands = [];
    if (pc.ok && !pc.yen) cands.push({ value: pc.value, d: Math.abs(widthEst(withComma(pc)) * g.glyphH / g.cutW - 1) });
    if (pa.ok) cands.push({ value: pa.value, d: Math.abs(widthEst('¥' + withComma(pa)) * g.glyphH / g.fullW - 1) });
    for (const cd of cands) if (cd.d <= 0.3 && (!fallback || cd.d < fallback.d)) fallback = { value: cd.value, conf: 30, d: cd.d };
  }
  await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' });
  if (!found && fallback) found = { ...fallback, unsure: true };
  if (!found) return { price: null, status: 'unreadable', conf: 0, raw: tries.join(' / ') };
  if (!plausiblePrice(found.value, rules)) return { price: null, status: 'implausible', read: found.value, conf: 0, raw: tries.join(' / ') };
  return { price: found.value, status: found.unsure ? 'unsure' : 'ok', conf: found.conf, raw: tries.join(' / ') };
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
  while (y0 < rows.length && (rows[y0].bright < 0.6 || rows[y0].ink === 0)) y0++;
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
    priceMismatch: p.status !== 'ok',
    raw: (n.raw ? n.raw + '\n' : '') + '[価格] ' + p.raw,
  };
}
