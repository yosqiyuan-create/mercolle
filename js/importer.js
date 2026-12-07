// 写真（スクリーンショット）・録画動画 → 商品候補（確認画面へ渡す下書き）
import { grabPhoto, photoSize } from './vision.js';
import { itemKey } from './parse.js';
import { textHasSold } from './platforms.js';
import { openVideo, grabFrame, calibrate, detectRows, dHash, hamming, frameSig, sigDiff, sharpness, detectSold, cropToBlob, scrollProfile, estimateShift, fineGrid } from './vision.js';
import { readItem } from './ocr.js';

const THUMB_T = 4;   // サムネイル dHash（64bit）の許容差（スクロールを戻した時の照合用）
const DUPE_W = 640;  // 重複として除いた分の画像の幅（戻す時の文字認識にも使う）
const FINE_T = 3;    // 文字部分の細かい格子の平均差（0〜255）の許容差

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

// 録画動画の読み取り元
async function videoSource(file, interval) {
  const vid = await openVideo(file);
  const dur = vid.duration;
  if (!Number.isFinite(dur) || dur <= 0) { vid.close(); throw new Error('動画の長さを取得できませんでした。'); }
  // 縦長（スマホ・タブレット縦）は幅1000、横長（タブレット横）は幅1400まで縮小して解析
  const maxWidth = vid.video.videoWidth > vid.video.videoHeight ? 1400 : 1000;
  const times = [];
  for (let t = 0; t < dur; t += interval) times.push(t);
  const calN = Math.max(3, Math.min(12, Math.floor(dur / 0.5)));
  const calTimes = Array.from({ length: calN }, (_, i) => (dur * (i + 0.5)) / calN);
  return {
    kind: 'video', maxWidth, count: times.length, unit: 'フレーム', staticSkip: true,
    info: { video: { w: vid.video.videoWidth, h: vid.video.videoHeight }, duration: dur, interval },
    grab: (i, canvas) => grabFrame(vid, times[i], canvas, maxWidth),
    label: i => times[i].toFixed(1) + '秒',
    calibration: canvas => (async () => { const a = []; for (const t of calTimes) a.push(await grabFrame(vid, t, canvas, maxWidth)); return a; })(),
    close: () => vid.close(),
  };
}

// 写真（スクリーンショット複数枚）の読み取り元。撮った順（更新日時→名前）に並べる
async function photoSource(files) {
  const list = [...files].sort((a, b) => (a.lastModified - b.lastModified) || String(a.name).localeCompare(String(b.name), 'ja', { numeric: true }));
  if (!list.length) throw new Error('写真が選ばれていません。');
  const first = await photoSize(list[0]);
  const maxWidth = first.w > first.h ? 1400 : 1000;
  const targetW = Math.min(maxWidth, first.w); // 全部の写真をこの幅に揃える
  return {
    kind: 'photo', maxWidth: targetW, count: list.length, unit: '枚', staticSkip: false,
    info: { photos: list.length, photo: first },
    grab: (i, canvas) => grabPhoto(list[i], canvas, targetW),
    label: i => `${i + 1}枚目`,
    calibration: canvas => (async () => { const a = []; const step = Math.max(1, Math.ceil(list.length / 12)); for (let i = 0; i < list.length; i += step) a.push(await grabPhoto(list[i], canvas, targetW)); return a; })(),
    close: () => {},
  };
}

export async function importVideo(file, opts) {
  const src = await videoSource(file, (opts && opts.interval) || 0.4);
  try { return await importFrom(src, opts); } finally { src.close(); }
}

export async function importPhotos(files, opts) {
  const src = await photoSource(files);
  try { return await importFrom(src, opts); } finally { src.close(); }
}

async function importFrom(src, opts) {
  const { onProgress = () => {}, isCancelled = () => false, rules = { soldMark: 'triangle', soldWords: [] } } = opts || {};
  const maxWidth = src.maxWidth;
  const useTriangle = rules.soldMark === 'triangle' || rules.soldMark === 'both';
  const useText = rules.soldMark === 'text' || rules.soldMark === 'both';
  const canvas = document.createElement('canvas');
  {
    // 1) レイアウト推定
    onProgress({ phase: 'レイアウトを推定中', ratio: 0 });
    const calImgs = await src.calibration(canvas);
    const L = calibrate(calImgs);
    calImgs.length = 0;

    // 2) 全フレームを走査して商品行を集める
    const uniq = [];      // 重複を除いた商品
    const dupes = [];     // 重複として除いた出現（黙って消さないため記録）
    let frames = 0, skippedStatic = 0, skippedOther = 0, prevSig = null, prevProf = null, prevRows = null, overlapHits = 0;
    let debug = null;
    for (let fi = 0; fi < src.count; fi++) {
      if (isCancelled()) throw new Error('キャンセルしました');
      const t = fi;
      onProgress({ phase: `${src.kind === 'photo' ? '写真' : 'フレーム'}を解析中（${fi + 1}/${src.count}）`, ratio: 0.05 + 0.45 * (fi / src.count) });
      const img = await src.grab(fi, canvas);
      frames++;
      const sig = frameSig(img);
      if (src.staticSkip && prevSig && sigDiff(sig, prevSig) < 0.8) { skippedStatic++; continue; }
      prevSig = sig;
      const det = detectRows(img, L);
      // 背景色がメルカリの一覧と大きく違うフレーム（録画の最初と最後に写るコントロールセンター等）は読み飛ばす
      const bgDiff = Math.abs(det.bg[0] - L.bg[0]) + Math.abs(det.bg[1] - L.bg[1]) + Math.abs(det.bg[2] - L.bg[2]);
      if (bgDiff > 60) { skippedOther++; prevProf = null; prevRows = null; continue; }
      const { rows } = det;
      const prof = scrollProfile(img, L);
      const shift = prevProf ? estimateShift(prevProf, prof) : null;
      prevProf = prof;
      const curRows = [];
      if (!debug || rows.length > debug.count) debug = { count: rows.length, t, rows };
      for (const r of rows) {
        const th = dHash(img, r.thumb, 9, 8);
        const tx = dHash(img, { x: r.text.x, y: r.thumb.y, w: r.text.w, h: r.thumb.h }, 17, 8);
        const sharp = sharpness(img, r.text);
        const sold = useTriangle ? detectSold(img, r.thumb) : { sold: false, score: 0 };
        const fine = fineGrid(img, { x: r.text.x, y: r.thumb.y, w: r.text.w, h: r.thumb.h }, 48, 12);
        let match = null, bestD = 1e9;
        // (1) 直前のフレームとの重なり：スクロール量から同じ位置にあった行を同じ商品とみなす
        if (prevRows && shift) {
          const tol = Math.max(6, L.H * 0.06);
          for (const pr of prevRows) {
            if (curRows.some(c => c.u === pr.u)) continue;
            const d = Math.abs(pr.top - (r.top + shift.s));
            if (d <= tol && d < bestD) { bestD = d; match = pr.u; }
          }
          if (match) overlapHits++;
        }
        // (2) 直前のフレームと重ならない時（速いスクロールや場面の切り替え）だけ、画像のハッシュと文字部分で厳密に照合。
        //     重なりが分かっていて一致しなかった行は、新しく画面に入ってきた商品なので照合しない
        if (!match && !shift) {
          for (const u of uniq) {
            if (curRows.some(c => c.u === u)) continue; // 同じフレーム内の別の行と同じ商品にはしない
            const d1 = hamming(th, u.thumbHash);
            if (d1 > THUMB_T) continue;
            const d2 = sigDiff(fine, u.fine);
            if (d2 > FINE_T) continue;
            if (d1 + d2 < bestD) { bestD = d1 + d2; match = u; }
          }
        }
        bestD = Math.round(bestD);
        if (match) {
          curRows.push({ top: r.top, u: match });
          match.seen++;
          match.soldVotes += sold.sold ? 1 : 0;
          const small = await cropToBlob(canvas, r.row, 0.6, DUPE_W);
          dupes.push({ id: uid(), of: match.id, dist: bestD, t, top: r.top, blob: small, row: r.row, textBox: { x: r.text.x, w: r.text.w }, sold: sold.sold, thumbHash: th, textHash: tx, sharp });
          if (sharp > match.sharp * 1.15) {
            match.sharp = sharp;
            match.blob = await cropToBlob(canvas, r.row, 0.85, maxWidth);
            match.t = t;
            match.scale = Math.min(1, maxWidth / r.row.w);
            match.textBox = { x: r.text.x, w: r.text.w };
          }
        } else {
          const nu = {
            id: uid(), t, seen: 1, soldVotes: sold.sold ? 1 : 0, soldScore: sold.score,
            thumbHash: th, textHash: tx, sharp, inferred: r.inferred,
            blob: await cropToBlob(canvas, r.row, 0.85, maxWidth), scale: Math.min(1, maxWidth / r.row.w),
            textBox: { x: r.text.x, w: r.text.w }, fine,
          };
          uniq.push(nu);
          curRows.push({ top: r.top, u: nu });
        }
      }
      prevRows = curRows;
    }
    // 検出の様子（最も多く検出したフレームに枠を描いた画像）
    let debugBlob = null;
    if (debug) {
      await src.grab(debug.t, canvas);
      const ctx = canvas.getContext('2d');
      ctx.lineWidth = 3;
      for (const r of debug.rows) {
        ctx.strokeStyle = r.inferred ? '#f59e0b' : '#22c55e';
        ctx.strokeRect(r.thumb.x, r.thumb.y, r.thumb.w, r.thumb.h);
        ctx.strokeStyle = '#3b82f6';
        ctx.strokeRect(r.text.x, r.text.y, r.text.w, r.text.h);
      }
      debugBlob = await cropToBlob(canvas, { x: 0, y: 0, w: canvas.width, h: canvas.height }, 0.7, 600);
    }

    // 3) 文字認識（重複を除いた商品だけ）
    const items = [];
    for (let i = 0; i < uniq.length; i++) {
      if (isCancelled()) throw new Error('キャンセルしました');
      onProgress({ phase: `文字を読み取り中（${i + 1}/${uniq.length}）`, ratio: 0.5 + 0.5 * (i / Math.max(1, uniq.length)) });
      const u = uniq[i];
      const tb = { x: u.textBox.x * u.scale, w: u.textBox.w * u.scale };
      let res;
      try {
        res = await readItem(u.blob, tb, m => onProgress({ phase: `文字認識の準備: ${m.status}`, ratio: 0.5 }), rules);
      } catch (e) {
        throw new Error(`文字認識でエラーが発生しました（${i + 1}件目）: ${e && e.stack ? e.stack : e}`);
      }
      items.push({
        id: u.id,
        name: res.name,
        price: res.price,
        priceConf: res.priceConf,
        priceMismatch: res.priceMismatch,
        sold: (useTriangle && u.soldVotes / u.seen >= 0.5) || (useText && textHasSold(res.raw, rules)),
        soldVotes: u.soldVotes, seen: u.seen,
        blob: u.blob,
        thumbHash: u.thumbHash,
        textHash: u.textHash,
        inferred: u.inferred,
        raw: res.raw,
        textBox: tb,
      });
    }
    // 4) 商品名＋価格が同じで、商品画像もほぼ同じ物は同じ商品（写真の重なりの取りこぼし対策）。黙って消さず重複に回す
    const kept = [];
    for (const it of items) {
      const k = itemKey(it.name, it.price);
      const twin = it.price !== null && it.name && kept.find(o => itemKey(o.name, o.price) === k && hamming(o.thumbHash, it.thumbHash) <= 10);
      if (twin) {
        twin.seen += it.seen;
        const u = uniq.find(x => x.id === it.id);
        dupes.push({ id: it.id, of: twin.id, dist: hamming(twin.thumbHash, it.thumbHash), t: u ? u.t : 0, top: 0, blob: it.blob, row: { w: it.blob ? maxWidth : DUPE_W }, textBox: it.textBox, sold: it.sold, thumbHash: it.thumbHash, textHash: it.textHash, sameText: true });
      } else kept.push(it);
    }
    for (const d of dupes) d.where = src.label(d.t);
    onProgress({ phase: '完了', ratio: 1 });
    return {
      items: kept, dupes, debugBlob,
      stats: { source: src.kind, unit: src.unit, maxWidth, ...src.info, frames, skippedStatic, skippedOther, overlapHits, layout: L },
    };
  }
}

// 重複として除いた出現を、別の商品として戻す（その場で文字認識する）
export async function restoreDupe(d, rules) {
  const scale = d.sameText ? 1 : Math.min(1, DUPE_W / d.row.w);
  const tb = { x: d.textBox.x * scale, w: d.textBox.w * scale };
  const res = await readItem(d.blob, tb, null, rules);
  return {
    id: d.id, name: res.name, price: res.price, priceConf: res.priceConf, priceMismatch: res.priceMismatch, sold: d.sold,
    soldVotes: d.sold ? 1 : 0, seen: 1, blob: d.blob, thumbHash: d.thumbHash, textHash: d.textHash, raw: res.raw, textBox: tb,
    restored: true,
  };
}
