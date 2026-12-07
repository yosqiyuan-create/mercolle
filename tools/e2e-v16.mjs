// v1.6.0 の確認：前の版（v1.5.0）で保存した記録が残る事、照合タブ・設定・「その他」登録・書き出し→別端末で合体
// 使い方: node tools/e2e-v16.mjs <v1.5.0 を展開したフォルダ> <写真のフォルダ> <画面写真の保存先>
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path';
const [oldRoot, photoDir, shots] = process.argv.slice(2);
const newRoot = path.resolve('.');
let root = oldRoot;
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.md':'text/markdown' };
const srv = http.createServer((q, s) => { let p = decodeURIComponent(new URL(q.url,'http://x').pathname); if (p.endsWith('/')) p+='index.html'; const f = path.join(root, p); if (!fs.existsSync(f)) { s.writeHead(404); s.end(); return; } s.writeHead(200, {'content-type': types[path.extname(f)]||'application/octet-stream', 'cache-control': 'no-store'}); fs.createReadStream(f).pipe(s); }).listen(0);
const url = `http://localhost:${srv.address().port}/`;
const photos = fs.readdirSync(photoDir).filter(f => /\.png$/i.test(f)).sort().map(f => path.join(photoDir, f));
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', acceptDownloads: true });
const p = await ctx.newPage();
const errors = []; p.on('pageerror', e => errors.push(String(e)));
const waitReview = () => p.waitForSelector('#review:not([hidden]), #errorModal:not([hidden])', { timeout: 600000 });

// 1) v1.5.0 で取り込んで保存
await p.goto(url);
console.log('前の版:', await p.textContent('#ver'));
await p.fill('#keyword', 'ポケモンカード');
await p.setInputFiles('#photoInput', photos);
await waitReview();
await p.click('#reviewSave');
await p.waitForSelector('#review[hidden]', { state: 'attached' });
const before = await p.evaluate(async () => (await window.__mercolle.db.getAll('items')).length);
console.log('v1.5.0 で保存した件数:', before);

// 2) v1.6.0 に差し替えて開き直す
root = newRoot;
await p.reload();
console.log('新しい版:', await p.textContent('#ver'));
console.log('タブ:', (await p.$$eval('.tabs button', bs => bs.map(x => x.textContent))).join(' / '));
const after = await p.evaluate(async () => ({ items: (await window.__mercolle.db.getAll('items')).length, images: (await window.__mercolle.db.getAll('images')).length, shotlists: !!(await window.__mercolle.db.get('meta', 'shotlists')) }));
console.log('開き直した後: 記録', after.items, '件・画像', after.images, '枚・撮る物リスト残り', after.shotlists);
console.log('取り込み画面のボタン:', (await p.$$eval('#tab-import button:not([hidden]), #tab-import a', bs => bs.map(x => x.textContent.trim()))).join(' / '));

// 3) 照合タブ
await p.click('.tabs button[data-tab="check"]');
await p.waitForSelector('.cgroup .ritem img[src]');
const first = await p.$eval('.cgroup .ritem', e => ({ id: e.dataset.id, price: e.querySelector('.rprice').textContent }));
console.log('照合: まとまり', await p.locator('.cgroup').count(), '個・', await p.locator('.cgroup[open] .ritem').count(), '件・1件目', first.price);
await p.screenshot({ path: path.join(shots, 'check.png'), fullPage: false });
await p.click(`.ritem[data-id="${first.id}"] .rprice`);
await p.fill(`.ritem[data-id="${first.id}"] input.edit`, '4321');
await p.keyboard.press('Enter');
await p.waitForTimeout(400);
const second = await p.$eval('.cgroup .ritem:nth-child(2)', e => e.dataset.id);
await p.click(`.ritem[data-id="${second}"] .rimg`);
console.log('選択しただけ:', await p.locator(`.ritem[data-id="${second}"]`).count() === 1 ? '残っている' : '消えた！');
await p.click(`.ritem[data-id="${second}"] .rdel`);
await p.waitForTimeout(300);
await p.click(`.ritem[data-id="${first.id}"] .tag[data-act="sold"]`);
await p.waitForTimeout(300);
await p.reload();
const chk = await p.evaluate(async ([a, c]) => { const db = window.__mercolle.db; const x = await db.get('items', a); return { price: x.price, sold: x.sold, deleted: !(await db.get('items', c)), n: (await db.getAll('items')).length }; }, [first.id, second]);
console.log('再読み込み後: 価格', chk.price, '・SOLD', chk.sold, '・削除した記録', chk.deleted ? '消えている' : '残っている', '・記録', chk.n, '件');

// 4) 設定
await p.click('.tabs button[data-tab="settings"]');
console.log('設定のボタン:', (await p.$$eval('#tab-settings button', bs => bs.map(x => x.textContent.trim()))).join(' / '));
console.log('設定の入力欄:', (await p.$$eval('#tab-settings input:not([type=file])', is => is.map(x => x.closest('label').textContent.trim().split('\n')[0]))).join(' / '));
await p.fill('#otherName', 'テストサイト');
await p.fill('#otherUrl', 'https://example.com/search?cat=1&query=%E3%83%9D%E3%82%B1%E3%83%A2%E3%83%B3%E3%82%AB%E3%83%BC%E3%83%89');
await p.click('#otherSave');
await p.waitForSelector('#toast:not([hidden])');
console.log('その他の登録:', await p.textContent('#toast'));
await p.click('.tabs button[data-tab="import"]');
await p.fill('#keyword', 'セイコー 腕時計');
await p.dispatchEvent('#keyword', 'input');
console.log('その他ボタン:', await p.$eval('#pfButtons a[data-pf="other"]', a => a.textContent + ' → ' + a.getAttribute('href')));

// 5) v1.6.0 でヤフオクとして取り込み
await p.fill('#keyword', 'ポケモンカード');
await p.click('#pfChips .chip[data-pf="yauction"]');
await p.setInputFiles('#photoInput', photos);
await waitReview();
console.log('v1.6.0 の取り込み:', (await p.textContent('#reviewStats')).replace(/\s+/g, ' '));
await p.click('#reviewSave');
await p.waitForSelector('#review[hidden]', { state: 'attached' });
// 同じ物をメルカリで撮り直し（突き合わせが動く事）
await p.click('#pfChips .chip[data-pf="mercari"]');
await p.setInputFiles('#photoInput', photos);
await waitReview();
await p.click('#reviewSave');
await p.waitForSelector('#review[hidden]', { state: 'attached' });
const match = await p.evaluate(async () => { const it = await window.__mercolle.db.getAll('items'); const last = it.filter(i => i.platform === 'mercari').sort((a, b) => a.capturedAt < b.capturedAt ? 1 : -1); const caps = await window.__mercolle.db.getAll('captures'); return { still: last.filter(i => i.change === 'still').length, prevLinked: last.filter(i => i.prevId).length, caps: caps.length }; });
console.log('撮り直しの突き合わせ: 前回と結び付いた', match.prevLinked, '件（販売中のまま', match.still, '件）・取り込み', match.caps, '回');
await p.click('.tabs button[data-tab="check"]');
await p.waitForTimeout(500);
console.log('照合のまとまり:', (await p.$$eval('.cgroup > summary', ss => ss.map(x => x.textContent.replace(/\s+/g, ' ').trim()))).join(' | '));

// 6) 書き出し → 別の端末で読み込んで合体
await p.click('.tabs button[data-tab="settings"]');
const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#exportBtn')]);
const jsonPath = path.join(shots, 'export16.json'); await dl.saveAs(jsonPath);
const ex = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
console.log('書き出し: 記録', ex.items.length, '件・画像', (ex.images || []).length, '枚・端末', ex.exportedFrom, '・撮る物リスト', ex.shotlists ? 'あり' : 'なし');
const ctx2 = await b.newContext({ viewport: { width: 800, height: 1280 }, serviceWorkers: 'block' });
const p2 = await ctx2.newPage(); await p2.goto(url);
await p2.fill('#keyword', 'ポケモンカード');
await p2.setInputFiles('#photoInput', photos);
await p2.waitForSelector('#review:not([hidden])', { timeout: 600000 });
await p2.click('#reviewSave');
await p2.waitForSelector('#review[hidden]', { state: 'attached' });
const own = await p2.evaluate(async () => (await window.__mercolle.db.getAll('items')).length);
await p2.click('.tabs button[data-tab="settings"]');
await p2.setInputFiles('#importInput', jsonPath);
await p2.waitForSelector('#toast:not([hidden])');
const merged = await p2.evaluate(async () => ({ items: (await window.__mercolle.db.getAll('items')).length, images: (await window.__mercolle.db.getAll('images')).length }));
console.log('別端末: 自分の記録', own, '件 + 読み込み', ex.items.length, '件 → 合体後', merged.items, '件・画像', merged.images, '枚');
await p2.click('.tabs button[data-tab="check"]'); await p2.waitForTimeout(800);
await p2.screenshot({ path: path.join(shots, 'check-tablet.png') });
console.log('JSエラー:', errors.length ? errors : 'なし');
await b.close(); srv.close();
