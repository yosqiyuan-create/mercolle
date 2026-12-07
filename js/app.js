// メルコレ 画面の制御
import * as db from './db.js';
import { importVideo, importPhotos, restoreDupe } from './importer.js';
import * as PF from './platforms.js';
import { itemKey, yen } from './parse.js';
import * as store from './store.js';
import * as shots from './shotlist.js';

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

// ---------- 端末名（iPhone とタブレットのデータを JSON でやり取りする時の目印） ----------

function autoDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android' : 'Androidタブレット';
  return 'PC';
}
function deviceName() { return (LS.get('deviceName', '') || '').trim() || autoDeviceName(); }

// ---------- Android 等で「ホーム画面に追加」ボタンを出す ----------

let installEvt = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installEvt = e;
  $('installBtn').hidden = false;
});
window.addEventListener('appinstalled', () => { $('installBtn').hidden = true; installEvt = null; toast('ホーム画面に追加しました'); });

// ---------- タブ ----------

document.querySelectorAll('.tabs button').forEach(b => {
  b.onclick = () => switchTab(b.dataset.tab);
});
function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(s => { s.hidden = s.id !== 'tab-' + name; });
  if (name === 'data') renderData();
  if (name === 'settings') renderStorage();
  if (name === 'import') renderCaptures();
  if (name === 'shots') renderShots();
}

// ---------- 取り込みタブ ----------

$('keyword').value = LS.get('keyword', '');
$('interval').value = LS.get('interval', '0.4');
$('keyword').addEventListener('input', () => LS.set('keyword', $('keyword').value));
$('interval').addEventListener('change', () => LS.set('interval', $('interval').value));

// ---------- プラットフォーム ----------
// ボタンは各サービスの検索画面を開くだけ（本人が見る）。アプリから取りに行く事はしない

let currentPf = LS.get('platform', 'mercari');
if (!PF.allPlatforms().some(p => p.id === currentPf)) currentPf = 'mercari';

function renderPlatforms() {
  const all = PF.allPlatforms();
  $('pfButtons').innerHTML = all.map(p => `<a class="btn" data-pf="${p.id}" href="#" target="_blank" rel="noopener">${esc(p.short)}</a>`).join('');
  $('pfChips').innerHTML = all.map(p => `<button class="chip${p.id === currentPf ? ' on' : ''}" role="radio" aria-checked="${p.id === currentPf}" data-pf="${p.id}">${esc(p.short)}</button>`).join('');
  updatePfLinks();
}
function updatePfLinks() {
  const kw = $('keyword').value.trim();
  $('pfButtons').querySelectorAll('a[data-pf]').forEach(a => {
    const p = PF.platformById(a.dataset.pf);
    const url = PF.searchURL(p, kw);
    a.href = url || '#';
    a.toggleAttribute('target', !!url);
  });
}
function selectPf(id) {
  currentPf = id;
  LS.set('platform', id);
  $('pfChips').querySelectorAll('.chip').forEach(c => { const on = c.dataset.pf === id; c.classList.toggle('on', on); c.setAttribute('aria-checked', on); });
}
$('keyword').addEventListener('input', updatePfLinks);
$('pfButtons').addEventListener('click', ev => {
  const a = ev.target.closest('a[data-pf]');
  if (!a) return;
  const p = PF.platformById(a.dataset.pf);
  if (!p.url) { ev.preventDefault(); switchTab('settings'); $('otherName').focus(); toast('「その他」の名前と検索URLを登録してください'); return; }
  updatePfLinks();
  selectPf(p.id); // 開いたサービスを、そのまま取り込み先にする
});
$('pfChips').addEventListener('click', ev => { const c = ev.target.closest('.chip'); if (c) selectPf(c.dataset.pf); });

$('pickPhotos').onclick = () => $('photoInput').click();
$('photoInput').onchange = async () => {
  const fs = [...$('photoInput').files];
  $('photoInput').value = '';
  if (fs.length) await runImport({ kind: 'photo', files: fs });
};
$('pickVideo').onclick = () => $('videoInput').click();
$('videoInput').onchange = async () => {
  const f = $('videoInput').files[0];
  $('videoInput').value = '';
  if (f) await runImport({ kind: 'video', files: [f] });
};

let cancelled = false;
$('cancelBtn').onclick = () => { cancelled = true; $('busyPhase').textContent = 'キャンセル中…'; };

async function runImport(input) {
  const pf = PF.platformById(currentPf);
  cancelled = false;
  $('busy').hidden = false;
  $('busyBar').style.width = '0%';
  let wake = null;
  try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (_) {}
  try {
    const interval = Math.min(2, Math.max(0.15, parseFloat($('interval').value) || 0.4));
    const common = {
      interval,
      rules: pf.rules,
      isCancelled: () => cancelled,
      onProgress: p => {
        $('busyPhase').textContent = p.phase;
        if (typeof p.ratio === 'number') $('busyBar').style.width = Math.round(p.ratio * 100) + '%';
      },
    };
    const res = input.kind === 'photo' ? await importPhotos(input.files, common) : await importVideo(input.files[0], common);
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
    };
    await saveDraft();
    $('busy').hidden = true;
    if (!res.items.length) {
      showError(new Error(`商品を1件も検出できませんでした（${pf.short}）。\n\n推定したレイアウト: ` + JSON.stringify(res.stats.layout)), '取り込み結果');
    }
    openReview();
  } catch (e) {
    $('busy').hidden = true;
    if (cancelled) toast('取り込みをキャンセルしました');
    else showError(e, '取り込み中のエラー');
  } finally {
    try { wake && wake.release(); } catch (_) {}
  }
}

async function renderCaptures() {
  const caps = await store.captures();
  // まだ取り込みが無い間は「作業の順番」を開いておく
  const el = $('captureList');
  if (!caps.length) { el.innerHTML = '<p class="hint">まだ取り込みはありません。</p>'; return; }
  el.innerHTML = caps.slice(0, 30).map(c => `
    <div class="cap">
      <b>${esc(fmtDate(c.capturedAt))}</b> ${pfTag(c)}${c.source === 'photo' ? '<span class="tag">写真</span> ' : ''}${c.device ? '<span class="tag">' + esc(c.device) + '</span> ' : ''}${c.label ? '「' + esc(c.label) + '」' : ''}<br>
      保存 ${c.count}件・重複 ${c.dupCount}件${c.soldNow ? `・<b>前回から売れた ${c.soldNow}件</b>` : ''}${c.disappeared && c.disappeared.length ? `・消えた ${c.disappeared.length}件（取り下げ等の可能性）` : ''}
      ${c.disappeared && c.disappeared.length ? `<details><summary class="hint">消えた商品（目安）</summary>${c.disappeared.map(d => `<div class="hint">・${esc(d.name)} ${yen(d.price)}（前回 ${esc(fmtDay(d.lastSeen))}）</div>`).join('')}</details>` : ''}
    </div>`).join('');
}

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

function renderStats() {
  const s = draft.stats || {};
  const n = draft.items.length;
  const dupN = draft.dupes.length;
  const same = draft.items.filter(i => sameMap.has(itemKey(i.name, i.price))).length;
  $('reviewStats').innerHTML = `新規 <b>${n}</b>件・重複 <b>${dupN}</b>件${same ? `（うち保存済みと同じ品の可能性 ${same}件）` : ''}<br>${esc(PF.platformLabel(draft.platform))}${draft.label ? '・「' + esc(draft.label) + '」' : ''}・${s.frames || 0}${s.unit || 'フレーム'}`;
  $('dupeSummary').textContent = `重複として除いた分（${dupN}件）`;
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
    const { capture, saved } = await store.saveCapture({
      items: draft.items,
      label: draft.label,
      videoName: draft.videoName,
      platform: draft.platform || 'mercari',
      source: draft.source || 'video',
      device: deviceName(),
      dupCount: draft.dupes.length,
    });
    await db.del('meta', 'draft');
    closeReview();
    let msg = `${capture.count}件を保存しました`;
    if (capture.soldNow) msg += `・前回から売れた ${capture.soldNow}件`;
    if (capture.disappeared.length) msg += `・消えた ${capture.disappeared.length}件`;
    try {
      const done = await shots.autoCheck(capture, saved);
      if (done.length) msg += `・撮る物リスト「${done.join('」「')}」を撮影済みにしました`;
    } catch (e) { console.warn(e); }
    toast(msg, 5000);
  } catch (e) {
    showError(e, '保存中のエラー');
  } finally {
    b.disabled = false;
  }
};

// ---------- データタブ ----------

let qTimer = null;
$('q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(renderData, 250); });

const changeLabel = it => {
  if (it.change === 'sold' && it.soldWindow) return `<span class="tag sold">売れた確定 ${esc(fmtDay(it.soldWindow.from))}〜${esc(fmtDay(it.soldWindow.to))}</span>`;
  if (it.gone) return `<span class="tag warn">消えた（取り下げ等の可能性）${esc(fmtDay(it.gone.from))}〜${esc(fmtDay(it.gone.to))}</span>`;
  if (it.change === 'still') return `<span class="tag">前回から販売中</span>`;
  return '';
};

async function renderData() {
  const { groups, total } = await store.search($('q').value, $('pfFilter').value);
  $('totals').innerHTML = `該当 <b>${total.count}</b>件（売れた ${total.soldCount}件）・売れた価格 平均 <b>${yen(total.soldMean)}</b>／中央値 <b>${yen(total.soldMedian)}</b>`;
  $('groups').innerHTML = groups.length ? groups.slice(0, 200).map((g, gi) => `
    <details class="group" data-gi="${gi}">
      <summary>
        <div class="gname">${esc(g.name || '（商品名なし）')}</div>
        <div class="gstats">件数 <b>${g.count}</b>（売れた ${g.soldCount}）・売れた価格 平均 <b>${yen(g.soldMean)}</b>／中央値 <b>${yen(g.soldMedian)}</b></div>
      </summary>
      <div class="obslist"></div>
    </details>`).join('') : '<div class="card hint">データがありません。</div>';
  $('groups').querySelectorAll('details.group').forEach(d => {
    d.addEventListener('toggle', async () => {
      if (!d.open || d.dataset.loaded) return;
      d.dataset.loaded = '1';
      const g = groups[+d.dataset.gi];
      const box = d.querySelector('.obslist');
      box.innerHTML = g.items.map(it => `
        <div class="obs" data-id="${it.id}">
          <img alt="" data-img="${it.imageId}">
          <div>
            <div>${esc(fmtDate(it.capturedAt))} ${pfTag(it)}${it.device ? '<span class="tag">' + esc(it.device) + '</span> ' : ''}${it.label ? '「' + esc(it.label) + '」' : ''}</div>
            <div><b>${esc(yen(it.price))}</b> ${it.sold ? '<span class="tag sold">SOLD</span>' : '<span class="tag">販売中</span>'} ${changeLabel(it)}</div>
            <button class="btn danger small obsdel">この記録を削除</button>
          </div>
        </div>`).join('');
      for (const img of box.querySelectorAll('img[data-img]')) {
        const blob = await store.imageBlob(img.dataset.img);
        if (blob) img.src = URL.createObjectURL(blob);
      }
    });
  });
}

$('groups').addEventListener('click', async ev => {
  const obs = ev.target.closest('.obs');
  if (!obs) return;
  if (ev.target.closest('.obsdel')) {
    await store.deleteItem(obs.dataset.id);
    obs.remove();
    toast('削除しました');
    return;
  }
  const was = obs.classList.contains('sel');
  $('groups').querySelectorAll('.obs.sel').forEach(o => o.classList.remove('sel'));
  if (!was) obs.classList.add('sel');
});

// ---------- 設定タブ ----------

async function renderStorage() {
  const items = await db.getAll('items');
  const caps = await db.getAll('captures');
  const devs = [...new Set(items.map(i => i.device).filter(Boolean))];
  let s = `この端末：${esc(deviceName())}<br>保存件数 ${items.length}件・取り込み ${caps.length}回${devs.length ? '（' + devs.map(esc).join('・') + ' の分を含む）' : ''}`;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      s += `<br>使用量 約 ${(est.usage / 1048576).toFixed(1)}MB`;
    }
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      s += `<br>永続化：${p ? '有効' : '未許可'}`;
    }
  } catch (_) {}
  $('storageInfo').innerHTML = s;
}

$('exportBtn').onclick = async () => {
  try {
    const blob = await store.exportJSON({ withImages: $('withImages').checked, device: deviceName() });
    const d = new Date();
    const dn = deviceName().replace(/[^\w\u3040-\u30ff\u4e00-\u9fff-]/g, '');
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
    toast(`読み込みました：商品 ${r.items}件・取り込み ${r.captures}回・画像 ${r.images}枚`, 4000);
    renderStorage();
  } catch (e) { showError(e, '読み込み中のエラー'); }
};

$('wipeBtn').onclick = () => { $('wipeConfirm').hidden = !$('wipeConfirm').hidden; };
$('wipeYes').onclick = async () => {
  await db.clearAll();
  $('wipeConfirm').hidden = true;
  toast('全データを削除しました');
  renderStorage();
};

$('pfFilter').innerHTML = '<option value="">すべてのプラットフォーム</option>' + PF.allPlatforms().map(p => `<option value="${p.id}">${esc(p.short)}</option>`).join('');
$('pfFilter').onchange = renderData;
const oth = PF.getOther();
$('otherName').value = oth.name; $('otherUrl').value = oth.url;
const saveOther = () => { PF.setOther({ name: $('otherName').value, url: $('otherUrl').value }); renderPlatforms(); };
$('otherName').addEventListener('change', saveOther);
$('otherUrl').addEventListener('change', saveOther);
renderPlatforms();

$('deviceName').value = LS.get('deviceName', '');
$('deviceName').placeholder = autoDeviceName();
$('deviceName').addEventListener('change', () => { LS.set('deviceName', $('deviceName').value.trim()); renderStorage(); });

$('installBtn').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  try { await installEvt.userChoice; } catch (_) {}
  installEvt = null;
  $('installBtn').hidden = true;
};

// ---------- 撮る物リスト ----------

let shotState = { lists: [], currentId: null };

function mercariSearchURL(term) { return 'https://jp.mercari.com/search?keyword=' + encodeURIComponent(term); }

async function renderShots() {
  shotState = await shots.loadAll();
  const st = shotState;
  const sel = $('shotSelect');
  sel.innerHTML = st.lists.map(l => `<option value="${esc(l.id)}"${l.id === st.currentId ? ' selected' : ''}>${esc(l.title)}${l.id === st.currentId ? '（表示中）' : ''}</option>`).join('');
  sel.parentElement.hidden = st.lists.length < 2;
  const l = st.lists.find(x => x.id === st.currentId);
  $('shotDelete').parentElement.hidden = !l;
  if (!l) {
    $('shotTitle').textContent = '撮る物リスト';
    $('shotIntro').innerHTML = '';
    $('shotProgress').innerHTML = '';
    $('shotSections').innerHTML = '';
    return;
  }
  const checks = l.checks || {};
  const all = l.sections.flatMap(s => s.items);
  const doneN = all.filter(it => shots.isChecked(checks[shots.termKey(it.term)])).length;
  $('shotTitle').textContent = l.title;
  $('shotIntro').innerHTML = (l.intro || []).map(t => `<p>${esc(t)}</p>`).join('');
  $('shotProgress').innerHTML = `撮影済み <b>${doneN}</b> / ${all.length}件`;
  // 「撮る時の決まり」は撮る前に目に入るよう、撮る物より先に表示する
  const isRuleSec = s => !s.items.length && /決まり|ルール|撮り方/.test(s.heading);
  const ordered = [...l.sections.filter(isRuleSec), ...l.sections.filter(s => !isRuleSec(s))];
  $('shotSections').innerHTML = ordered.map(s => {
    if (!s.items.length) {
      const isRule = /決まり|ルール|撮り方/.test(s.heading);
      return `<div class="card shotsec${isRule ? ' rulecard' : ''}"><h2>${esc(s.heading)}</h2><ul class="rules">${s.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul></div>`;
    }
    return `<div class="card shotsec"><h2>${esc(s.heading)}</h2>
      ${s.notes.length ? `<ul class="rules">${s.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      ${s.items.map(it => {
        const c = checks[shots.termKey(it.term)];
        const on = shots.isChecked(c);
        let stat = '<div class="shotstat none">まだ撮っていません</div>';
        if (on && c.auto) stat = `<div class="shotstat">✓ 取り込み済み ${esc(fmtDay(c.auto.at))}（${c.auto.captures}回・${c.auto.items}件・SOLD ${c.auto.sold}件）${c.manual ? '' : ''}</div>`;
        else if (on) stat = `<div class="shotstat">✓ 撮影済み（手動）${c.at ? esc(fmtDay(c.at)) : ''}</div>`;
        return `<div class="shotitem" data-term="${esc(it.term)}">
          <button class="chk${on ? ' on' : ''}" data-act="chk" aria-label="撮影済みの印">✓</button>
          <div>
            <a class="term" data-act="open" href="${esc(mercariSearchURL(it.term))}" target="_blank" rel="noopener">${it.no ? it.no + '. ' : ''}${esc(it.term)}</a>
            ${it.note ? `<div class="shotnote">${esc(it.note)}</div>` : ''}
            ${stat}
          </div>
        </div>`;
      }).join('')}
    </div>`;
  }).join('');
}

$('shotSections').addEventListener('click', async ev => {
  const row = ev.target.closest('.shotitem');
  if (!row) return;
  const act = ev.target.closest('[data-act]')?.dataset.act;
  const term = row.dataset.term;
  if (act === 'open') {
    // メルカリを開くだけ（本人が見る）。検索ワードを取り込みタブにも入れておき、取り込み時の突き合わせに使う
    $('keyword').value = term;
    LS.set('keyword', term);
    updatePfLinks();
    selectPf('mercari');
    return;
  }
  if (act === 'chk') {
    await shots.toggleManual(shotState.currentId, term);
    renderShots();
  }
});

$('shotSelect').onchange = async () => { await shots.setCurrent($('shotSelect').value); renderShots(); };

async function pasteList(mode) {
  const t = $('shotPaste').value.trim();
  if (!t) { toast('リストの文章を貼り付けてください'); return; }
  try {
    await shots.addList(t, mode);
    $('shotPaste').value = '';
    toast(mode === 'replace' ? 'リストを置き換えました' : '新しいリストを追加しました');
    renderShots();
    window.scrollTo(0, 0);
  } catch (e) { showError(e, 'リストの読み取りエラー'); }
}
$('shotAdd').onclick = () => pasteList('add');
$('shotReplace').onclick = () => pasteList('replace');
$('shotDelete').onclick = () => { $('shotDeleteConfirm').hidden = !$('shotDeleteConfirm').hidden; };
$('shotDeleteYes').onclick = async () => {
  await shots.deleteList(shotState.currentId);
  $('shotDeleteConfirm').hidden = true;
  toast('リストを削除しました');
  renderShots();
};

// ---------- 起動 ----------

(async () => {
  try {
    await db.openDB();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await loadDraft();
    await renderCaptures();
    await shots.ensureDefault();
  } catch (e) {
    showError(e, '起動時のエラー');
  }
})();

// テスト用（自動テストから取り込みを呼ぶため）
window.__mercolle = { runImport, store, db, shots, get draft() { return draft; } };
