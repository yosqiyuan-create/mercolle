// 疑似録画で 取り込み→確認画面→保存→再読み込み後もデータが残る までを自動確認する
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path';
const root = path.resolve('.');
const video = process.argv[2];
const shots = process.argv[3] || '.';
// 4番目の引数でアプリ側の画面サイズ（例 1280x800 でタブレット横）
const [vw, vh] = (process.argv[4] || '390x844').split('x').map(Number);
// video が写真のフォルダの時は「写真を選ぶ」で取り込む
const isPhotos = fs.statSync(video).isDirectory();
const input = isPhotos ? fs.readdirSync(video).filter(f => /\.png$/i.test(f)).sort().map(f => path.join(video, f)) : video;
const inputSel = isPhotos ? '#photoInput' : '#videoInput';
const expected = JSON.parse(fs.readFileSync(path.join(isPhotos ? video + '/..' : path.dirname(video), 'expected.json'), 'utf8'));
const types = { '.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.gz':'application/gzip','.wasm':'application/wasm' };
const srv = http.createServer((q, s) => {
  let p = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f)) { s.writeHead(404); s.end(); return; }
  s.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(s);
}).listen(0);
const url = `http://localhost:${srv.address().port}/`;
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', e => errors.push(String(e)));
p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
await p.goto(url);
// 撮る物リスト：同梱の第1回が入っている事、貼り付けで追加できる事
await p.click('.tabs button[data-tab="shots"]');
await p.waitForSelector('.shotitem');
console.log('撮る物リスト:', await p.textContent('#shotTitle'), '/', await p.locator('.shotitem').count(), '件 /', (await p.textContent('#shotProgress')).split('　')[0]);
await p.screenshot({ path: path.join(shots, 'shots.png'), fullPage: true });
await p.click('text=新しいリストを貼り付け');
await p.fill('#shotPaste', '# 撮る物リスト テスト\n## 優先A\n1. ポケモンカード — テスト用\n2. 腕時計 — 未撮影のまま\n## 撮る時の決まり\n- ゆっくりスクロール');
await p.click('#shotAdd');
await p.waitForFunction(() => document.getElementById('shotTitle').textContent === '撮る物リスト テスト');
console.log('貼り付け後のリスト数:', await p.locator('#shotSelect option').count());
await p.click('.tabs button[data-tab="import"]');
await p.fill('#keyword', 'ポケモンカード');
const t0 = Date.now();
await p.setInputFiles(inputSel, input);
const phaseLog = setInterval(async () => { try { console.log('  …', await p.textContent('#busyPhase')); } catch (_) {} }, 15000);
await p.waitForSelector('#review:not([hidden]), #errorModal:not([hidden])', { timeout: 600000 });
clearInterval(phaseLog);
if (await p.isVisible('#errorModal') && !(await p.isVisible('#review'))) { console.log('ERROR:', await p.inputValue('#errorText')); console.log(errors); process.exit(1); }
console.log('処理時間', ((Date.now() - t0) / 1000).toFixed(1), '秒');
if (await p.isVisible('#errorModal')) console.log('ERROR MODAL:', await p.inputValue('#errorText'));
const items = await p.evaluate(() => window.__mercolle.draft.items.map(i => ({ name: i.name, price: i.price, sold: i.sold, conf: Math.round(i.priceConf) })));
const stats = await p.evaluate(() => ({ dupes: window.__mercolle.draft.dupes.length, layout: window.__mercolle.draft.stats.layout }));
console.log('layout', JSON.stringify(stats.layout), 'dupes', stats.dupes);
const norm = s => (s || '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
let okPrice = 0, okSold = 0, okName = 0;
for (const e of expected) {
  const hit = items.find(i => i.price === e.price) || items.find(i => norm(i.name) === norm(e.name));
  const r = hit ? `${hit.name} / ${hit.price} / ${hit.sold ? 'SOLD' : '-'}` : '（未検出）';
  if (hit && hit.price === e.price) okPrice++;
  if (hit && hit.sold === e.sold) okSold++;
  if (hit && norm(hit.name) === norm(e.name)) okName++;
  console.log(`${hit && hit.price === e.price && hit.sold === e.sold ? 'OK ' : 'NG '} 期待: ${e.name} / ${e.price} / ${e.sold ? 'SOLD' : '-'}  →  ${r}`);
}
console.log(`検出 ${items.length}/${expected.length}件・価格一致 ${okPrice}・SOLD一致 ${okSold}・商品名完全一致 ${okName}`);
await p.screenshot({ path: path.join(shots, 'review.png') });
// 確認画面の操作：1件目の価格を打ち直す、2件目を2段階で削除
await p.click('.ritem:nth-child(1) .rprice');
await p.fill('.ritem:nth-child(1) input.edit', '12345');
await p.keyboard.press('Enter');
await p.click('.ritem:nth-child(2) .rimg');
await p.click('.ritem.sel .rdel');
const after = await p.evaluate(() => ({ n: window.__mercolle.draft.items.length, p0: window.__mercolle.draft.items[0].price }));
console.log('編集後', JSON.stringify(after));
await p.click('#reviewSave');
await p.waitForSelector('#review[hidden]', { state: 'attached' });
// 再読み込み（再起動相当）
await p.reload();
await p.click('.tabs button[data-tab="data"]');
await p.waitForTimeout(800);
const totals = await p.textContent('#totals');
console.log('再読み込み後:', totals);
await p.screenshot({ path: path.join(shots, 'data.png') });
await p.click('.tabs button[data-tab="shots"]');
await p.waitForTimeout(500);
console.log('取り込み後の撮る物:', (await p.textContent('#shotProgress')).split('　')[0], '/', await p.locator('.shotitem .shotstat:not(.none)').first().textContent());
// 手動チェックの切り替え
await p.click('.shotitem:nth-of-type(2) .chk');
await p.waitForTimeout(300);
console.log('手動チェック後:', (await p.textContent('#shotProgress')).split('　')[0]);
// ２回目の取り込み（同じ動画）で「同じ品の可能性」が出るか
await p.click('.tabs button[data-tab="import"]');
await p.click('#pfChips .chip[data-pf="yauction"]'); // 2回目はプラットフォームをヤフオクにして取り込む
await p.setInputFiles(inputSel, input);
await p.waitForSelector('#review:not([hidden])', { timeout: 600000 });
console.log('2回目:', await p.textContent('#reviewStats'));
console.log('同じ品の表示数:', await p.locator('.tag.same').count());
console.log('プラットフォーム別の検索リンク:', JSON.stringify(await p.$$eval('#pfButtons a', as => as.map(a => a.textContent + '=' + a.getAttribute('href')))));
await p.screenshot({ path: path.join(shots, 'review2.png') });
await p.click('#reviewSave');
await p.waitForSelector('#review[hidden]', { state: 'attached' });
await p.reload();
console.log('履歴(再読み込み後):', (await p.$$eval('#captureList .cap', cs => cs.map(c => c.textContent.replace(/\s+/g, ' ').trim()))).join(' | '));
await p.screenshot({ path: path.join(shots, 'import.png'), fullPage: true });
// JSON 書き出し → 新しい端末（別の保存領域）で読み込んで合体
const [dl] = await Promise.all([p.waitForEvent('download'), (async () => { await p.click('.tabs button[data-tab="settings"]'); await p.click('#exportBtn'); })()]);
const jsonPath = path.join(shots, 'export.json'); await dl.saveAs(jsonPath);
const ex = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
console.log('書き出し:', ex.items.length, '件 / プラットフォーム', JSON.stringify([...new Set(ex.items.map(i => i.platform))]));
const ctx2 = await b.newContext({ viewport: { width: vw, height: vh } });
const p2 = await ctx2.newPage(); await p2.goto(url);
await p2.click('.tabs button[data-tab="settings"]');
await p2.setInputFiles('#importInput', jsonPath);
await p2.waitForSelector('#toast:not([hidden])');
await p2.click('.tabs button[data-tab="data"]'); await p2.waitForTimeout(600);
console.log('別端末で読み込み後:', await p2.textContent('#totals'));
await p2.selectOption('#pfFilter', 'yauction'); await p2.waitForTimeout(400);
console.log('ヤフオクだけ:', await p2.textContent('#totals'));
console.log('JSエラー:', errors.length ? errors : 'なし');
await b.close(); srv.close();
