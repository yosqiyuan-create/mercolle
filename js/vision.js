// 画面録画からのフレーム切り出し、商品行の検出、ハッシュ、SOLD 判定。
// すべて端末内（ブラウザ内）で処理する。外部への通信は一切しない。

// ---------- 動画 → フレーム ----------

export async function openVideo(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  video.preload = 'auto';
  video.src = url;
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('動画の読み込みがタイムアウトしました（30秒）。形式に対応していない可能性があります。')), 30000);
    video.onloadedmetadata = () => { clearTimeout(to); resolve(); };
    video.onerror = () => { clearTimeout(to); reject(new Error('動画を読み込めませんでした: ' + (video.error ? `code ${video.error.code} ${video.error.message || ''}` : '不明なエラー'))); };
  });
  // iOS Safari は一度再生しないとシーク後の描画が空になる事があるため、無音で一瞬再生して止める
  try {
    await Promise.race([video.play(), new Promise(r => setTimeout(r, 1500))]);
    video.pause();
  } catch (_) { /* 自動再生不可でも続行 */ }
  if (!video.videoWidth || !video.videoHeight) throw new Error('動画の縦横サイズを取得できませんでした。');
  return { video, url, duration: video.duration, close: () => URL.revokeObjectURL(url) };
}

function seek(video, t) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error(`フレームの取り出しがタイムアウトしました（${t.toFixed(2)}秒地点）`)), 15000);
    const done = () => { clearTimeout(to); video.removeEventListener('seeked', done); resolve(); };
    video.addEventListener('seeked', done);
    video.currentTime = t;
  });
}

// 指定時刻のフレームを canvas に描き、ImageData を返す
export async function grabFrame(vid, t, canvas, maxWidth) {
  const { video } = vid;
  await seek(video, Math.min(t, Math.max(0, vid.duration - 0.05)));
  const scale = Math.min(1, maxWidth / video.videoWidth);
  const w = Math.round(video.videoWidth * scale);
  const h = Math.round(video.videoHeight * scale);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

// ---------- 画素ユーティリティ ----------

// 背景色（最も多い色）を推定
export function bgColor(img) {
  const { data, width, height } = img;
  const hist = new Map();
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const i = (y * width + x) * 4;
      const k = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
      hist.set(k, (hist.get(k) || 0) + 1);
    }
  }
  let best = 0, bk = 0;
  for (const [k, v] of hist) if (v > best) { best = v; bk = k; }
  return [((bk >> 10) & 31) * 8 + 4, ((bk >> 5) & 31) * 8 + 4, (bk & 31) * 8 + 4];
}

// 背景と異なる画素のマスク（1=内容あり）
export function contentMask(img, bg, thr = 30) {
  const { data, width, height } = img;
  const m = new Uint8Array(width * height);
  for (let p = 0, i = 0; p < m.length; p++, i += 4) {
    const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
    m[p] = d > thr ? 1 : 0;
  }
  return m;
}

function colProfile(mask, w, h, y0, y1) {
  const prof = new Float32Array(w);
  for (let y = y0; y < y1; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) prof[x] += mask[r + x];
  }
  for (let x = 0; x < w; x++) prof[x] /= Math.max(1, y1 - y0);
  return prof;
}

function rowProfile(mask, w, h, x0, x1) {
  const prof = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const r = y * w;
    for (let x = x0; x < x1; x++) s += mask[r + x];
    prof[y] = s / Math.max(1, x1 - x0);
  }
  return prof;
}

// 内容のある行の連続区間（小さな穴は埋める）
function runs(prof, thr, gapFill = 2) {
  const out = [];
  let start = -1, lastOn = -1;
  for (let y = 0; y < prof.length; y++) {
    if (prof[y] > thr) {
      if (start < 0) start = y;
      lastOn = y;
    } else if (start >= 0 && y - lastOn > gapFill) {
      out.push({ top: start, h: lastOn - start + 1 });
      start = -1;
    }
  }
  if (start >= 0) out.push({ top: start, h: lastOn - start + 1, touchesBottom: true });
  return out;
}

// ---------- レイアウトの推定（サムネイル列の位置・行の高さ・行の間隔） ----------

// 複数フレームから、リスト表示のレイアウトを推定する
function calibrateList(imgs) {
  if (!imgs.length) throw new Error('レイアウト推定用のフレームがありません。');
  const w = imgs[0].width, h = imgs[0].height;
  const bg = bgColor(imgs[Math.floor(imgs.length / 2)]);
  const avg = new Float32Array(w);
  const masks = imgs.map(img => contentMask(img, bg));
  for (let mi = 0; mi < masks.length; mi++) {
    const m = masks[mi], mh = imgs[mi].height; // 写真は1枚ずつ高さが違う事がある
    const p = colProfile(m, w, mh, Math.round(mh * 0.18), Math.round(mh * 0.88));
    for (let x = 0; x < w; x++) avg[x] += p[x] / masks.length;
  }
  // サムネイル列：左端から最初に内容が濃くなる所 〜 濃さが落ちる所
  let x0 = -1;
  for (let x = 0; x < w * 0.5; x++) if (avg[x] > 0.25) { x0 = x; break; }
  let x1 = -1;
  if (x0 >= 0) {
    let peak = 0;
    for (let x = x0; x < Math.min(w, x0 + w * 0.06); x++) peak = Math.max(peak, avg[x]);
    for (let x = Math.round(x0 + w * 0.03); x < w * 0.7; x++) {
      if (avg[x] < peak * 0.5 && avg[x + 1] < peak * 0.5 && avg[x + 2] < peak * 0.5) { x1 = x; break; }
    }
  }
  let layoutGuessed = false;
  if (x0 < 0 || x1 < 0 || x1 - x0 < w * 0.04 || x1 - x0 > w * 0.48) {
    x0 = Math.round(w * 0.04); x1 = Math.round(w * 0.30); layoutGuessed = true;
  }
  const tw = x1 - x0;
  const sx0 = x0 + Math.round(tw * 0.08), sx1 = x1 - Math.round(tw * 0.08);
  // 行の高さ H：サムネイル列の連続区間の高さの最頻値
  const allRuns = [];
  const perFrame = [];
  for (let mi = 0; mi < masks.length; mi++) {
    const m = masks[mi];
    const rs = runs(rowProfile(m, w, imgs[mi].height, sx0, sx1), 0.06).filter(r => r.h > tw * 0.5 && r.h < tw * 1.6);
    perFrame.push(rs);
    allRuns.push(...rs);
  }
  let H;
  if (allRuns.length) {
    const bins = new Map();
    for (const r of allRuns) { const b = Math.round(r.h / 4); bins.set(b, (bins.get(b) || 0) + 1 + 0.5 * ((bins.get(b - 1) || 0) + (bins.get(b + 1) || 0) > 0)); }
    let bb = 0, bv = -1;
    for (const [b, v] of bins) {
      const score = v + 0.5 * ((bins.get(b - 1) || 0) + (bins.get(b + 1) || 0));
      if (score > bv) { bv = score; bb = b; }
    }
    const near = allRuns.filter(r => Math.abs(r.h - bb * 4) <= Math.max(6, bb * 4 * 0.08)).map(r => r.h).sort((a, b) => a - b);
    H = near.length ? near[near.length >> 1] : bb * 4;
  } else {
    H = tw; layoutGuessed = true;
  }
  // 行の間隔 P
  const diffs = [];
  for (const rs of perFrame) {
    const ok = rs.filter(r => Math.abs(r.h - H) <= H * 0.1).sort((a, b) => a.top - b.top);
    for (let i = 1; i < ok.length; i++) {
      const d = ok[i].top - ok[i - 1].top;
      if (d >= H && d <= H * 2.2) diffs.push(d);
    }
  }
  diffs.sort((a, b) => a - b);
  const P = diffs.length ? diffs[diffs.length >> 1] : Math.round(H * 1.25);
  return { mode: 'list', w, h, bg, x0, x1, H, P, layoutGuessed, samples: allRuns.length };
}

// 行の高さの最頻値（4px 刻みの山）と、その近くの中央値
function modeHeight(allRuns) {
  const bins = new Map();
  for (const r of allRuns) { const b = Math.round(r.h / 4); bins.set(b, (bins.get(b) || 0) + 1); }
  let bb = 0, bv = -1;
  for (const [b, v] of bins) {
    const score = v + 0.5 * ((bins.get(b - 1) || 0) + (bins.get(b + 1) || 0));
    if (score > bv) { bv = score; bb = b; }
  }
  const near = allRuns.filter(r => Math.abs(r.h - bb * 4) <= Math.max(6, bb * 4 * 0.08)).map(r => r.h).sort((a, b) => a - b);
  return near.length ? near[near.length >> 1] : bb * 4;
}

// 画面の下に固定で出ている物（タブバー・ナビゲーションバー）の上端。写真が2枚以上ある時だけ分かる
function staticBottom(imgs) {
  if (imgs.length < 2) return imgs[0].height;
  const w = imgs[0].width, h = Math.min(...imgs.map(i => i.height));
  const sig = imgs.map(img => {
    const out = new Float32Array(h);
    for (let y = 0; y < h; y++) { let s = 0; const r = y * w * 4; for (let x = 0; x < w; x += 5) { const i = r + x * 4; s += img.data[i] + img.data[i + 1] * 2 + img.data[i + 2]; } out[y] = s / Math.ceil(w / 5) / 4; }
    return out;
  });
  let y = h - 1;
  for (; y > h * 0.6; y--) {
    let mx = 0, mn = 1e9;
    for (const sg of sig) { mx = Math.max(mx, sg[y]); mn = Math.min(mn, sg[y]); }
    if (mx - mn > 1.5) break;
  }
  return y >= h - 2 ? h : y + 1;
}

// グリッド表示（2列・3列…）の推定：同じ幅の濃い縦帯（商品画像の列）が並んでいるか
function calibrateGrid(imgs, bg, masks) {
  const w = imgs[0].width;
  const avg = new Float32Array(w);
  for (let mi = 0; mi < masks.length; mi++) {
    const mh = imgs[mi].height;
    const p = colProfile(masks[mi], w, mh, Math.round(mh * 0.15), Math.round(mh * 0.85));
    for (let x = 0; x < w; x++) avg[x] += p[x] / masks.length;
  }
  let peak = 0; for (let x = 0; x < w; x++) peak = Math.max(peak, avg[x]);
  const thr = Math.max(0.1, peak * 0.35);
  const bands = [];
  let st = -1, lastOn = -1;
  for (let x = 0; x <= w; x++) {
    if (x < w && avg[x] > thr) { if (st < 0) st = x; lastOn = x; }
    else if (st >= 0 && (x === w || x - lastOn > Math.max(2, w * 0.004))) { bands.push({ x0: st, x1: lastOn + 1 }); st = -1; }
  }
  const wide = bands.filter(b => b.x1 - b.x0 >= w * 0.12);
  if (wide.length < 2) return null;
  const ws = wide.map(b => b.x1 - b.x0).sort((a, b) => a - b);
  const med = ws[ws.length >> 1];
  const cols = wide.filter(b => Math.abs((b.x1 - b.x0) - med) <= med * 0.15);
  if (cols.length < 2) return null;
  const cover = cols.reduce((a, b) => a + b.x1 - b.x0, 0);
  if (cover < w * 0.6) return null;
  // 列ごとに商品画像の縦の区間を集め、画像の高さ H と縦の間隔 P を求める
  const allRuns = [], perCol = [];
  for (let mi = 0; mi < masks.length; mi++) {
    for (const c of cols) {
      const bw = c.x1 - c.x0, ix0 = c.x0 + Math.round(bw * 0.08), ix1 = c.x1 - Math.round(bw * 0.08);
      const rs = runs(rowProfile(masks[mi], w, imgs[mi].height, ix0, ix1), 0.06).filter(r => r.h > bw * 0.6 && r.h < bw * 1.6 && !r.touchesBottom);
      perCol.push(rs); allRuns.push(...rs);
    }
  }
  if (!allRuns.length) return null;
  const H = modeHeight(allRuns);
  const diffs = [];
  for (const rs of perCol) {
    const ok = rs.filter(r => Math.abs(r.h - H) <= H * 0.1).sort((a, b) => a.top - b.top);
    for (let i = 1; i < ok.length; i++) { const d = ok[i].top - ok[i - 1].top; if (d >= H && d <= H * 2.2) diffs.push(d); }
  }
  diffs.sort((a, b) => a - b);
  const P = diffs.length ? diffs[diffs.length >> 1] : Math.round(H * 1.35);
  const c0 = cols[0];
  return {
    mode: 'grid', cols: cols.map(c => ({ x0: c.x0, x1: c.x1 })), colCount: cols.length,
    w, h: imgs[0].height, bg, x0: c0.x0, x1: c0.x1, H, P, bottom: staticBottom(imgs), layoutGuessed: false, samples: allRuns.length,
  };
}

// 画面の上に固定で出ている物（ステータスバー・検索欄・絞り込み）の下端。写真が2枚以上ある時だけ分かる
function staticTop(imgs) {
  if (imgs.length < 2) return 0;
  const w = imgs[0].width, h = Math.min(...imgs.map(i => i.height));
  let y = 0;
  for (; y < h * 0.4; y++) {
    let mx = 0, mn = 1e9;
    for (const img of imgs) {
      let s = 0; const r = y * w * 4;
      for (let x = 0; x < w; x += 5) { const i = r + x * 4; s += img.data[i] + img.data[i + 1] * 2 + img.data[i + 2]; }
      s /= Math.ceil(w / 5) * 4;
      mx = Math.max(mx, s); mn = Math.min(mn, s);
    }
    if (mx - mn > 1.5) break;
  }
  return y;
}

// 列の推定（隙間が細い・白背景の商品写真で列の境目が見えにくいグリッド用）。
// 列は同じ幅で並ぶので、「列の境目＝どの写真でもほぼ背景」「列の中央＝何か写っている」になる列数と位置を探す
function periodicColumns(imgs, masks) {
  const w = imgs[0].width;
  const P = new Float32Array(w);
  for (let mi = 0; mi < masks.length; mi++) {
    const mh = imgs[mi].height;
    const p = colProfile(masks[mi], w, mh, Math.round(mh * 0.15), Math.round(mh * 0.85));
    for (let x = 0; x < w; x++) P[x] += p[x] / masks.length;
  }
  // 隣り合う画素の明るさの差（列の境目では、違う写真どうしが接するので縦の線になる）
  const E = new Float32Array(w);
  for (const img of imgs) {
    const { data } = img, mh = img.height;
    for (let y = Math.round(mh * 0.15); y < Math.round(mh * 0.85); y += 2) {
      const r = y * w * 4;
      for (let x = 1; x < w; x++) { const i = r + x * 4; E[x] += Math.abs(lumAt(data, i) - lumAt(data, i - 4)); }
    }
  }
  const spikeAt = x => {
    x = Math.round(x); let pk = 0; for (let d = -2; d <= 2; d++) if (x + d > 0 && x + d < w) pk = Math.max(pk, E[x + d]);
    const nb = []; for (let d = 4; d <= 20; d++) { if (x - d > 0) nb.push(E[x - d]); if (x + d < w) nb.push(E[x + d]); }
    nb.sort((a, b) => a - b); const med = nb.length ? nb[nb.length >> 1] : 0;
    return pk / (med + 1e-3 + pk * 0.02);
  };
  const minAt = x => { let v = 1; for (let d = -2; d <= 2; d++) { const xx = Math.round(x) + d; if (xx >= 0 && xx < w) v = Math.min(v, P[xx]); } return v; };
  const meanIn = (a, b) => { let s = 0, n = 0; for (let x = Math.round(a); x < Math.round(b); x++) { s += P[x]; n++; } return n ? s / n : 0; };
  let best = null;
  for (let n = 2; n <= 6; n++) {
    for (let m = 0; m <= Math.round(w * 0.05); m++) {
      const p = (w - 2 * m) / n;
      let cmin = 1, csum = 0;
      for (let k = 0; k < n; k++) { const c = meanIn(m + k * p + p * 0.3, m + k * p + p * 0.7); cmin = Math.min(cmin, c); csum += c; }
      if (cmin < 0.08) continue;
      // 境目ごとに「ほぼ背景の隙間」か「くっきりした縦の線」のどちらかがある事
      let g = 0, ev = 0, okAll = true;
      for (let k = 1; k < n; k++) {
        const x = m + k * p, low = minAt(x), sp = spikeAt(x);
        g += low;
        const e = Math.max(low < 0.04 && low < cmin * 0.3 ? 1 : 0, Math.min(1, (sp - 2) / 4));
        if (e <= 0) { okAll = false; break; }
        ev += e;
      }
      if (!okAll) continue;
      g /= (n - 1);
      const score = ev / (n - 1) + csum / n * 0.2 - g - (m / w) * 3;
      if (!best || score > best.score + 1e-6) best = { n, m, p, g, score };
    }
  }
  if (!best) return null;
  const cols = [];
  for (let k = 0; k < best.n; k++) {
    let x0 = Math.round(best.m + k * best.p), x1 = Math.round(best.m + (k + 1) * best.p);
    // 境目の隙間（ほぼ背景）を少しだけ外す（価格バッジは列の左端に付くので削りすぎない）
    const cap = Math.max(1, Math.round(w * 0.006));
    for (let d = 0; d < cap && x0 < x1 - 10 && P[x0] < 0.01; d++) x0++;
    for (let d = 0; d < cap && x1 > x0 + 10 && P[x1 - 1] < 0.01; d++) x1--;
    cols.push({ x0, x1 });
  }
  return { cols, gutter: best.g };
}

function lumAt(d, i) { return d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; }
// 価格札の暗さ（SOLD の赤い三角は札ではないので除く）
function badgeDark(d, i) { return lumAt(d, i) < 150 && !(d[i] > 150 && d[i] - d[i + 1] > 80 && d[i] - d[i + 2] > 70); }

// 価格バッジ（商品画像の左下に重なった、暗い札の上の白い「¥1,234」）を列ごとに探す。
// 白い画素のうち、左右とも近くに暗い画素がある物（＝札の上の文字）が並ぶ行の帯を、文字の帯とする
export function findBadges(img, col, yMin, yMax) {
  const { data, width } = img;
  const cw = col.x1 - col.x0;
  const xa = col.x0 + 1, xb = Math.min(width - 1, col.x0 + Math.round(cw * 0.45));
  const r = Math.max(3, Math.round(cw * 0.05));
  const rows = new Uint16Array(img.height), lefts = new Int32Array(img.height), rights = new Int32Array(img.height);
  for (let y = Math.max(0, yMin); y < Math.min(img.height, yMax); y++) {
    const row = y * width * 4;
    let cnt = 0, lx = 1e9, rx = -1, lastDark = -1e9;
    // 右側の暗い画素の位置（右から走査して次の暗い画素）
    const nextDark = new Int32Array(xb - xa + 1).fill(1e9);
    let nd = 1e9;
    for (let x = xb; x >= xa; x--) { const i = row + x * 4; if (badgeDark(data, i)) nd = x; nextDark[x - xa] = nd; }
    for (let x = xa; x <= xb; x++) {
      const i = row + x * 4;
      if (badgeDark(data, i)) { lastDark = x; continue; }
      const mn = Math.min(data[i], data[i + 1], data[i + 2]), mx = Math.max(data[i], data[i + 1], data[i + 2]);
      if (mn > 190 && mx - mn < 50 && x - lastDark <= r && nextDark[x - xa] - x <= r) { cnt++; if (x < lx) lx = x; rx = x; }
    }
    rows[y] = cnt; lefts[y] = lx; rights[y] = rx;
  }
  const out = [];
  const minH = Math.max(3, cw * 0.018), maxH = cw * 0.11;
  let st = -1, last = -1;
  const flush = () => {
    if (st < 0) return;
    const hh = last - st + 1;
    if (hh >= minH && hh <= maxH) {
      let lx = 1e9, rx = -1, tot = 0;
      for (let y = st; y <= last; y++) { if (rows[y]) { lx = Math.min(lx, lefts[y]); rx = Math.max(rx, rights[y]); tot += rows[y]; } }
      // 文字は列の左端の近くから始まり、ある程度の幅がある（¥と3桁以上）
      // 札の上の文字か：文字の範囲の大半が暗い（白い背景の上の黒い文字＝商品名の行ではない）
      let dk = 0, nn = 0;
      for (let y = st; y <= last; y++) { const row = y * width * 4; for (let x = col.x0 + 1; x <= rx; x += 2) { nn++; if (badgeDark(data, row + x * 4)) dk++; } }
      if (lx - col.x0 <= cw * 0.12 && rx - lx >= cw * 0.08 && tot >= hh * 3 && nn && dk / nn >= 0.4) out.push({ top: st, bottom: last + 1, yc: (st + last + 1) / 2, x0: lx, x1: rx + 1 });
    }
    st = -1;
  };
  for (let y = Math.max(0, yMin); y < Math.min(img.height, yMax); y++) {
    if (rows[y] >= 2) { if (st < 0) st = y; last = y; }
    else if (st >= 0 && y - last > 1) flush();
  }
  flush();
  return out;
}

// 価格バッジのあるグリッド（メルカリ）のレイアウト：列・段の間隔・バッジから画像の下端までの距離・商品名の欄の有無
function calibrateBadge(imgs, bg, masks, cols) {
  const top = staticTop(imgs), bottom = staticBottom(imgs);
  const cw = Math.round(cols.reduce((a, c) => a + c.x1 - c.x0, 0) / cols.length);
  const all = [], diffs = [], hts = [];
  for (const img of imgs) {
    for (const c of cols) {
      const bs = findBadges(img, c, top, Math.min(img.height, bottom));
      all.push(...bs.map(b => ({ ...b, img, c })));
      for (const b of bs) hts.push(b.bottom - b.top);
      for (let i = 1; i < bs.length; i++) { const d = bs[i].yc - bs[i - 1].yc; if (d >= cw * 0.8 && d <= cw * 2.2) diffs.push(d); }
    }
  }
  // 列ごとに1枚あたり平均1個以上見つからないなら、価格バッジの画面ではない
  if (all.length < Math.max(3, imgs.length * cols.length * 0.5) || diffs.length < 2) return null;
  diffs.sort((a, b) => a - b);
  const Py = diffs[diffs.length >> 1];
  // 段の間隔がそろっているか（バッジでない物を拾っていないか）
  const okD = diffs.filter(d => Math.abs(d - Py) <= Py * 0.05).length;
  if (okD < diffs.length * 0.6) return null;
  hts.sort((a, b) => a - b);
  const bandH = hts[hts.length >> 1];
  const S = cw; // 商品画像は正方形
  // バッジの文字の中心から画像の下端まで：その下で列が背景だけになる所（白背景の写真は早めに背景になるので、多い方を採る）
  const ds = [];
  for (const b of all) {
    const { img, c } = b, mask = masks[imgs.indexOf(img)], w = img.width;
    const ix0 = c.x0 + Math.round(cw * 0.05), ix1 = c.x1 - Math.round(cw * 0.05);
    for (let y = Math.round(b.bottom); y < Math.min(img.height, b.yc + cw * 0.3); y++) {
      let on = 0; for (let x = ix0; x < ix1; x += 2) on += mask[y * w + x];
      if (on / ((ix1 - ix0) / 2) < 0.02) { ds.push(y - b.yc); break; }
    }
  }
  ds.sort((a, b) => a - b);
  const gb = ds.length ? ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.85))] : bandH * 1.5;
  const nameH = Py - S - Math.max(2, cw * 0.01);
  return {
    mode: 'badge', cols, colCount: cols.length, w: imgs[0].width, h: imgs[0].height, bg,
    x0: cols[0].x0, x1: cols[0].x1, H: S, P: Py, gb: Math.round(gb), bandH, nameH: nameH > cw * 0.06 ? Math.round(nameH) : 0,
    top, bottom, layoutGuessed: false, samples: all.length,
  };
}

// 縦の推定だけ（列が分かっている時）
function gridRows(imgs, bg, masks, cols, w) {
  const allRuns = [], perCol = [];
  for (let mi = 0; mi < masks.length; mi++) {
    for (const c of cols) {
      const bw = c.x1 - c.x0, ix0 = c.x0 + Math.round(bw * 0.08), ix1 = c.x1 - Math.round(bw * 0.08);
      const rs = runs(rowProfile(masks[mi], w, imgs[mi].height, ix0, ix1), 0.06).filter(r => r.h > bw * 0.6 && r.h < bw * 1.6 && !r.touchesBottom);
      perCol.push(rs); allRuns.push(...rs);
    }
  }
  if (!allRuns.length) return null;
  const H = modeHeight(allRuns);
  const diffs = [];
  for (const rs of perCol) {
    const ok = rs.filter(r => Math.abs(r.h - H) <= H * 0.1).sort((a, b) => a.top - b.top);
    for (let i = 1; i < ok.length; i++) { const d = ok[i].top - ok[i - 1].top; if (d >= H && d <= H * 2.2) diffs.push(d); }
  }
  diffs.sort((a, b) => a - b);
  const P = diffs.length ? diffs[diffs.length >> 1] : Math.round(H * 1.35);
  const c0 = cols[0];
  return {
    mode: 'grid', cols: cols.map(c => ({ x0: c.x0, x1: c.x1 })), colCount: cols.length,
    w, h: imgs[0].height, bg, x0: c0.x0, x1: c0.x1, H, P, bottom: staticBottom(imgs), layoutGuessed: false, samples: allRuns.length,
  };
}

// 複数フレームからレイアウトを推定する（価格バッジのグリッド／グリッド／リスト表示）
export function calibrate(imgs, opts) {
  if (!imgs.length) throw new Error('レイアウト推定用のフレームがありません。');
  const bg = bgColor(imgs[Math.floor(imgs.length / 2)]);
  const masks = imgs.map(img => contentMask(img, bg));
  const grid = calibrateGrid(imgs, bg, masks);
  const pc = periodicColumns(imgs, masks);
  // 価格バッジ（画像に重なった ¥ の札）はメルカリの表示。他のフリマの SOLD の帯などを札と間違えないよう、メルカリの時だけ
  for (const cols of (opts && opts.priceBadge) ? [pc && pc.cols, grid && grid.cols] : []) {
    if (!cols) continue;
    const badge = calibrateBadge(imgs, bg, masks, cols);
    if (badge) return badge;
  }
  if (grid) return grid;
  if (pc) { const g2 = gridRows(imgs, bg, masks, pc.cols, imgs[0].width); if (g2) return g2; }
  return calibrateList(imgs);
}

// 1フレームから商品の位置を検出
export function detectRows(img, L) {
  if (L.mode === 'badge') return detectBadge(img, L);
  return L.mode === 'grid' ? detectGrid(img, L) : detectList(img, L);
}

// 価格バッジのグリッド：列ごとにバッジを探し、段をそろえ、カード1件ずつ（画像・バッジ・商品名の欄）に切り分ける
function detectBadge(img, L) {
  const { width: w, height: h } = img;
  const bg = bgColor(img);
  const mask = contentMask(img, bg);
  const top = L.top || 0, bottom = Math.min(h, L.bottom || h);
  const cw = L.H, tol = Math.max(4, cw * 0.04);
  const found = L.cols.map(c => findBadges(img, c, top, bottom));
  // 段（同じ高さのバッジ）にまとめる
  const clusters = [];
  found.forEach((bs, ci) => bs.forEach(b => {
    let cl = clusters.find(k => Math.abs(k.yc - b.yc) <= tol);
    if (!cl) { cl = { yc: b.yc, items: [] }; clusters.push(cl); }
    cl.items.push({ ci, b });
    cl.yc = cl.items.reduce((a, x) => a + x.b.yc, 0) / cl.items.length;
  }));
  clusters.sort((a, b) => a.yc - b.yc);
  // 段の間隔に合わない段（バッジでない白い文字を拾った物）は、1列だけなら外す
  if (clusters.length) {
    const anchor = clusters.reduce((a, b) => (b.items.length > a.items.length ? b : a));
    for (let i = clusters.length - 1; i >= 0; i--) {
      const k = clusters[i]; if (k === anchor || k.items.length >= 2) continue;
      const q = (k.yc - anchor.yc) / L.P, off = Math.abs(q - Math.round(q)) * L.P;
      if (off > tol * 1.5) clusters.splice(i, 1);
    }
    // 段の間が空いていれば（全部の列でバッジが見えなかった段）、間隔から補う
    for (let i = clusters.length - 1; i > 0; i--) {
      const d = clusters[i].yc - clusters[i - 1].yc, k = Math.round(d / L.P);
      if (k >= 2 && k <= 6 && Math.abs(d - k * L.P) < L.P * 0.05 * k)
        for (let j = k - 1; j >= 1; j--) clusters.splice(i, 0, { yc: clusters[i - 1].yc + (d * j) / k, items: [], gap: true });
    }
  }
  const rows = [];
  const hb = L.bandH;
  for (const cl of clusters) {
    const yc = cl.yc;
    const imgBottom = Math.round(yc + L.gb);
    const imgTop = imgBottom - L.H;
    const nameBottom = imgBottom + L.nameH;
    const need = L.nameH ? nameBottom : Math.round(yc + hb);
    // バッジ（と商品名）が画面内に全部見えている物だけ。隠れている物は次の写真で拾う
    if (yc - hb < top || need > bottom) continue;
    L.cols.forEach((c, ci) => {
      const hit = cl.items.find(x => x.ci === ci);
      const bw = c.x1 - c.x0;
      if (!hit) {
        // 他の列にはバッジがある段：この列にも何か写っていれば（暗い写真で札が見えにくい等）商品とする
        let on = 0, n = 0;
        for (let y = Math.max(top, imgTop); y < imgBottom; y += 3) for (let x = c.x0; x < c.x1; x += 3) { on += mask[y * w + x]; n++; }
        if (!n || on / n < 0.03) return;
      }
      const b = hit ? hit.b : { top: Math.round(yc - hb / 2), bottom: Math.round(yc + hb / 2), x0: c.x0, x1: c.x0 + Math.round(bw * 0.4) };
      const vTop = Math.max(top, imgTop);
      rows.push({
        top: Math.round(yc), col: ci, inferred: !hit, clipped: imgTop < top,
        thumb: { x: c.x0, y: vTop, w: bw, h: imgBottom - vTop },
        row: { x: c.x0, y: vTop, w: bw, h: Math.max(imgBottom, nameBottom) - vTop },
        // 価格バッジ：文字の帯の上下に札の余白を足す。右は文字の右端＋少し
        badge: { x: c.x0, y: Math.round(b.top - hb * 0.45), w: Math.min(bw, Math.round(b.x1 - c.x0 + bw * 0.06)), h: Math.round(b.bottom - b.top + hb * 0.9) },
        name: L.nameH ? { x: c.x0, y: imgBottom, w: bw, h: L.nameH } : null,
        text: L.nameH ? { x: c.x0, y: imgBottom, w: bw, h: L.nameH } : null,
      });
    });
  }
  rows.sort((a, b) => a.top - b.top || a.col - b.col);
  return { rows, bg };
}

// グリッド表示：列ごとに商品画像を探し、画像＋その下の文字（次の商品の手前まで）を1件とする
function detectGrid(img, L) {
  const { width: w, height: h } = img;
  const bg = bgColor(img);
  const mask = contentMask(img, bg);
  const limit = Math.min(h, L.bottom || h);
  const cardH = Math.max(L.H, L.P - Math.max(2, Math.round((L.P - L.H) * 0.08)));
  const below = cardH - L.H;
  const rows = [];
  const colTops = L.cols.map(c => {
    const bw = c.x1 - c.x0, ix0 = c.x0 + Math.round(bw * 0.08), ix1 = c.x1 - Math.round(bw * 0.08);
    const rs = runs(rowProfile(mask, w, h, ix0, ix1), 0.06);
    return rs.filter(r => Math.abs(r.h - L.H) <= L.H * 0.1 && !r.touchesBottom && r.top > 0).map(r => ({ top: r.top, inferred: false }));
  });
  // 同じ段の商品は横にそろっている：他の列で見つかった段に、白っぽい画像などで見つからなかった列があれば補う
  const tol = Math.max(4, L.H * 0.04);
  colTops.forEach((tops, ci) => {
    const c = L.cols[ci];
    for (const other of colTops) {
      if (other === tops) continue;
      for (const t of other) {
        if (t.inferred || tops.some(x => Math.abs(x.top - t.top) <= tol)) continue;
        // その場所に何か写っている時だけ（最後の段の空き枠は除く）
        let on = 0, n = 0;
        for (let y = t.top; y < Math.min(h, t.top + L.H); y += 3) for (let x = c.x0; x < c.x1; x += 3) { on += mask[y * w + x]; n++; }
        if (n && on / n > 0.03) tops.push({ top: t.top, inferred: true });
      }
    }
  });
  L.cols.forEach((c, ci) => {
    const bw = c.x1 - c.x0;
    const tops = colTops[ci].sort((a, b) => a.top - b.top);
    const filled = [];
    for (let i = 0; i < tops.length; i++) {
      filled.push(tops[i]);
      if (i + 1 < tops.length) {
        const d = tops[i + 1].top - tops[i].top, k = Math.round(d / L.P);
        if (k >= 2 && k <= 6 && Math.abs(d - k * L.P) < L.P * 0.06 * k) for (let j = 1; j < k; j++) filled.push({ top: Math.round(tops[i].top + (d * j) / k), inferred: true });
      }
    }
    for (const t of filled) {
      if (t.top + cardH > limit) continue; // 下の文字が画面外・固定バーの裏に隠れている物は、次の写真で拾う
      const card = { x: c.x0, y: t.top, w: bw, h: cardH };
      rows.push({
        top: t.top, col: ci, inferred: t.inferred,
        thumb: { x: c.x0, y: t.top, w: bw, h: L.H },
        row: card,
        // 文字：画像の下（無いサービスもある）。価格や SOLD が画像の上に重ねて書かれる物は overlay で読む
        text: below > L.H * 0.1 ? { x: c.x0, y: t.top + L.H, w: bw, h: below } : null,
        overlay: { x: c.x0, y: t.top + Math.round(L.H * 0.6), w: bw, h: L.H - Math.round(L.H * 0.6) },
      });
    }
  });
  rows.sort((a, b) => a.top - b.top || a.col - b.col);
  return { rows, bg };
}

// リスト表示：左にサムネイル、右に文字の行
function detectList(img, L) {
  const { width: w, height: h } = img;
  const bg = bgColor(img);
  const mask = contentMask(img, bg);
  const tw = L.x1 - L.x0;
  const sx0 = L.x0 + Math.round(tw * 0.08), sx1 = L.x1 - Math.round(tw * 0.08);
  const rs = runs(rowProfile(mask, w, h, sx0, sx1), 0.06);
  let tops = rs.filter(r => Math.abs(r.h - L.H) <= L.H * 0.1 && !r.touchesBottom && r.top > 0).map(r => ({ top: r.top, inferred: false }));
  tops.sort((a, b) => a.top - b.top);
  // 白背景の写真などで検出できなかった行を、行の間隔から補う
  const filled = [];
  for (let i = 0; i < tops.length; i++) {
    filled.push(tops[i]);
    if (i + 1 < tops.length) {
      const d = tops[i + 1].top - tops[i].top;
      const k = Math.round(d / L.P);
      if (k >= 2 && k <= 6 && Math.abs(d - k * L.P) < L.P * 0.06 * k) {
        for (let j = 1; j < k; j++) filled.push({ top: Math.round(tops[i].top + (d * j) / k), inferred: true });
      }
    }
  }
  const pad = Math.max(0, Math.round((L.P - L.H) / 2));
  const tx = Math.min(w - 10, L.x1 + Math.max(3, Math.round(tw * 0.03)));
  const rows = [];
  for (const t of filled) {
    const ry = t.top - pad, rh = L.H + pad * 2;
    if (ry < 0 || ry + rh > h) continue;
    // 行の右端：内容のある一番右の列まで（横長の画面で、確認画面の画像が空白だらけにならないように）
    let right = 0;
    for (let y = t.top; y < t.top + L.H; y += 2) {
      const r0 = y * w;
      for (let x = w - 1; x > right; x--) if (mask[r0 + x]) { right = x; break; }
    }
    const rw = Math.min(w, Math.max(L.x1 + Math.round(w * 0.3), right + Math.round(w * 0.03)));
    rows.push({
      top: t.top, col: 0,
      inferred: t.inferred,
      thumb: { x: L.x0, y: t.top, w: tw, h: L.H },
      row: { x: 0, y: ry, w: rw, h: rh },
      // 文字の範囲：サムネイルのすぐ右から（画面幅の割合で空けると、タブレットでは先頭の文字が欠ける）
      text: { x: tx, y: ry, w: Math.max(10, rw - tx), h: rh },
    });
  }
  return { rows, bg };
}

// ---------- ハッシュ（同じ商品の重複を弾く） ----------

function grayGrid(img, box, gw, gh) {
  const { data, width } = img;
  const out = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const xa = Math.floor(box.x + (box.w * gx) / gw), xb = Math.floor(box.x + (box.w * (gx + 1)) / gw);
      const ya = Math.floor(box.y + (box.h * gy) / gh), yb = Math.floor(box.y + (box.h * (gy + 1)) / gh);
      let s = 0, n = 0;
      for (let y = ya; y < yb; y += 2) {
        for (let x = xa; x < xb; x += 2) {
          const i = (y * width + x) * 4;
          s += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
          n++;
        }
      }
      out[gy * gw + gx] = n ? s / n : 0;
    }
  }
  return out;
}

// 差分ハッシュ（dHash）。隣り合うマスの明暗差をビット列にする
export function dHash(img, box, gw = 9, gh = 8) {
  const g = grayGrid(img, box, gw, gh);
  const bits = [];
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw - 1; x++) bits.push(g[y * gw + x] > g[y * gw + x + 1] + 2 ? 1 : 0);
  return bits.join('');
}

export function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return 1e9;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

// フレーム全体の小さな指紋（止まっている間の同じフレームを飛ばす）
export function frameSig(img) {
  return grayGrid(img, { x: 0, y: 0, w: img.width, h: img.height }, 16, 32);
}

export function sigDiff(a, b) {
  if (!a || !b) return 1e9;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

// 文字部分のくっきり度（スクロール中のブレたフレームを避ける）
export function sharpness(img, box) {
  const { data, width } = img;
  let s = 0, n = 0;
  const x1 = Math.min(img.width - 1, box.x + box.w), y1 = Math.min(img.height - 1, box.y + box.h);
  for (let y = box.y + 1; y < y1 - 1; y += 2) {
    for (let x = box.x + 1; x < x1 - 1; x += 2) {
      const i = (y * width + x) * 4;
      const c = data[i + 1];
      const lap = 4 * c - data[i + 1 - 4] - data[i + 1 + 4] - data[i + 1 - width * 4] - data[i + 1 + width * 4];
      s += lap * lap; n++;
    }
  }
  return n ? s / n : 0;
}

// ---------- SOLD 判定（左上の赤い三角を色と形で検出） ----------

function isRed(data, i) {
  const r = data[i], g = data[i + 1], b = data[i + 2];
  return r > 160 && r - g > 80 && r - b > 70;
}

// thumb の左上に、赤い直角三角形（斜辺が右上→左下）があるかを調べる
export function detectSold(img, thumb) {
  const { data, width, height } = img;
  let best = { score: 0, size: 0, inside: 0, outside: 0 };
  for (let ox = -3; ox <= 3; ox += 3) {
    for (let oy = -3; oy <= 3; oy += 3) {
      const bx = thumb.x + ox, by = thumb.y + oy;
      for (let s = Math.round(thumb.w * 0.16); s <= Math.round(thumb.w * 0.6); s += Math.max(2, Math.round(thumb.w * 0.03))) {
        let inR = 0, inN = 0, outR = 0, outN = 0;
        const lim = Math.round(s * 1.5);
        for (let y = 0; y < lim; y += 2) {
          for (let x = 0; x < lim; x += 2) {
            const px = bx + x, py = by + y;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            const sum = x + y;
            const i = (py * width + px) * 4;
            if (sum < s * 0.92) { inN++; if (isRed(data, i)) inR++; }
            else if (sum > s * 1.1 && sum < s * 1.5) { outN++; if (isRed(data, i)) outR++; }
          }
        }
        if (!inN || !outN) continue;
        const fin = inR / inN, fout = outR / outN;
        const score = fin - fout;
        if (score > best.score) best = { score, size: s, inside: fin, outside: fout };
      }
    }
  }
  best.sold = best.inside >= 0.45 && best.score >= 0.35;
  return best;
}

// ---------- 切り抜き ----------

export function cropToBlob(srcCanvas, box, quality = 0.85, maxW = 900) {
  const scale = Math.min(1, maxW / box.w);
  const c = document.createElement('canvas');
  c.width = Math.round(box.w * scale);
  c.height = Math.round(box.h * scale);
  c.getContext('2d').drawImage(srcCanvas, box.x, box.y, box.w, box.h, 0, 0, c.width, c.height);
  return new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error('画像の切り抜きに失敗しました'))), 'image/jpeg', quality));
}

// ---------- スクロールの重なり検出 ----------

// 行ごとの明るさの縦プロファイル（サムネイル列と文字列の2本）
export function scrollProfile(img, L) {
  const { data, width, height } = img;
  const a = new Float32Array(height), b = new Float32Array(height);
  const tx0 = L.x1 + Math.round(width * 0.02);
  for (let y = 0; y < height; y++) {
    let s1 = 0, n1 = 0, s2 = 0, n2 = 0;
    const r = y * width * 4;
    for (let x = L.x0; x < L.x1; x += 3) { const i = r + x * 4; s1 += data[i] + data[i + 1] + data[i + 2]; n1++; }
    for (let x = tx0; x < width; x += 3) { const i = r + x * 4; s2 += data[i] + data[i + 1] + data[i + 2]; n2++; }
    a[y] = s1 / n1 / 3; b[y] = s2 / n2 / 3;
  }
  return { a, b, h: height };
}

// prev と cur の縦方向のずれ s を推定（cur の y は prev の y+s に相当）。重なりが無ければ null
export function estimateShift(prev, cur) {
  const h = cur.h;
  const y0 = Math.round(h * 0.22), y1 = Math.round(h * 0.8);
  let best = null, bestD = 1e9;
  const maxS = Math.round(h * 0.55);
  for (let s = -maxS; s <= maxS; s++) {
    let d = 0, n = 0;
    for (let y = y0; y < y1; y += 2) {
      const py = y + s;
      if (py < h * 0.12 || py >= h * 0.9) continue;
      d += Math.abs(prev.a[py] - cur.a[y]) + Math.abs(prev.b[py] - cur.b[y]);
      n++;
    }
    if (n < (y1 - y0) / 2 * 0.35) continue;
    d /= n;
    // 同程度なら小さいずれを優先
    if (d + Math.abs(s) * 0.0005 < bestD) { bestD = d + Math.abs(s) * 0.0005; best = s; }
  }
  return best !== null && bestD < 3 ? { s: best, d: bestD } : null;
}

// 細かい明るさの格子（ハッシュより厳密な比較用）
export function fineGrid(img, box, gw, gh) { return grayGrid(img, box, gw, gh); }

// ---------- 写真（スクリーンショット） ----------

// 写真を1枚ずつ、幅 targetW に揃えて ImageData にする
export async function grabPhoto(file, canvas, targetW) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error(`写真を読み込めませんでした（${file.name || '名前なし'}）: ${e && e.message ? e.message : e}`); }
  const scale = targetW / bmp.width;
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  return ctx.getImageData(0, 0, w, h);
}

export async function photoSize(file) {
  const bmp = await createImageBitmap(file);
  const r = { w: bmp.width, h: bmp.height };
  bmp.close && bmp.close();
  return r;
}
