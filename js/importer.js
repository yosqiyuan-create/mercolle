// 写真（スクリーンショット）・録画動画 → 商品候補（確認画面へ渡す下書き）
import { grabPhoto, photoSize } from './vision.js';
import { itemKey } from './parse.js';
import { readCard } from './ocr.js';
import { textHasSold } from './platforms.js';
import { openVideo, grabFrame, calibrate, detectRows, dHash, hamming, frameSig, sigDiff, sharpness, detectSold, cropToBlob, scrollProfile, estimateShift, fineGrid } from './vision.js';
import { readItem } from './ocr.js';
import { garbleCheck, plausiblePrice } from './parse.js';

const THUMB_T = 4;   // サムネイル dHash（64bit）の許容差（スクロールを戻した時の照合用）
const DUPE_W = 640;  // 重複として除いた分の画像の幅（戻す時の文字認識にも使う）
const FINE_T = 3;    // 文字部分の細かい格子の平均差（0〜255）の許容差

// 行（商品）の切り抜き画像の中での、文字の範囲・画像に重なった文字の範囲
function relBoxes(r) {
  const rel = b => b ? { x: b.x - r.row.x, y: b.y - r.row.y, w: b.w, h: b.h } : null;
  return { text: rel(r.text), overlay: rel(r.overlay), badge: rel(r.badge), name: rel(r.name) };
}
function mulBox(b, k, dx = 0, dy = 0) { return b ? { x: (b.x + dx) * k, y: (b.y + dy) * k, w: b.w * k, h: b.h * k } : null; }
function scaleBox(b, s) {
  if (!b) return null;
  // v1.8.0 までの下書きには y/h が無い（行の高さいっぱい）
  return { x: b.x * s, w: b.w * s, y: b.y === undefined ? undefined : b.y * s, h: b.h === undefined ? undefined : b.h * s };
}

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
    info: { video: { w: vid.video.videoWidth, h: vid.video.videoHeight }, sizes: [{ w: vid.video.videoWidth, h: vid.video.videoHeight }], duration: dur, interval },
    grab: (i, canvas) => grabFrame(vid, times[i], canvas, maxWidth),
    // 文字認識用：縮小しない元の解像度
    grabFull: (i, canvas) => grabFrame(vid, times[i], canvas, vid.video.videoWidth),
    label: i => times[i].toFixed(1) + '秒',
    calibration: canvas => (async () => { const a = []; for (const t of calTimes) a.push(await grabFrame(vid, t, canvas, maxWidth)); return a; })(),
    close: () => vid.close(),
  };
}

// 写真（スクリーンショット複数枚）の読み取り元。撮った順（更新日時→名前）に並べる
async function photoSource(files) {
  const list = [...files].sort((a, b) => (a.lastModified - b.lastModified) || String(a.name).localeCompare(String(b.name), 'ja', { numeric: true }));
  if (!list.length) throw new Error('写真が選ばれていません。');
  const sizes = [];
  for (const f of list) { try { sizes.push(await photoSize(f)); } catch (e) { sizes.push({ w: 0, h: 0, error: String(e && e.message || e) }); } }
  const first = sizes[0];
  const maxWidth = first.w > first.h ? 1400 : 1000;
  const targetW = Math.min(maxWidth, first.w); // 全部の写真をこの幅に揃える
  return {
    kind: 'photo', maxWidth: targetW, count: list.length, unit: '枚', staticSkip: false,
    info: { photos: list.length, photo: first, sizes },
    grab: (i, canvas) => grabPhoto(list[i], canvas, targetW),
    // 文字認識用：縮小しない元の解像度
    grabFull: (i, canvas) => grabPhoto(list[i], canvas, sizes[i] && sizes[i].w ? sizes[i].w : targetW),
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
  const { onProgress = () => {}, onLog = () => {}, isCancelled = () => false, rules = { soldMark: 'triangle', soldWords: [] } } = opts || {};
  const maxWidth = src.maxWidth;
  const useTriangle = rules.soldMark === 'triangle' || rules.soldMark === 'both';
  const useText = rules.soldMark === 'text' || rules.soldMark === 'both';
  const canvas = document.createElement('canvas');
  {
    // 1) レイアウト推定
    onProgress({ phase: 'レイアウトを推定中', ratio: 0 });
    const calImgs = await src.calibration(canvas);
    const L = calibrate(calImgs, { priceBadge: !!rules.priceBadge });
    calImgs.length = 0;
    onLog(L.mode === 'badge'
      ? `レイアウト: カード ${L.colCount}列・価格バッジあり・商品名の欄${L.nameH ? 'あり' : 'なし（画面に商品名が出ていない表示）'}（画像 ${L.H}px・段の間隔 ${Math.round(L.P)}px・解析幅 ${L.w}px）`
      : L.mode === 'grid'
      ? `レイアウト: グリッド ${L.colCount}列（画像 ${L.H}px・間隔 ${L.P}px・解析幅 ${L.w}px）`
      : `レイアウト: リスト${L.layoutGuessed ? '（推定できず仮の値）' : ''}（行 ${L.H}px・間隔 ${L.P}px・解析幅 ${L.w}px）`);

    // 2) 全フレームを走査して商品行を集める
    const uniq = [];      // 重複を除いた商品
    const dupes = [];     // 重複として除いた出現（黙って消さないため記録）
    let frames = 0, skippedStatic = 0, skippedOther = 0, prevSig = null, prevProf = null, prevRows = null, overlapHits = 0;
    let debug = null;
    const perFrame = []; // 1枚ごと：検出したカード数・新しい物・重複
    for (let fi = 0; fi < src.count; fi++) {
      perFrame[fi] = { cards: 0, fresh: 0, dupes: 0, skipped: false };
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
      if (bgDiff > 60) { skippedOther++; perFrame[fi].skipped = true; prevProf = null; prevRows = null; if (src.kind === 'photo') onLog(`${src.label(fi)}: 一覧の画面ではないので飛ばしました`); continue; }
      const { rows } = det;
      const prof = scrollProfile(img, L);
      const shift = prevProf ? estimateShift(prevProf, prof) : null;
      prevProf = prof;
      const curRows = [];
      if (!debug || rows.length > debug.count) debug = { count: rows.length, t, rows };
      for (const r of rows) {
        const th = dHash(img, r.thumb, 9, 8);
        // グリッド表示は文字が画像の下（r.text）。文字が無いサービスは画像そのもので比べる
        const cmp = r.text && L.mode === 'grid' ? r.text : { x: (r.text || r.thumb).x, y: r.thumb.y, w: (r.text || r.thumb).w, h: r.thumb.h };
        const tx = dHash(img, cmp, 17, 8);
        const sharp = sharpness(img, r.text || r.overlay || r.thumb);
        // 画像の上（SOLD の三角がある所）が固定の見出しに隠れている時は、SOLD の判定に使わない
        const sold = useTriangle && !r.clipped ? detectSold(img, r.thumb) : { sold: false, score: 0 };
        const soldSeen = useTriangle && r.clipped ? 0 : 1;
        const fine = fineGrid(img, cmp, 48, 12);
        const boxes = relBoxes(r);
        let match = null, bestD = 1e9;
        // (1) 直前のフレームとの重なり：スクロール量から同じ位置にあった行を同じ商品とみなす
        if (prevRows && shift) {
          const tol = Math.max(6, L.H * 0.06);
          for (const pr of prevRows) {
            if (curRows.some(c => c.u === pr.u) || pr.col !== r.col) continue;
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
          curRows.push({ top: r.top, col: r.col, u: match });
          match.seen++;
          match.soldSeen = (match.soldSeen || 0) + soldSeen;
          match.soldVotes += sold.sold ? 1 : 0;
          const small = await cropToBlob(canvas, r.row, 0.6, DUPE_W);
          dupes.push({ id: uid(), of: match.id, dist: bestD, t, top: r.top, blob: small, row: r.row, textBox: boxes.text, overlayBox: boxes.overlay, badgeBox: boxes.badge, nameBox: boxes.name, sold: sold.sold, thumbHash: th, textHash: tx, sharp });
          perFrame[fi].dupes++;
          // カード表示：画像の上が隠れていない（より全体が見えている）写真の方を使う。それ以外はくっきりした方
          const better = L.mode === 'badge' ? r.thumb.h > match.thumbH + 2 : sharp > match.sharp * 1.15;
          if (better) {
            match.thumbH = r.thumb.h; match.fi = fi; match.rowAbs = r.row; match.badgeAbs = r.badge; match.nameAbs = r.name;
            match.sharp = sharp;
            match.blob = await cropToBlob(canvas, r.row, 0.85, maxWidth);
            match.t = t;
            match.scale = Math.min(1, maxWidth / r.row.w);
            match.textBox = boxes.text; match.overlayBox = boxes.overlay;
          }
        } else {
          const nu = {
            id: uid(), t, seen: 1, soldSeen, soldVotes: sold.sold ? 1 : 0, soldScore: sold.score,
            thumbHash: th, textHash: tx, sharp, inferred: r.inferred,
            blob: await cropToBlob(canvas, r.row, 0.85, maxWidth), scale: Math.min(1, maxWidth / r.row.w),
            textBox: boxes.text, overlayBox: boxes.overlay, fine,
            fi, first: fi, thumbH: r.thumb.h, rowAbs: r.row, badgeAbs: r.badge, nameAbs: r.name,
          };
          perFrame[fi].fresh++;
          uniq.push(nu);
          curRows.push({ top: r.top, col: r.col, u: nu });
        }
      }
      prevRows = curRows;
      perFrame[fi].cards = rows.length;
      if (src.kind === 'photo') onLog(`${src.label(fi)}: カード ${rows.length}件を検出（新しい物 ${perFrame[fi].fresh}件・重複 ${perFrame[fi].dupes}件）`);
    }
    onLog(`検出した商品 ${uniq.length}件・重複 ${dupes.length}件`);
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
        if (r.text) ctx.strokeRect(r.text.x, r.text.y, r.text.w, r.text.h);
        if (r.badge) { ctx.strokeStyle = '#ec4899'; ctx.strokeRect(r.badge.x, r.badge.y, r.badge.w, r.badge.h); }
        if (r.overlay) { ctx.strokeStyle = '#a855f7'; ctx.strokeRect(r.overlay.x, r.overlay.y, r.overlay.w, r.overlay.h); }
      }
      debugBlob = await cropToBlob(canvas, { x: 0, y: 0, w: canvas.width, h: canvas.height }, 0.7, 600);
    }

    // 3) 文字認識（重複を除いた商品だけ）。縮小しない元の解像度の写真から、カードごとに切り取って読む
    const results = new Map();
    const order = uniq.map((u, i) => i).sort((a, b) => uniq[a].fi - uniq[b].fi || a - b);
    const full = document.createElement('canvas');
    let loaded = -1, k = 1, done = 0;
    const status = m => onProgress({ phase: `文字認識の準備: ${m.status}`, ratio: 0.5 });
    for (const i of order) {
      if (isCancelled()) throw new Error('キャンセルしました');
      onProgress({ phase: `文字を読み取り中（${done + 1}/${uniq.length}）`, ratio: 0.5 + 0.5 * (done / Math.max(1, uniq.length)) });
      done++;
      const u = uniq[i];
      if (loaded !== u.fi) {
        await src.grabFull(u.fi, full);
        loaded = u.fi;
        k = full.width / maxWidth;
      }
      let res;
      try {
        if (L.mode === 'badge') {
          res = await readCard(full, mulBox(u.badgeAbs, k), mulBox(u.nameAbs, k), rules, status);
        } else {
          // リスト・グリッド：その商品の行だけを元の解像度で切り取って読む
          const rb = u.rowAbs, c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(rb.w * k)); c.height = Math.max(1, Math.round(rb.h * k));
          c.getContext('2d').drawImage(full, rb.x * k, rb.y * k, rb.w * k, rb.h * k, 0, 0, c.width, c.height);
          res = await readItem(c, mulBox(u.textBox, k), status, rules, mulBox(u.overlayBox, k));
          const pOk = res.price !== null && plausiblePrice(res.price, rules);
          const g = garbleCheck(res.name);
          res.rawName = res.name;
          res.nameStatus = g.empty ? 'empty' : g.garbled ? 'garbled' : 'ok';
          res.nameWhy = g.why;
          if (g.garbled) res.name = '';
          res.priceStatus = res.price === null ? 'unreadable' : !pOk ? 'implausible' : res.priceMismatch ? 'unsure' : 'ok';
          if (!pOk && res.price !== null) { res.priceRead = res.price; res.price = null; res.priceMismatch = true; }
        }
      } catch (e) {
        throw new Error(`文字認識でエラーが発生しました（${done}件目）: ${e && e.stack ? e.stack : e}`);
      }
      results.set(i, res);
      const first = res.priceTries ? `（読み: ${res.priceTries}）` : res.priceFirst !== undefined && res.priceFirst !== null ? `（最初の読み「${res.priceFirst}」）` : '';
      const priceTxt = (res.price !== null ? '¥' + res.price.toLocaleString() : res.priceStatus === 'implausible' ? `除外（あり得ない値段 ${res.priceRead}）` : res.priceStatus === 'mismatch' ? `価格を要確認（読みが割れた ${res.priceMis || ''}）` : '価格を要確認（値段が読めない）') + first;
      if (res.nameStatus === 'garbled') onLog(`${done}/${uniq.length}: 除外（商品名が文字化け: ${res.nameWhy || '読めない'}）「${(res.rawName || '').slice(0, 30)}」 ${priceTxt}`);
      else onLog(`${done}/${uniq.length}: ${res.name || (res.nameStatus === 'none' ? '（商品名の欄なし）' : '（商品名なし）')} ${priceTxt}${res.priceStatus === 'unsure' ? '（要確認）' : ''}`);
    }
    const items = [];
    const why = { noPrice: 0, mismatch: 0, garbled: 0, implausible: 0 };
    const exclude = (u, it, reason, text, pf) => dupes.push({ id: u.id, of: null, reason, why: text, dist: 1e6, t: u.t, top: 0, blob: u.blob, row: { w: maxWidth }, sold: it.sold, thumbHash: u.thumbHash, textHash: u.textHash, item: it });
    for (let i = 0; i < uniq.length; i++) {
      const u = uniq[i], res = results.get(i);
      const pf = perFrame[u.first];
      if (res.priceStatus === 'unreadable') { why.noPrice++; pf.noPrice = (pf.noPrice || 0) + 1; }
      if (res.priceStatus === 'mismatch') { why.mismatch++; pf.noPrice = (pf.noPrice || 0) + 1; }
      const it = {
        id: u.id,
        name: res.name,
        price: res.price,
        priceConf: res.priceConf,
        priceMismatch: !!res.priceMismatch,
        sold: (useTriangle && (u.soldSeen ? u.soldVotes / u.soldSeen >= 0.5 : u.soldVotes > 0)) || (useText && textHasSold(res.raw, rules)),
        soldVotes: u.soldVotes, seen: u.seen,
        blob: u.blob,
        thumbHash: u.thumbHash,
        textHash: u.textHash,
        inferred: u.inferred,
        raw: res.raw,
        textBox: scaleBox(u.textBox, u.scale), overlayBox: scaleBox(u.overlayBox, u.scale),
      };
      if (res.nameStatus === 'garbled') {
        // 文字化けした件は商品にしない。黙って消さず「除いた分」に理由付きで残す（戻せる）
        why.garbled++; pf.garbled = (pf.garbled || 0) + 1;
        exclude(u, { ...it, name: '' }, 'garbled', res.nameWhy);
        continue;
      }
      if (L.mode === 'badge' && (res.priceStatus === 'mismatch' || res.priceStatus === 'unreadable')) {
        // 価格バッジの読みが割れた・読めない物は商品にしない（間違った価格を入れるより弾く）。「除いた分」に残す（戻せる）
        exclude(u, it, 'price', res.priceStatus === 'mismatch' ? `価格を要確認（読みが割れた: ${res.priceMis || ''}）` : '価格を要確認（値段が読めない）');
        continue;
      }
      if (res.priceStatus === 'implausible') {
        // あり得ない値段（フリマの下限・上限の外）は商品にしない
        why.implausible++; pf.implausible = (pf.implausible || 0) + 1;
        exclude(u, it, 'implausible', `あり得ない値段 ¥${Number(res.priceRead).toLocaleString()}`);
        continue;
      }
      items.push(it);
    }
    // 同じ取り込みの価格の中央値と比べて、桁違い（10倍以上・20分の1以下）の物は「あり得ない値段」として除く
    // （安い側は付属品・ベルトなど本当に安い物があるので幅を広めに）
    {
      const ps = items.map(i => i.price).filter(v => v !== null).sort((a, b) => a - b);
      if (ps.length >= 5) {
        const med = ps[ps.length >> 1];
        for (let k = items.length - 1; k >= 0; k--) {
          const it = items[k];
          if (it.price === null || (it.price < med * 10 && it.price > med / 20)) continue;
          const u = uniq.find(x => x.id === it.id);
          why.implausible++;
          if (u && perFrame[u.first]) perFrame[u.first].implausible = (perFrame[u.first].implausible || 0) + 1;
          const text = `中央値 ¥${med.toLocaleString()} の${it.price > med ? '約' + Math.round(it.price / med) + '倍' : '約' + Math.round(med / it.price) + '分の1'}`;
          onLog(`除外（あり得ない値段: ${it.name || '商品名なし'} ¥${it.price.toLocaleString()}・${text}）`);
          exclude(u || { id: it.id, t: 0, blob: it.blob, thumbHash: it.thumbHash, textHash: it.textHash }, it, 'implausible', `あり得ない値段 ¥${it.price.toLocaleString()}（${text}）`);
          items.splice(k, 1);
        }
      }
    }
    // 4) 商品名＋価格が同じで、商品画像もほぼ同じ物は同じ商品（写真の重なりの取りこぼし対策）。黙って消さず重複に回す
    const kept = [];
    for (const it of items) {
      const k = itemKey(it.name, it.price);
      const twin = it.price !== null && it.name && kept.find(o => itemKey(o.name, o.price) === k && hamming(o.thumbHash, it.thumbHash) <= 10);
      if (twin) {
        twin.seen += it.seen;
        const u = uniq.find(x => x.id === it.id);
        if (u && perFrame[u.first]) { perFrame[u.first].fresh--; perFrame[u.first].dupes++; }
        dupes.push({ id: it.id, of: twin.id, dist: hamming(twin.thumbHash, it.thumbHash), t: u ? u.t : 0, top: 0, blob: it.blob, row: { w: it.blob ? maxWidth : DUPE_W }, textBox: it.textBox, overlayBox: it.overlayBox, sold: it.sold, thumbHash: it.thumbHash, textHash: it.textHash, sameText: true });
      } else kept.push(it);
    }
    for (const d of dupes) d.where = src.label(d.t);
    const firstOf = new Map(uniq.map(u => [u.id, u.first]));
    for (const it of kept) {
      const pf = perFrame[firstOf.get(it.id)];
      if (!pf) continue;
      pf.name = (pf.name || 0) + (it.name ? 1 : 0);
      pf.price = (pf.price || 0) + (it.price !== null ? 1 : 0);
    }
    // 1枚ごとの結果（検出したカード・商品名が読めた・価格が読めた・文字化け・重複）
    const sameText = dupes.filter(d => d.sameText).length;
    const realDupes = dupes.filter(d => !d.reason).length;
    onLog(`― 1枚ごとの結果（${src.kind === 'photo' ? '画像 ' + src.count + '枚' : '動画 ' + frames + 'フレーム'}）―`);
    for (let fi = 0; fi < src.count; fi++) {
      const f = perFrame[fi];
      if (!f) continue;
      if (f.skipped) { onLog(`${src.label(fi)}: 一覧の画面ではないので飛ばした`); continue; }
      if (src.kind !== 'photo' && !f.cards) continue;
      onLog(`${src.label(fi)}: カード ${f.cards}件・新規 ${f.fresh}件・商品名 ${f.name || 0}件・価格 ${f.price || 0}件・価格要確認 ${f.noPrice || 0}件・文字化け ${f.garbled || 0}件・あり得ない値段 ${f.implausible || 0}件・重複 ${f.dupes}件`);
    }
    const nOk = kept.filter(i => i.name).length, pOk = kept.filter(i => i.price !== null).length;
    onLog(`合計: カード ${perFrame.reduce((a, f) => a + (f ? f.cards : 0), 0)}件を検出 → 新規 ${kept.length}件・重複 ${realDupes}件・除外 ${dupes.filter(d => d.reason).length}件（文字化け ${why.garbled}・あり得ない値段 ${why.implausible}・価格を要確認 ${why.noPrice + why.mismatch}）`);
    if (kept.length) onLog(`読めた割合: 商品名 ${nOk}/${kept.length}件（${Math.round(nOk * 100 / kept.length)}%）・価格 ${pOk}/${kept.length}件（${Math.round(pOk * 100 / kept.length)}%）${L.mode === 'badge' && !L.nameH ? '（この画面には商品名が出ていません）' : ''}`);
    onLog(`理由別: 値段が読めない ${why.noPrice}件／読みが割れた ${why.mismatch}件／商品名が文字化け ${why.garbled}件／あり得ない値段 ${why.implausible}件／重複 ${realDupes}件／除外 合計 ${dupes.filter(d => d.reason).length}件${sameText ? '（うち商品名と価格が同じ ' + sameText + '件）' : ''}`);
    onProgress({ phase: '完了', ratio: 1 });
    return {
      items: kept, dupes, debugBlob,
      stats: { source: src.kind, unit: src.unit, maxWidth, ...src.info, frames, skippedStatic, skippedOther, overlapHits, layout: { ...L, cols: L.cols } , reasons: why },
    };
  }
}

// 重複・文字化けとして除いた出現を、別の商品として戻す（その場で文字認識する）
export async function restoreDupe(d, rules) {
  if (d.reason && d.item) return { ...d.item, restored: true };
  const scale = d.sameText ? 1 : Math.min(1, DUPE_W / d.row.w);
  let res;
  if (d.badgeBox) {
    // 価格バッジのカード：切り抜き画像を拡大して読む
    const bmp = await createImageBitmap(d.blob);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0); bmp.close && bmp.close();
    res = await readCard(c, scaleBox(d.badgeBox, scale), d.nameBox ? scaleBox(d.nameBox, scale) : null, rules, null);
  } else {
    const tb = scaleBox(d.textBox, scale), ob = scaleBox(d.overlayBox, scale);
    res = await readItem(d.blob, tb, null, rules, ob);
  }
  return {
    id: d.id, name: res.name, price: res.price, priceConf: res.priceConf, priceMismatch: res.priceMismatch, sold: d.sold,
    soldVotes: d.sold ? 1 : 0, seen: 1, blob: d.blob, thumbHash: d.thumbHash, textHash: d.textHash, raw: res.raw, textBox: scaleBox(d.textBox, scale), overlayBox: scaleBox(d.overlayBox, scale),
    restored: true,
  };
}
