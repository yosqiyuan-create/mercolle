// v1.7.0 の確認：フリマボタンが1列だけな事、押すと選ぶだけ（検索は開かない）で色が付き取り込み先になる事、「開く」で選んだフリマの検索が開く事、
// 前の版（v1.6.0）で保存した記録が残る事、メルコレドロイドの写真受け渡し（#photoInput に入れて change）が動く事
// 使い方: node tools/e2e-v17.mjs <v1.6.0 を展開したフォルダ> <写真のフォルダ> <画面写真の保存先>
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path';
const [oldRoot, photoDir, shots] = process.argv.slice(2);
const newRoot = path.resolve('.');
let root = oldRoot;
const photos = fs.readdirSync(photoDir).filter(f => /\.png$/i.test(f)).sort().map(f => path.join(photoDir, f));
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.md':'text/markdown' };
const srv = http.createServer((q, s) => {
  let p = decodeURIComponent(new URL(q.url, 'http://x').pathname);
  // メルコレドロイドがアプリ内で返す写真の代わり
  const m = p.match(/^\/__droid__\/shot\/(\d+)$/);
  if (m) { const f = photos[+m[1]]; if (!f) { s.writeHead(404); s.end('no shot'); return; } s.writeHead(200, { 'content-type': 'image/png' }); fs.createReadStream(f).pipe(s); return; }
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p);
  if (!fs.existsSync(f)) { s.writeHead(404); s.end(); return; }
  s.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(f).pipe(s);
}).listen(0);
const url = `http://localhost:${srv.address().port}/`;
const b = await chromium.launch();
const errors = [];
const waitReview = p => p.waitForSelector('#review:not([hidden]), #errorModal:not([hidden])', { timeout: 600000 });
const save = async p => { await p.click('#reviewSave'); await p.waitForSelector('#review[hidden]', { state: 'attached' }); };
const lastCapPf = p => p.evaluate(async () => { const c = await window.__mercolle.db.getAll('captures'); c.sort((a, b) => a.createdAt < b.createdAt ? 1 : -1); const it = await window.__mercolle.db.getAll('items'); const pfs = [...new Set(it.filter(i => i.captureId === c[0].id).map(i => i.platform))]; return pfs.join(','); });

// メルコレドロイドの取り込み JS（MainActivity.kt の importJs と同じ流れ）
const droidImport = (p, n) => p.evaluate(async ([n, B]) => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let inp = null;
  for (let t = 0; t < 200; t++) { inp = document.getElementById('photoInput'); if (inp && window.__mercolle) break; await wait(100); }
  if (!inp) throw new Error('photoInput が無い');
  const dt = new DataTransfer();
  for (let i = 0; i < n; i++) { const r = await fetch(B + i + '?t=' + Date.now(), { cache: 'no-store' }); dt.items.add(new File([await r.blob()], 'shot' + i + '.png', { type: 'image/png', lastModified: Date.now() - (n - i) * 1000 })); }
  const tab = document.querySelector('button[data-tab="import"]'); if (tab) tab.click();
  inp.files = dt.files; inp.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
}, [n, url + '__droid__/shot/']);

for (const [label, vp] of [['iPhone', { width: 390, height: 844 }], ['タブレット', { width: 800, height: 1280 }]]) {
  root = oldRoot;
  const ctx = await b.newContext({ viewport: vp, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(label + ': ' + e));
  // 1) v1.6.0 でヤフオクとして保存
  await p.goto(url);
  await p.fill('#keyword', 'ポケモンカード');
  await p.click('#pfChips .chip[data-pf="yauction"]');
  await p.setInputFiles('#photoInput', photos);
  await waitReview(p); await save(p);
  const before = await p.evaluate(async () => ({ items: (await window.__mercolle.db.getAll('items')).length, ls: Object.keys(localStorage).sort().join(',') }));
  // 2) v1.7.0 に差し替え
  root = newRoot;
  await p.reload();
  const after = await p.evaluate(async () => ({ items: (await window.__mercolle.db.getAll('items')).length, ls: Object.keys(localStorage).sort().join(',') }));
  console.log(`[${label}] 版`, (await p.textContent('.brand')).replace(/\s+/g, ' ').trim(), '／記録', before.items, '→', after.items, '件／localStorage', before.ls === after.ls ? 'そのまま' : `変化 ${before.ls} → ${after.ls}`);
  const rows = await p.$$eval('#pfButtons [data-pf]', as => [...new Set(as.map(a => Math.round(a.getBoundingClientRect().top)))].length);
  console.log(`[${label}] フリマボタン:`, await p.locator('#pfButtons [data-pf]').count(), '個・行数', rows, '・チップ', await p.locator('#pfChips, .chip').count(), '個・選択中', await p.$eval('#pfButtons .on', a => a.textContent));
  console.log(`[${label}] 取り込み画面:`, (await p.$$eval('#tab-import button:not([hidden]), #tab-import a, #tab-import input:not([type=file]), #tab-import h2, #tab-import p', bs => bs.map(x => x.textContent.trim() || x.placeholder))).join(' / '));
  await p.screenshot({ path: path.join(shots, `import-${vp.width}.png`) });
  // 3) ラクマを押す → 選ぶだけ（検索は開かない）、色が付く。「開く」でラクマの検索が開く
  let popped = false; const onPop = pp => { popped = true; pp.close().catch(() => {}); };
  p.on('popup', onPop);
  await p.click('#pfButtons [data-pf="rakuma"]'); await p.waitForTimeout(800);
  p.off('popup', onPop);
  console.log(`[${label}] ラクマを押した: 検索画面`, popped ? '開いた（NG）' : '開かない', '・選択中', await p.$eval('#pfButtons .on', a => a.textContent), '・保存', await p.evaluate(() => localStorage.getItem('platform')));
  await p.fill('#keyword', 'セイコー 腕時計');
  await ctx.route(/fril\.jp/, r => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }));
  const [pop] = await Promise.all([p.waitForEvent('popup'), p.click('#openSearch')]);
  console.log(`[${label}] 「開く」: 開いたURL`, decodeURIComponent(pop.url()));
  await pop.close();
  await p.fill('#keyword', 'ポケモンカード');
  // Enter でも開く
  const [pop2] = await Promise.all([p.waitForEvent('popup'), p.press('#keyword', 'Enter')]);
  console.log(`[${label}] Enter: 開いたURL`, decodeURIComponent(pop2.url()));
  await pop2.close();
  // 4) 写真を選んで取り込み → ラクマの記録
  await p.setInputFiles('#photoInput', photos);
  await waitReview(p); await save(p);
  console.log(`[${label}] 写真を選ぶで取り込んだ記録のフリマ:`, await lastCapPf(p));
  // 5) 再読み込みしても選択が残る → メルコレドロイドの受け渡しで取り込み
  await p.reload();
  console.log(`[${label}] 再読み込み後の選択:`, await p.$eval('#pfButtons .on', a => a.textContent));
  await droidImport(p, photos.length);
  await waitReview(p); await save(p);
  console.log(`[${label}] ドロイド受け渡しで取り込んだ記録のフリマ:`, await lastCapPf(p));
  // 6) その他（未登録）は設定へ
  await p.click('#pfButtons [data-pf="other"]');
  await p.click('#openSearch');
  console.log(`[${label}] 未登録のその他で開く:`, await p.$eval('.tabs button.on', b => b.textContent), '・選択中', await p.$eval('#pfButtons .on', a => a.textContent));
  await p.click('.tabs button[data-tab="import"]');
  const tot = await p.evaluate(async () => { const it = await window.__mercolle.db.getAll('items'); const c = {}; it.forEach(i => c[i.platform] = (c[i.platform] || 0) + 1); return c; });
  console.log(`[${label}] 最後の記録数（フリマ別）:`, JSON.stringify(tot));
  await ctx.close();
}
console.log('JSエラー:', errors.length ? errors : 'なし');
await b.close(); srv.close();
