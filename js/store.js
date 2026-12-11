// 保存・前回との突き合わせ・集計・JSON 書き出し/読み込み
import * as db from './db.js';
import { itemKey, normName, mean, median } from './parse.js';
import { platformOf } from './platforms.js';

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

// 保存済みデータを 商品名＋価格 のキーで引ける形にする（各キーの最新の観測）
export async function latestByKey() {
  const items = await db.getAll('items');
  const map = new Map();
  for (const it of items) {
    const cur = map.get(it.key);
    if (!cur || cur.capturedAt < it.capturedAt) map.set(it.key, it);
  }
  return map;
}

// 確認画面で確定した下書きを保存する
export async function saveCapture({ items, label, videoName, dupCount, capturedAt, device, platform, source }) {
  const now = capturedAt || new Date().toISOString();
  const captureId = uid();
  const lbl = (label || '').trim();
  const pf = platform || 'mercari';
  // 前回との突き合わせは同じプラットフォームの中だけで行う（出品は各サービスごとに別物のため）
  const allPrev = (await db.getAll('items')).filter(it => platformOf(it) === pf);
  const latest = new Map();
  for (const it of allPrev) {
    // 同じ検索ワードの観測を優先して突き合わせる
    const cur = latest.get(it.key);
    const better = !cur || (cur.label !== lbl && it.label === lbl) || ((cur.label === lbl) === (it.label === lbl) && cur.capturedAt < it.capturedAt);
    if (better) latest.set(it.key, it);
  }
  const ops = [];
  const newKeys = new Set();
  let soldNow = 0;
  const saved = [];
  for (const d of items) {
    const key = itemKey(d.name, d.price);
    newKeys.add(key);
    const prev = latest.get(key);
    const id = uid();
    const imageId = 'img_' + id;
    const rec = {
      id, key, name: d.name, price: d.price, sold: !!d.sold,
      capturedAt: now, captureId, label: lbl, imageId, device: device || '', platform: pf,
      thumbHash: d.thumbHash || null,
      listingId: prev ? (prev.listingId || prev.id) : id,
      prevId: prev ? prev.id : null,
      firstSeen: prev ? (prev.firstSeen || prev.capturedAt) : now,
      change: null, soldWindow: null,
    };
    if (prev) {
      if (!prev.sold && rec.sold) {
        // 前回は売れていなかった → 今回 SOLD：この間に売れた（確定）
        rec.change = 'sold';
        rec.soldWindow = { from: prev.capturedAt, to: now, confirmed: true };
        soldNow++;
      } else if (prev.sold && rec.sold) {
        rec.change = 'sold-before';
        rec.soldWindow = prev.soldWindow || null;
      } else if (!prev.sold && !rec.sold) {
        rec.change = 'still';
      } else {
        rec.change = 'unsold-again';
      }
    } else if (rec.sold) {
      rec.change = 'sold-first-seen';
    }
    ops.push({ store: 'items', value: rec });
    ops.push({ store: 'images', value: { id: imageId, blob: d.blob } });
    saved.push(rec);
  }
  // 前回（同じ検索ワード）にあった未販売の商品で、今回見当たらない物 → 取り下げ等の可能性（目安）
  const disappeared = [];
  if (lbl) {
    const captures = (await db.getAll('captures')).filter(c => c.label === lbl && platformOf(c) === pf).sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1));
    const prevCap = captures[0];
    if (prevCap) {
      for (const it of allPrev) {
        if (it.captureId !== prevCap.id || it.sold || newKeys.has(it.key)) continue;
        disappeared.push({ itemId: it.id, name: it.name, price: it.price, lastSeen: it.capturedAt });
        ops.push({ store: 'items', value: { ...it, gone: { from: it.capturedAt, to: now, confirmed: false } } });
      }
    }
  }
  const cap = {
    id: captureId, capturedAt: now, label: lbl, videoName: videoName || '', device: device || '', platform: pf, source: source || '',
    count: items.length, dupCount: dupCount || 0, soldNow, disappeared,
  };
  ops.push({ store: 'captures', value: cap });
  await db.writeMany(ops);
  return { capture: cap, saved };
}

export async function deleteItem(id) {
  const it = await db.get('items', id);
  if (!it) return;
  await db.writeMany([{ store: 'items', delete: id }, { store: 'images', delete: it.imageId }]);
}

// 1回分の取り込みを丸ごと破棄する：その回の記録・画像・取り込み履歴を消し、
// その回の保存で前の回の記録に付けた「消えた」印（gone）を元に戻す。他の回の記録はそのまま。
// 破棄した回は meta 'discarded' に控え、別の端末の書き出しを読み込んでも戻ってこないようにする。
export async function discardCapture(captureId) {
  const cap = await db.get('captures', captureId);
  const items = (await db.getAll('items')).filter(it => it.captureId === captureId);
  const ops = [];
  for (const it of items) {
    ops.push({ store: 'items', delete: it.id });
    if (it.imageId) ops.push({ store: 'images', delete: it.imageId });
  }
  if (cap) {
    for (const d of cap.disappeared || []) {
      const it = await db.get('items', d.itemId);
      if (it && it.captureId !== captureId && it.gone && it.gone.to === cap.capturedAt) {
        const { gone, ...rest } = it;
        ops.push({ store: 'items', value: rest });
      }
    }
  }
  ops.push({ store: 'captures', delete: captureId });
  const tomb = (await db.get('meta', 'discarded')) || { k: 'discarded', ids: [] };
  if (!tomb.ids.includes(captureId)) tomb.ids.push(captureId);
  ops.push({ store: 'meta', value: tomb });
  await db.writeMany(ops);
  return { items: items.length };
}

export async function updateItem(id, patch) {
  const it = await db.get('items', id);
  if (!it) return;
  const next = { ...it, ...patch };
  next.key = itemKey(next.name, next.price);
  await db.put('items', next);
}

export async function imageBlob(imageId) {
  const r = await db.get('images', imageId);
  return r ? r.blob : null;
}

// 商品名で検索して、商品名ごとに集計する（判断は Muse が行うので、ここは表示用の集計まで）
export async function search(q, platform) {
  const items = (await db.getAll('items')).filter(i => !platform || platformOf(i) === platform);
  const nq = normName(q);
  const hit = nq ? items.filter(i => normName(i.name).includes(nq)) : items;
  hit.sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1));
  const groups = new Map();
  for (const it of hit) {
    const k = normName(it.name) || '（商品名なし）';
    if (!groups.has(k)) groups.set(k, { name: it.name, items: [] });
    groups.get(k).items.push(it);
  }
  const summarize = list => {
    // 再撮影で同じ出品を何度も記録しているので、出品（listingId）単位にまとめて数える
    const byListing = new Map();
    for (const it of list) {
      const lid = it.listingId || it.id;
      const cur = byListing.get(lid);
      if (!cur) byListing.set(lid, { sold: it.sold, price: it.price, latest: it });
      else {
        cur.sold = cur.sold || it.sold;
        if (it.capturedAt > cur.latest.capturedAt) { cur.latest = it; cur.price = it.price; }
      }
    }
    const listings = [...byListing.values()];
    const soldPrices = listings.filter(l => l.sold && Number.isFinite(l.price)).map(l => l.price);
    const allPrices = listings.filter(l => Number.isFinite(l.price)).map(l => l.price);
    return {
      count: listings.length,
      soldCount: soldPrices.length,
      soldMean: mean(soldPrices),
      soldMedian: median(soldPrices),
      allMedian: median(allPrices),
      observations: list.length,
    };
  };
  const out = [...groups.values()].map(g => ({ ...g, ...summarize(g.items) }));
  out.sort((a, b) => b.count - a.count);
  return { groups: out, total: summarize(hit), hits: hit };
}

export async function captures() {
  const c = await db.getAll('captures');
  return c.sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1));
}

// ---------- JSON 書き出し・読み込み（タブレットや ZimaBoard への引っ越し用） ----------

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function base64ToBlob(b64, type) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: type || 'image/jpeg' });
}

export async function exportJSON({ withImages, device }) {
  const [items, caps] = await Promise.all([db.getAll('items'), db.getAll('captures')]);
  const out = {
    app: 'mercolle', format: 1, exportedAt: new Date().toISOString(), exportedFrom: device || '',
    note: '価格は円（整数）。sold=true は SOLD 表示あり。soldWindow は「前回未販売→今回SOLD」の間に売れた期間。gone は前回あって今回見当たらない（取り下げ等の可能性、目安）。device は取り込んだ端末。platform はサービス（mercari / yfleamarket / rakuma / yauction / other。無い物は mercari）。',
    captures: caps, items,
  };
  if (withImages) {
    const imgs = await db.getAll('images');
    out.images = [];
    for (const im of imgs) {
      if (!im.blob) continue;
      out.images.push({ id: im.id, type: im.blob.type, data: await blobToBase64(im.blob) });
    }
  }
  return new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' });
}

export async function importJSON(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('JSON として読めませんでした: ' + e.message); }
  if (!data || data.app !== 'mercolle' || !Array.isArray(data.items)) throw new Error('メルコレの書き出しファイルではありません（app: "mercolle" と items が必要です）。');
  const ops = [];
  // この端末で破棄した取り込みは、読み込んでも戻さない
  const discarded = new Set(((await db.get('meta', 'discarded')) || { ids: [] }).ids);
  for (const c of data.captures || []) { if (!discarded.has(c.id)) ops.push({ store: 'captures', value: c }); }
  for (const it of data.items) {
    if (!it.id || discarded.has(it.captureId)) continue;
    ops.push({ store: 'items', value: { ...it, key: itemKey(it.name, it.price) } });
  }
  for (const im of data.images || []) ops.push({ store: 'images', value: { id: im.id, blob: base64ToBlob(im.data, im.type) } });
  // 撮る物リスト（v1.5.0 までの書き出しに入っている shotlists）は v1.6.0 で廃止したので読み込まない
  await db.writeMany(ops);
  return { items: data.items.length, captures: (data.captures || []).length, images: (data.images || []).length };
}
