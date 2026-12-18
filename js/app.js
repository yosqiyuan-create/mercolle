// メルコレ 画面の制御
import * as db from './db.js';
import { importVideo, importPhotos, restoreDupe } from './importer.js';
import * as PF from './platforms.js';
import { itemKey, yen } from './parse.js';
import * as store from './store.js';

const $ = id => document.getElementById(id);
const VERSION = self.MERCOLLE_VERSION || '?';
const LS = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch (_) { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} } };

// ---------- エラー表示（全文を窓で表示＋全文コピー） ----------

function errText(e) {
  if (!e) return '不明なエラー';
  if (typeof e === 'string') return e;
  const parts = [];
  if (e.name || e.message) parts.push(`${e.name || 'Error'}: ${e.message || ''}`);
  if (e.stack && !String(e.stack).includes(e.message || '\u0000')) parts.push(e.stack);
  else if (e.stack) parts.push(e.stack);
  if (!parts.length) { try { parts.push(JSON.stringify(e)); } catch (_) { parts.push(String(e)); } }
  return parts.join('\n');
}

// ---------- ログ窓（今していることを1行ずつ） ----------
const logLines = [];
function hms(d = new Date()) { return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); }
export function log(msg) {
  const box = $('logBox');
  for (const line of String(msg).split('\n')) {
    const t = `${hms()} ${line}`;
    logLines.push(t);
    const div = document.createElement('div');
    div.textContent = t;
    box.appendChild(div);
  }
  while (logLines.length > 1000) { logLines.shift(); box.firstChild && box.removeChild(box.firstChild); }
  box.scrollTop = box.scrollHeight;
}
// 取り込み中は「取り込み中…」の窓の中にログを移して見えるようにする
function logToBusy(on) {
  const box = $('logBox');
  (on ? $('logBusy') : $('logHome')).appendChild(box);
  box.scrollTop = box.scrollHeight;
}
if ($('logCopy')) $('logCopy').onclick = async () => {
  const t = logLines.join('\n');
  try { await navigator.clipboard.writeText(t); toast('コピーしました'); }
  catch (_) {
    const ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('コピーしました');
  }
};

export function showError(e, context) {
  const text = [
    context ? `【${context}】` : '',
    errText(e),
    '',
    `メルコレ v${VERSION}`,
    `日時: ${new Date().toLocaleString('ja-JP')}`,
    `端末: ${navigator.userAgent}`,
  ].filter(Boolean).join('\n');
  console.error(e);
  log('エラー:\n' + text);
  $('errorText').value = text;
  $('errorModal').hidden = false;
}

$('errorClose').onclick = () => { $('errorModal').hidden = true; };
$('errorCopy').onclick = async () => {
  const t = $('errorText').value;
  try { await navigator.clipboard.writeText(t); toast('コピーしました'); }
  catch (_) { $('errorText').select(); document.execCommand('copy'); toast('コピーしました'); }
};
window.addEventListener('error', ev => showError(ev.error || ev.message, '予期しないエラー'));
window.addEventListener('unhandledrejection', ev => showError(ev.reason, '予期しないエラー（非同期）'));

function toast(msg, ms = 2500) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtDate(iso) { if (!iso) return '—'; const d = new Date(iso); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
const pfTag = x => '<span class="tag pf">' + esc(PF.platformLabel(PF.platformOf(x))) + '</span> ';
function fmtDay(iso) { if (!iso) return '—'; const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()}`; }

// ---------- バージョン表示と更新ボタン ----------

$('ver').textContent = 'v' + VERSION;

let waitingSW = null;
let swReg = null;
let updateRequested = false; // 「更新」を押した時だけ再読み込みする（初回インストール時の再読み込みで処理が中断されないように）
const upBtn = $('updateBtn');

function setUpBtn(text, mode) {
  upBtn.textContent = text;
  upBtn.classList.toggle('ready', mode === 'ready');
  upBtn.disabled = mode === 'busy';
}

// 新しい版が届いて待機中の時は、ボタンを目立たせる
function showUpdate(sw) {
  waitingSW = sw;
  setUpBtn('新しい版に更新', 'ready');
}

// 公開中の最新版の番号を調べる（sw.js はキャッシュされないので、常にサーバーの最新が返る）
async function latestVersion() {
  const r = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error(`最新版の確認に失敗しました（HTTP ${r.status}）`);
  const m = (await r.text()).match(/const VERSION = '([^']+)'/);
  if (!m) throw new Error('最新版の番号を読み取れませんでした');
  return m[1];
}

function applyWaiting() {
  updateRequested = true;
  setUpBtn('更新中…', 'busy');
  waitingSW.postMessage({ type: 'SKIP_WAITING' });
  // 念のため、切り替わらない時は数秒後に再読み込み
  setTimeout(() => location.reload(), 4000);
}

function waitForWaiting(reg, ms) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      if (reg.waiting) return resolve(reg.waiting);
      if (Date.now() - t0 > ms) return resolve(null);
      setTimeout(tick, 300);
    };
    tick();
  });
}

// 「更新」ボタン：新しい版があるか確認し、あればボタン1つで最新化する
upBtn.onclick = async () => {
  if (waitingSW) { applyWaiting(); return; }
  setUpBtn('確認中…', 'busy');
  try {
    if (!navigator.onLine) { toast('ネットに繋がっていないため確認できません'); setUpBtn('更新'); return; }
    const latest = await latestVersion();
    if (swReg) { try { await swReg.update(); } catch (_) {} }
    if (latest === VERSION) {
      toast(`最新です（v${VERSION}）`);
      setUpBtn('更新');
      return;
    }
    toast(`新しい版 v${latest} を読み込んでいます…`, 6000);
    const w = swReg ? await waitForWaiting(swReg, 20000) : null;
    if (w) { waitingSW = w; applyWaiting(); return; }
    // Service Worker 経由で切り替わらない時は、古い保存ファイルを消して読み直す（データは消えません）
    updateRequested = true;
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('mercolle-')).map(k => caches.delete(k)));
    if (swReg) { try { await swReg.unregister(); } catch (_) {} }
    location.reload();
  } catch (e) {
    setUpBtn('更新');
    showError(e, '更新の確認中のエラー');
  }
};

if ('serviceWorker' in navigator) {
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !updateRequested) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => {
    swReg = reg;
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const sw = reg.installing;
      if (!sw) return;
      sw.addEventListener('statechange', () => {
        if (sw.state === 'installed' && navigator.serviceWorker.controller) showUpdate(sw);
      });
    });
    const check = () => reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 30 * 60 * 1000);
  }).catch(e => console.warn('Service Worker 登録失敗', e));
}

// ---------- 端末の種類（iPhone とタブレットのデータを合体した時の目印） ----------

function autoDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Androidタブレット';
  return 'PC';
}
// 端末の種類はアプリが自分で判定して記録に付ける
function deviceName() { return autoDeviceName(); }

// ---------- タブ ----------

document.querySelectorAll('.tabs button').forEach(b => {
  b.onclick = () => switchTab(b.dataset.tab);
});
function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(s => { s.hidden = s.id !== 'tab-' + name; });
  if (name === 'check') renderCheck();
  if (name === 'settings') renderOther();
  if (name === 'import') renderCaptures();
}

// ---------- 取り込みタブ ----------

$('keyword').value = LS.get('keyword', '');
$('keyword').addEventListener('input', () => LS.set('keyword', $('keyword').value));
// 動画のフレーム間隔はアプリ側で固定（利用者が触るツマミにしない）
const VIDEO_INTERVAL = 0.4;

// ---------- プラットフォーム ----------
// ボタンは各サービスの検索画面を開くだけ（本人が見る）。アプリから取りに行く事はしない

let currentPf = LS.get('platform', 'mercari');
if (!PF.allPlatforms().some(p => p.id === currentPf)) currentPf = 'mercari';

function renderPlatforms() {
  const all = PF.allPlatforms();
  // v1.12.0 サイトが12個になったので4列で折り返す
  $('pfButtons').style.setProperty('--n', Math.min(all.length, 4));
  // v1.12.0 押すと選んで（色が付く）、メルコレドロイドの中ではそのサイトの収集が始まる。ドロイドの外では検索を開く
  $('pfButtons').innerHTML = all.map(p => `<button class="btn pf${p.id === currentPf ? ' on' : ''}" role="radio" aria-checked="${p.id === currentPf}" data-pf="${p.id}">${esc(p.short).replace('ヤフーフリマ', 'ヤフー<wbr>フリマ')}</button>`).join('');
  updateOpenLink();
  updateKwRow();
}
function updateOpenLink() {
  const url = PF.searchURL(PF.platformById(currentPf), $('keyword').value.trim());
  const a = $('openSearch');
  a.href = url || '#';
  a.toggleAttribute('target', !!url);
}
// v1.15.0 eBay は検索ワードを使わない：eBay を選んでいる間は検索ワードの段（入力欄と「開く」）を隠す
function updateKwRow() {
  const row = document.querySelector('.kwrow');
  if (row) row.hidden = currentPf === 'ebay';
}
function selectPf(id) {
  currentPf = id;
  updateKwRow();
  LS.set('platform', id);
  $('pfButtons').querySelectorAll('[data-pf]').forEach(c => { const on = c.dataset.pf === id; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); });
  updateOpenLink();
}
$('keyword').addEventListener('input', updateOpenLink);
// v1.12.0 メルコレドロイドの中か（ドロイドが window.MercolleDroid.collect を出している）
function droidCollect() {
  try { const d = window.MercolleDroid; return d && typeof d.collect === 'function' ? d : null; } catch (_) { return null; }
}
$('pfButtons').addEventListener('click', ev => {
  const c = ev.target.closest('[data-pf]');
  if (!c) return;
  selectPf(c.dataset.pf);
  const pf = PF.platformById(c.dataset.pf);
  const word = $('keyword').value.trim();
  if (!pf.url) { switchTab('settings'); $('otherName').focus(); toast('「その他」の名前と検索URLを登録してください'); return; }
  // v1.14.0 eBay は検索ワードを使わない（ドロイドが日本から出品された物を分類ごとに広く集める）
  if (!word && pf.id !== 'ebay') { $('keyword').focus(); toast('検索ワードを入れてください'); return; }
  const url = PF.searchURL(pf, word);
  const d = droidCollect();
  // ドロイドへ押したサイトと検索ワードを渡す（ドロイドが開いて収集し、結果とログを出す）
  if (d) { d.collect(pf.id, word, url); return; }
  // ドロイドの外（iPhone・ブラウザ）や古いドロイドは、今までの「開く」と同じ動き（検索を開くだけ）
  updateOpenLink();
  $('openSearch').click();
});
$('openSearch').addEventListener('click', ev => {
  updateOpenLink();
  if (!PF.platformById(currentPf).url) { ev.preventDefault(); switchTab('settings'); $('otherName').focus(); toast('「その他」の名前と検索URLを登録してください'); }
});
$('keyword').addEventListener('keydown', ev => {
  if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); $('keyword').blur(); $('openSearch').click(); }
});

if ($('pickPhotos')) $('pickPhotos').onclick = () => $('photoInput').click();
$('photoInput').onchange = async () => {
  const fs = [...$('photoInput').files];
  $('photoInput').value = '';
  if (fs.length) await runImport({ kind: 'photo', files: fs });
};
if ($('pickVideo')) $('pickVideo').onclick = () => $('videoInput').click();
$('videoInput').onchange = async () => {
  const f = $('videoInput').files[0];
  $('videoInput').value = '';
  if (f) await runImport({ kind: 'video', files: [f] });
};

let cancelled = false;
$('cancelBtn').onclick = () => { cancelled = true; $('busyPhase').textContent = 'キャンセル中…'; };

// ---------- 時間の表示（撮影時間・取り込み時間） ----------
function fmtDur(ms) {
  const t = Math.max(0, Math.round(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return h ? `${h}時間${m}分${sec}秒` : m ? `${m}分${sec}秒` : `${sec}秒`;
}
function perMin(n, ms) { return ms > 0 ? (n / (ms / 60000)).toFixed(1) : '-'; }
// 撮影時間：メルコレドロイドが window.__mercolleShotInfo に入れて渡す。無ければ写真の更新日時の最初〜最後から推定
function shotTiming(input) {
  const info = window.__mercolleShotInfo;
  try { delete window.__mercolleShotInfo; } catch (_) { window.__mercolleShotInfo = undefined; }
  if (input.kind !== 'photo') return null;
  if (info && Number.isFinite(+info.ms || (info.endedAt - info.startedAt))) {
    const ms = Number.isFinite(+info.ms) ? +info.ms : info.endedAt - info.startedAt;
    return { count: +info.count || input.files.length, ms, startedAt: info.startedAt || null, endedAt: info.endedAt || null, stopped: !!info.stopped, from: 'droid' };
  }
  const ts = input.files.map(f => f.lastModified).filter(Number.isFinite);
  if (ts.length < 2) return null;
  const lo = Math.min(...ts), hi = Math.max(...ts);
  if (hi - lo < 5000 || hi - lo > 6 * 3600000) return null; // 同時に作られた写真・別々の日に撮った写真などは出さない
  return { count: input.files.length, ms: hi - lo, startedAt: lo, endedAt: hi, from: 'files' };
}
function shotLine(st) {
  if (!st) return null;
  return `撮影 ${st.count}枚 ${fmtDur(st.ms)}（${perMin(st.count, st.ms)}枚/分）${st.from === 'files' ? '（写真の時刻から）' : ''}${st.stopped ? '（途中で停止）' : ''}`;
}

async function runImport(input) {
  const pf = PF.platformById(currentPf);
  cancelled = false;
  const n = input.files.length;
  const t0 = Date.now();
  const shot = shotTiming(input);
  let ocrMs = null;
  log(`取り込み開始（${input.kind === 'photo' ? '写真 ' + n + '枚' : '動画 ' + (input.files[0].name || '')}・${pf.short}${$('keyword').value.trim() ? '・「' + $('keyword').value.trim() + '」' : ''}）`);
  $('busy').hidden = false;
  logToBusy(true);
  $('busyBar').style.width = '0%';
  let wake = null;
  try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (_) {}
  try {
    const interval = VIDEO_INTERVAL;
    const common = {
      interval,
      rules: pf.rules,
      isCancelled: () => cancelled,
      onLog: log,
      onProgress: p => {
        $('busyPhase').textContent = p.phase;
        if (typeof p.ratio === 'number') $('busyBar').style.width = Math.round(p.ratio * 100) + '%';
      },
    };
    const res = input.kind === 'photo' ? await importPhotos(input.files, common) : await importVideo(input.files[0], common);
    ocrMs = Date.now() - t0;
    draft = {
      createdAt: new Date().toISOString(),
      label: $('keyword').value.trim(),
      videoName: input.kind === 'photo' ? `写真${input.files.length}枚` : input.files[0].name,
      source: input.kind,
      platform: pf.id,
      items: res.items,
      dupes: res.dupes,
      debugBlob: res.debugBlob,
      stats: res.stats,
      restoredCount: 0,
      timing: { count: n, shotMs: shot ? shot.ms : null, shotFrom: shot ? shot.from : null, ocrMs },
    };
    await saveDraft();
    $('busy').hidden = true;
    logToBusy(false);
    log(`確認画面へ（新規 ${res.items.length}件・重複 ${res.dupes.filter(d => !d.reason).length}件・文字化けで除外 ${res.dupes.filter(d => d.reason === 'garbled').length}件・あり得ない値段で除外 ${res.dupes.filter(d => d.reason === 'implausible').length}件・価格を要確認で除外 ${res.dupes.filter(d => d.reason === 'price').length}件）`);
    if (!res.items.length) {
      const st = res.stats || {};
      const sizes = (st.sizes || []).map((z, i) => `${i + 1}${st.source === 'photo' ? '枚目' : ''}: ${z.w}×${z.h}${z.error ? '（' + z.error + '）' : ''}`).join('\n');
      showError(new Error(`商品を1件も検出できませんでした（${pf.short}）。\n\n画像の枚数: ${st.source === 'photo' ? (st.photos || 0) + '枚' : '動画 1本（' + (st.frames || 0) + 'フレーム）'}\n画像のサイズ:\n${sizes}\n\n推定したレイアウト: ` + JSON.stringify(st.layout)), '取り込み結果');
    }
    openReview();
  } catch (e) {
    $('busy').hidden = true;
    logToBusy(false);
    if (cancelled) { toast('取り込みをキャンセルしました'); log('キャンセルしました'); }
    else showError(e, '取り込み中のエラー');
  } finally {
    // 最後に、撮影時間と取り込み（OCR）時間を分けて1行ずつ
    const sl = shotLine(shot);
    if (sl) log(sl);
    const ms = ocrMs ?? (Date.now() - t0);
    log(`取り込み ${input.kind === 'photo' ? n + '枚' : '動画'} OCR ${fmtDur(ms)}${input.kind === 'photo' ? '（' + perMin(n, ms) + '枚/分）' : ''}${ocrMs === null ? '（途中で終了）' : ''}`);
    log('終了');
    try { wake && wake.release(); } catch (_) {}
  }
}

async function renderCaptures() {
  const caps = await store.captures();
  // まだ取り込みが無い間は「作業の順番」を開いておく
  const el = $('captureList');
  if (!el) return; // v1.11.0：取り込み履歴の欄は画面から外した
  if (!caps.length) { el.innerHTML = '<p class="hint">まだ取り込みはありません。</p>'; return; }
  el.innerHTML = caps.slice(0, 30).map(c => `
    <div class="cap" data-cap="${esc(c.id)}">
      <button class="btn small capdel" data-discard="${esc(c.id)}">破棄</button>
      <b>${esc(fmtDate(c.capturedAt))}</b> ${pfTag(c)}${c.source === 'photo' ? '<span class="tag">写真</span> ' : ''}${c.device ? '<span class="tag">' + esc(c.device) + '</span> ' : ''}${c.label ? '「' + esc(c.label) + '」' : ''}<br>
      保存 ${c.count}件・重複 ${c.dupCount}件${c.soldNow ? `・<b>前回から売れた ${c.soldNow}件</b>` : ''}${c.disappeared && c.disappeared.length ? `・消えた ${c.disappeared.length}件（取り下げ等の可能性）` : ''}
      ${c.disappeared && c.disappeared.length ? `<details><summary class="hint">消えた商品（目安）</summary>${c.disappeared.map(d => `<div class="hint">・${esc(d.name)} ${yen(d.price)}（前回 ${esc(fmtDay(d.lastSeen))}）</div>`).join('')}</details>` : ''}
    </div>`).join('');
}

// ---------- 取り込みの破棄（その回を丸ごと） ----------

let discardId = null;
$('captureList') && $('captureList').addEventListener('click', async ev => {
  const b = ev.target.closest('[data-discard]');
  if (!b) return;
  const c = (await store.captures()).find(x => x.id === b.dataset.discard);
  if (!c) { renderCaptures(); return; }
  discardId = c.id;
  $('discardWhat').textContent = `${fmtDate(c.capturedAt)} ${PF.platformLabel(c.platform)}${c.label ? '「' + c.label + '」' : ''} 保存 ${c.count}件`;
  $('discardModal').hidden = false;
});
$('discardCancel').onclick = () => { discardId = null; $('discardModal').hidden = true; };
$('discardOk').onclick = async () => {
  const id = discardId;
  discardId = null;
  $('discardModal').hidden = true;
  if (!id) return;
  try {
    const r = await store.discardCapture(id);
    toast(`取り込みを破棄しました（${r.items}件）`);
  } catch (e) { showError(e, '破棄のエラー'); }
  renderCaptures();
};

// ---------- 下書き（確認待ち）の保存 ----------

let draft = null;

async function saveDraft() {
  if (!draft) { await db.del('meta', 'draft'); return; }
  await db.put('meta', { k: 'draft', ...draft });
}

async function loadDraft() {
  const d = await db.get('meta', 'draft');
  $('resumeDraft').hidden = !d;
  return d;
}
$('resumeDraft').onclick = async () => {
  const d = await db.get('meta', 'draft');
  if (!d) { $('resumeDraft').hidden = true; return; }
  delete d.k;
  draft = d;
  openReview();
};

// ---------- 確認画面 ----------

let sameMap = new Map();
let selectedId = null;
const urls = new Map();
function blobURL(id, blob) {
  if (!blob) return '';
  if (!urls.has(id)) urls.set(id, URL.createObjectURL(blob));
  return urls.get(id);
}
function freeURLs() { for (const u of urls.values()) URL.revokeObjectURL(u); urls.clear(); }

async function openReview() {
  sameMap = await store.latestByKey();
  selectedId = null;
  $('review').hidden = false;
  if (draft.debugBlob) { $('detectImg').src = blobURL('__debug', draft.debugBlob); $('detectBox').hidden = false; } else $('detectBox').hidden = true;
  renderReview();
}

function closeReview() {
  $('review').hidden = true;
  freeURLs();
  draft = null;
  loadDraft();
  renderCaptures();
}

function timingHTML(d) {
  const t = d.timing;
  if (!t) return '';
  const parts = [];
  if (t.shotMs !== null && t.shotMs !== undefined) parts.push(`撮影 ${fmtDur(t.shotMs)}`);
  if (t.ocrMs !== null && t.ocrMs !== undefined) parts.push(`OCR ${fmtDur(t.ocrMs)}`);
  return parts.length ? '<br>' + parts.join('・') : '';
}

function renderStats() {
  const s = draft.stats || {};
  const n = draft.items.length;
  const dupN = draft.dupes.length;
  const dupOnly = draft.dupes.filter(d => !d.reason).length;
  const same = draft.items.filter(i => sameMap.has(itemKey(i.name, i.price))).length;
  $('reviewStats').innerHTML = `新規 <b>${n}</b>件・重複 <b>${dupOnly}</b>件${dupN - dupOnly ? `・除外 <b>${dupN - dupOnly}</b>件` : ''}${same ? `（うち保存済みと同じ品の可能性 ${same}件）` : ''}<br>${esc(PF.platformLabel(draft.platform))}${draft.label ? '・「' + esc(draft.label) + '」' : ''}・${s.frames || 0}${s.unit || 'フレーム'}${timingHTML(draft)}`;
  const garN = draft.dupes.filter(d => d.reason === 'garbled').length, impN = draft.dupes.filter(d => d.reason === 'implausible').length, prN = draft.dupes.filter(d => d.reason === 'price').length;
  $('dupeSummary').textContent = `除いた分（重複 ${dupOnly}件・文字化け ${garN}件・あり得ない値段 ${impN}件・価格を要確認 ${prN}件）`;
  $('reviewSave').textContent = `確認して保存する（${n}件）`;
  $('reviewSave').disabled = n === 0;
}

function itemHTML(it) {
  const same = sameMap.get(itemKey(it.name, it.price));
  const sel = selectedId === it.id;
  const low = it.price === null || !!it.priceMismatch;
  return `
  <div class="ritem${sel ? ' sel' : ''}" data-id="${it.id}">
    <div class="rimg" data-act="select"><img loading="lazy" src="${blobURL(it.id, it.blob)}" alt=""></div>
    <div class="rdata" data-act="select">
      <div class="rname" data-act="name">${it.name ? esc(it.name) : '<span class="hint">商品名？</span>'}</div>
      <div class="rprice${low ? ' lowconf' : ''}" data-act="price">${it.price === null ? '<span class="hint">価格？</span>' : esc(yen(it.price))}</div>
      <div class="rmeta">
        <span class="tag ${it.sold ? 'sold' : 'unsold'}" data-act="sold">${it.sold ? 'SOLD' : '販売中'}</span>
        ${low ? '<span class="tag warn">価格を要確認</span>' : ''}
        ${it.inferred ? '<span class="tag warn">行の間隔から補った行</span>' : ''}
        ${it.restored ? '<span class="tag">重複から戻した</span>' : ''}
        ${same ? `<span class="tag same">同じ品の可能性（${esc(PF.platformLabel(PF.platformOf(same)))} ${esc(fmtDay(same.capturedAt))}・${same.sold ? 'SOLD' : '販売中'}）</span>` : ''}
      </div>
      <button class="btn danger rdel" data-act="delete">削除</button>
    </div>
  </div>`;
}

function renderReview() {
  renderStats();
  $('reviewList').innerHTML = draft.items.length ? draft.items.map(itemHTML).join('') : '<div class="card hint">検出された商品はありません。</div>';
  renderDupes();
}

function rerenderItem(id) {
  const el = $('reviewList').querySelector(`.ritem[data-id="${CSS.escape(id)}"]`);
  const it = draft.items.find(i => i.id === id);
  if (!el || !it) { renderReview(); return; }
  el.outerHTML = itemHTML(it);
  renderStats();
}

$('reviewList').addEventListener('click', ev => {
  if (ev.target.closest('input')) return;
  const card = ev.target.closest('.ritem');
  if (!card) return;
  const id = card.dataset.id;
  const it = draft.items.find(i => i.id === id);
  const act = ev.target.closest('[data-act]')?.dataset.act;
  if (act === 'delete') {
    // 2段目：削除の確定
    draft.items = draft.items.filter(i => i.id !== id);
    selectedId = null;
    card.remove();
    renderStats();
    saveDraft();
    toast('削除しました');
    return;
  }
  if (act === 'price') return editField(card, it, 'price');
  if (act === 'name') return editField(card, it, 'name');
  if (act === 'sold') { it.sold = !it.sold; rerenderItem(id); saveDraft(); return; }
  // 1段目：選択（もう一度タップで解除）
  const prev = selectedId;
  selectedId = selectedId === id ? null : id;
  if (prev && prev !== id) rerenderItem(prev);
  rerenderItem(id);
});

function editField(card, it, field) {
  const target = card.querySelector(field === 'price' ? '.rprice' : '.rname');
  const input = document.createElement('input');
  input.className = 'edit';
  if (field === 'price') {
    input.type = 'text';
    input.inputMode = 'numeric';
    input.pattern = '[0-9]*';
    input.value = it.price ?? '';
    input.placeholder = '価格（数字のみ）';
  } else {
    input.type = 'text';
    input.value = it.name || '';
    input.placeholder = '商品名';
  }
  target.replaceWith(input);
  input.focus();
  input.select && input.select();
  let done = false;
  const commit = () => {
    if (done) return; done = true;
    if (field === 'price') {
      const digits = input.value.normalize('NFKC').replace(/[^\d]/g, '');
      it.price = digits ? parseInt(digits, 10) : null;
      it.priceConf = 100;
      it.priceMismatch = false;
    } else {
      it.name = input.value.trim();
    }
    rerenderItem(it.id);
    saveDraft();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
}

function renderDupes() {
  const byId = new Map(draft.items.map(i => [i.id, i]));
  // 似ていない物（判定が際どい物）を先に表示
  const list = [...draft.dupes].sort((a, b) => b.dist - a.dist);
  $('dupeList').innerHTML = list.length ? list.slice(0, 300).map(d => {
    const of = byId.get(d.of);
    if (d.reason) return `<div class="dupe" data-id="${d.id}">
      <div><div class="hint">${esc(d.where || '')}・${d.reason === 'garbled' ? '商品名が文字化け' + (d.why ? '（' + esc(d.why) + '）' : '') : esc(d.why || 'あり得ない値段')}</div><img loading="lazy" src="${blobURL(d.id, d.blob)}" alt=""></div>
      <div><button class="btn small" data-act="restore">商品として戻す</button></div>
    </div>`;
    return `<div class="dupe" data-id="${d.id}">
      <div><div class="hint">${esc(d.where || '')}${d.sameText ? '・商品名と価格も同じ' : ''}</div><img loading="lazy" src="${blobURL(d.id, d.blob)}" alt=""></div>
      <div><div class="hint">同じと判定${of ? '' : '（削除済み）'}</div>${of ? `<img loading="lazy" src="${blobURL(of.id, of.blob)}" alt="">` : ''}
      <button class="btn small" data-act="restore">別の商品として戻す</button></div>
    </div>`;
  }).join('') + (list.length > 300 ? `<p class="hint">ほか ${list.length - 300}件（ほぼ同一の画像）</p>` : '') : '<p class="hint">ありません。</p>';
}

$('dupeList').addEventListener('click', async ev => {
  const b = ev.target.closest('[data-act="restore"]');
  if (!b) return;
  const row = b.closest('.dupe');
  const d = draft.dupes.find(x => x.id === row.dataset.id);
  if (!d) return;
  b.disabled = true; b.textContent = '読み取り中…';
  try {
    const it = await restoreDupe(d, PF.platformById(draft.platform).rules);
    draft.dupes = draft.dupes.filter(x => x.id !== d.id);
    draft.items.push(it);
    await saveDraft();
    renderReview();
    toast('別の商品として戻しました（一覧の最後）');
  } catch (e) {
    b.disabled = false; b.textContent = '別の商品として戻す';
    showError(e, '重複から戻す時のエラー');
  }
});

$('reviewDiscard').onclick = async () => {
  const b = $('reviewDiscard');
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1'; b.textContent = '本当に破棄';
    setTimeout(() => { b.dataset.armed = ''; b.textContent = '破棄'; }, 3000);
    return;
  }
  b.dataset.armed = ''; b.textContent = '破棄';
  await db.del('meta', 'draft');
  closeReview();
  toast('取り込みを破棄しました');
};

$('reviewSave').onclick = async () => {
  const missing = draft.items.filter(i => i.price === null).length;
  const b = $('reviewSave');
  if (missing && b.dataset.armed !== '1') {
    b.dataset.armed = '1';
    b.textContent = `価格が空の ${missing}件があります。このまま保存`;
    return;
  }
  b.dataset.armed = '';
  b.disabled = true;
  try {
    const { capture } = await store.saveCapture({
      items: draft.items,
      label: draft.label,
      videoName: draft.videoName,
      platform: draft.platform || 'mercari',
      source: draft.source || 'video',
      device: deviceName(),
      dupCount: draft.dupes.filter(d => !d.reason).length,
    });
    await db.del('meta', 'draft');
    closeReview();
    let msg = `${capture.count}件を保存しました`;
    if (capture.soldNow) msg += `・前回から売れた ${capture.soldNow}件`;
    if (capture.disappeared.length) msg += `・消えた ${capture.disappeared.length}件`;
    toast(msg, 5000);
  } catch (e) {
    showError(e, '保存中のエラー');
  } finally {
    b.disabled = false;
  }
};

// ---------- 照合タブ（保存後の見比べ・修正・削除） ----------
// 保存した記録を、元の写真（その商品の切り出し画像）と並べて、取り込みごとにまとめて出す

const changeLabel = it => {
  if (it.change === 'sold' && it.soldWindow) return `<span class="tag sold">売れた確定 ${esc(fmtDay(it.soldWindow.from))}〜${esc(fmtDay(it.soldWindow.to))}</span>`;
  if (it.gone) return `<span class="tag warn">消えた ${esc(fmtDay(it.gone.from))}〜${esc(fmtDay(it.gone.to))}</span>`;
  return '';
};

let checkItems = new Map();   // id → 記録
let checkSel = null;          // 選択中（削除ボタンを出している）記録
const checkUrls = [];

function checkItemHTML(it) {
  const sel = checkSel === it.id;
  return `
  <div class="ritem${sel ? ' sel' : ''}" data-id="${esc(it.id)}">
    <div class="rimg" data-act="select"><img alt="" data-img="${esc(it.imageId)}"></div>
    <div class="rdata" data-act="select">
      <div class="rname" data-act="name">${it.name ? esc(it.name) : '<span class="hint">商品名？</span>'}</div>
      <div class="rprice" data-act="price">${it.price === null || it.price === undefined ? '<span class="hint">価格？</span>' : esc(yen(it.price))}</div>
      <div class="rmeta">
        <span class="tag ${it.sold ? 'sold' : 'unsold'}" data-act="sold">${it.sold ? 'SOLD' : '販売中'}</span>
        ${changeLabel(it)}
      </div>
      <button class="btn danger rdel" data-act="delete">削除</button>
    </div>
  </div>`;
}

async function loadImages(root) {
  for (const img of root.querySelectorAll('img[data-img]:not([src])')) {
    const blob = await store.imageBlob(img.dataset.img);
    if (blob) { const u = URL.createObjectURL(blob); checkUrls.push(u); img.src = u; }
  }
}

async function renderCheck() {
  while (checkUrls.length) URL.revokeObjectURL(checkUrls.pop());
  checkSel = null;
  const [items, caps] = await Promise.all([db.getAll('items'), store.captures()]);
  checkItems = new Map(items.map(i => [i.id, i]));
  const byCap = new Map();
  for (const it of items) {
    const k = it.captureId || '';
    if (!byCap.has(k)) byCap.set(k, []);
    byCap.get(k).push(it);
  }
  const groups = caps.filter(c => byCap.has(c.id)).map(c => ({ cap: c, items: byCap.get(c.id) }));
  // 取り込みの記録が無い物（読み込んだデータ等）は最後にまとめる
  const known = new Set(caps.map(c => c.id));
  const rest = items.filter(i => !known.has(i.captureId || ''));
  if (rest.length) groups.push({ cap: null, items: rest });
  $('checkList').innerHTML = groups.length ? groups.map((g, gi) => {
    const c = g.cap;
    const head = c
      ? `<b>${esc(fmtDate(c.capturedAt))}</b> ${pfTag(c)}${c.label ? '「' + esc(c.label) + '」' : ''} <span class="hint">${g.items.length}件</span>`
      : `<b>その他の記録</b> <span class="hint">${g.items.length}件</span>`;
    return `<details class="group cgroup" data-gi="${gi}"${gi === 0 ? ' open' : ''}><summary>${head}</summary><div class="clist"></div></details>`;
  }).join('') : '<div class="card hint">記録はありません。</div>';
  const fill = async d => {
    if (d.dataset.loaded) return;
    d.dataset.loaded = '1';
    const g = groups[+d.dataset.gi];
    g.items.sort((a, b) => (a.price ?? 0) - (b.price ?? 0) || String(a.name).localeCompare(String(b.name), 'ja'));
    const box = d.querySelector('.clist');
    box.innerHTML = g.items.map(checkItemHTML).join('');
    await loadImages(box);
  };
  $('checkList').querySelectorAll('details.cgroup').forEach(d => {
    d.addEventListener('toggle', () => { if (d.open) fill(d); });
    if (d.open) fill(d);
  });
}

async function rerenderCheckItem(id) {
  const el = $('checkList').querySelector(`.ritem[data-id="${CSS.escape(id)}"]`);
  const it = checkItems.get(id);
  if (!el || !it) return;
  const src = el.querySelector('img') && el.querySelector('img').getAttribute('src');
  el.outerHTML = checkItemHTML(it);
  const nel = $('checkList').querySelector(`.ritem[data-id="${CSS.escape(id)}"]`);
  if (nel && src) nel.querySelector('img').src = src;
}

async function saveCheckItem(it, patch) {
  Object.assign(it, patch);
  await store.updateItem(it.id, patch);
  const fresh = await db.get('items', it.id);
  if (fresh) checkItems.set(it.id, fresh);
  await rerenderCheckItem(it.id);
}

$('checkList').addEventListener('click', async ev => {
  if (ev.target.closest('input')) return;
  const card = ev.target.closest('.ritem');
  if (!card) return;
  const id = card.dataset.id;
  const it = checkItems.get(id);
  if (!it) return;
  const act = ev.target.closest('[data-act]')?.dataset.act;
  if (act === 'delete') {
    // 2段目：削除の確定
    await store.deleteItem(id);
    checkItems.delete(id);
    checkSel = null;
    card.remove();
    toast('削除しました');
    return;
  }
  if (act === 'sold') { await saveCheckItem(it, { sold: !it.sold }); return; }
  if (act === 'price' || act === 'name') {
    const target = card.querySelector(act === 'price' ? '.rprice' : '.rname');
    const input = document.createElement('input');
    input.className = 'edit';
    input.type = 'text';
    if (act === 'price') { input.inputMode = 'numeric'; input.pattern = '[0-9]*'; input.value = it.price ?? ''; }
    else input.value = it.name || '';
    target.replaceWith(input);
    input.focus();
    let done = false;
    const commit = async () => {
      if (done) return; done = true;
      if (act === 'price') {
        const digits = input.value.normalize('NFKC').replace(/[^\d]/g, '');
        await saveCheckItem(it, { price: digits ? parseInt(digits, 10) : null });
      } else await saveCheckItem(it, { name: input.value.trim() });
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    return;
  }
  // 1段目：選択（もう一度タップで解除）
  const prev = checkSel;
  checkSel = checkSel === id ? null : id;
  if (prev && prev !== id) await rerenderCheckItem(prev);
  await rerenderCheckItem(id);
});

// ---------- 設定タブ（データの出し入れと「その他」ボタン） ----------

$('exportBtn').onclick = async () => {
  try {
    // 元画像は照合に要るので、常に含める
    const blob = await store.exportJSON({ withImages: true, device: deviceName() });
    const d = new Date();
    const dn = deviceName().replace(/[^\w぀-ヿ一-鿿-]/g, '');
    const name = `mercolle-${dn}-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}.json`;
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) { showError(e, '書き出し中のエラー'); }
};

$('importBtn').onclick = () => $('importInput').click();
$('importInput').onchange = async () => {
  const f = $('importInput').files[0];
  $('importInput').value = '';
  if (!f) return;
  try {
    const r = await store.importJSON(await f.text());
    toast(`読み込みました：${r.items}件`, 4000);
  } catch (e) { showError(e, '読み込み中のエラー'); }
};

function renderOther() {
  const o = PF.getOther();
  $('otherName').value = o.name || '';
  $('otherUrl').value = o.sample || '';
  $('otherState').textContent = o.url ? `登録済み` : '';
}
$('otherSave').onclick = () => {
  const name = $('otherName').value.trim();
  const pasted = $('otherUrl').value.trim();
  try {
    if (!pasted) { PF.setOther({ name, url: '', sample: '' }); renderPlatforms(); renderOther(); toast('登録を消しました'); return; }
    const t = PF.templateFromURL(pasted, $('keyword').value.trim());
    PF.setOther({ name, url: t.url, sample: pasted });
    renderPlatforms();
    renderOther();
    toast(`登録しました（検索ワード「${t.word}」の所を入れ替えます）`, 4000);
  } catch (e) { showError(e, '「その他」の登録'); }
};
renderPlatforms();

// ---------- 起動 ----------

(async () => {
  try {
    await db.openDB();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await loadDraft();
    await renderCaptures();
    // v1.6.0 で撮る物リストは廃止（リストだけ消す。保存した記録と画像はそのまま）
    db.del('meta', 'shotlists').catch(() => {});
  } catch (e) {
    showError(e, '起動時のエラー');
  }
})();

// テスト用（自動テストから取り込みを呼ぶため）
window.__mercolle = { runImport, store, db, get draft() { return draft; } };
