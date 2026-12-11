// v1.8.0 の確認：取り込み履歴の各回の「破棄」で、その回の記録だけが消える事
//   ・確認を1回出す（「やめる」なら何も消えない）
//   ・他の回の記録・前の版（v1.7.0）で保存した記録は残る、localStorage はそのまま
//   ・照合・書き出しに出てこない、破棄前の書き出しを読み込み直しても戻ってこない
//   ・その回の保存で前の回に付いた「消えた」印は元に戻る
// 使い方: node tools/e2e-v18.mjs <v1.7.0 を展開したフォルダ> <写真のフォルダ> <画面写真の保存先>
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
const take = async (p, pf, files) => {
  await p.click(`#pfButtons [data-pf="${pf}"]`);
  await p.setInputFiles('#photoInput', files);
  await waitReview(p);
  await p.click('#reviewSave');
  await p.waitForSelector('#review[hidden]', { state: 'attached' });
  await p.waitForTimeout(300);
};
const state = p => p.evaluate(async () => {
  const m = window.__mercolle.db;
  const [it, im, ca] = await Promise.all([m.getAll('items'), m.getAll('images'), m.getAll('captures')]);
  const by = {}; it.forEach(i => { by[i.captureId] = (by[i.captureId] || 0) + 1; });
  return { items: it.length, images: im.length, caps: ca.sort((a, b) => a.capturedAt < b.capturedAt ? -1 : 1).map(c => ({ id: c.id, pf: c.platform, n: by[c.id] || 0 })), gone: it.filter(i => i.gone).length, ls: JSON.stringify(Object.keys(localStorage).sort().map(k => [k, localStorage.getItem(k)])) };
});
const capLine = s => s.caps.map(c => `${c.pf}:${c.n}`).join(' / ');

for (const [label, vp] of [['iPhone', { width: 390, height: 844 }], ['タブレット', { width: 800, height: 1280 }]]) {
  root = oldRoot;
  const ctx = await b.newContext({ viewport: vp, serviceWorkers: 'block', acceptDownloads: true });
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(label + ': ' + e));
  // 1) v1.7.0 で3回取り込む（メルカリ全部 → ヤフオク → メルカリ（最初の1枚だけ＝前回分に「消えた」印が付く））
  await p.goto(url);
  await p.fill('#keyword', 'ポケモンカード');
  await take(p, 'mercari', photos);
  await take(p, 'yauction', photos);
  await take(p, 'mercari', photos.slice(0, 1));
  // 2) v1.8.0 に差し替え
  root = newRoot;
  await p.reload();
  const s0 = await state(p);
  console.log(`[${label}]`, (await p.textContent('.brand')).replace(/\s+/g, ' ').trim(), '／取り込み', capLine(s0), '／記録', s0.items, '・画像', s0.images, '・消えた印', s0.gone);
  console.log(`[${label}] 破棄ボタン:`, await p.locator('#captureList [data-discard]').count(), '個（取り込み', s0.caps.length, '回）');
  await p.screenshot({ path: path.join(shots, `history-${vp.width}.png`) });
  // 破棄前に書き出しておく（後で読み込み直す）
  await p.click('.tabs button[data-tab="settings"]');
  const [dl0] = await Promise.all([p.waitForEvent('download'), p.click('#exportBtn')]);
  const before = path.join(shots, `before-${vp.width}.json`); await dl0.saveAs(before);
  await p.click('.tabs button[data-tab="import"]');
  // 3) 最新（メルカリ1枚の回）の「破棄」→「やめる」：何も消えない
  const last = s0.caps[s0.caps.length - 1];
  await p.click(`#captureList [data-discard="${last.id}"]`);
  await p.waitForSelector('#discardModal:not([hidden])');
  console.log(`[${label}] 確認:`, (await p.textContent('#discardModal h2')).trim(), '｜', (await p.textContent('#discardWhat')).trim());
  await p.screenshot({ path: path.join(shots, `confirm-${vp.width}.png`) });
  await p.click('#discardCancel');
  const s1 = await state(p);
  console.log(`[${label}] やめる → 記録`, s1.items, '件', s1.items === s0.items ? '（変わらず）' : '（NG）');
  // 4) 破棄する
  await p.click(`#captureList [data-discard="${last.id}"]`);
  await p.click('#discardOk');
  await p.waitForSelector('#toast:not([hidden])');
  console.log(`[${label}] 破棄:`, await p.textContent('#toast'));
  const s2 = await state(p);
  console.log(`[${label}] 破棄後: 取り込み`, capLine(s2), '／記録', s2.items, '・画像', s2.images, '・消えた印', s2.gone, '／localStorage', s2.ls === s0.ls ? 'そのまま' : 'NG 変化');
  console.log(`[${label}] 履歴の行:`, await p.locator('#captureList .cap').count());
  // 5) 照合に出てこない
  await p.click('.tabs button[data-tab="check"]'); await p.waitForTimeout(600);
  const shownIds = await p.$$eval('.ritem', es => es.map(e => e.dataset.id));
  const ex0 = JSON.parse(fs.readFileSync(before, 'utf8'));
  const discardedItemIds = new Set(ex0.items.filter(i => i.captureId === last.id).map(i => i.id));
  console.log(`[${label}] 照合: 表示`, shownIds.length, '件・うち破棄した回', shownIds.filter(id => discardedItemIds.has(id)).length, '件・まとまり', (await p.$$eval('.cgroup > summary', ss => ss.map(x => x.textContent.replace(/\s+/g, ' ').trim()))).join(' | '));
  // 6) 書き出しに出てこない
  await p.click('.tabs button[data-tab="settings"]');
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#exportBtn')]);
  const after = path.join(shots, `after-${vp.width}.json`); await dl.saveAs(after);
  const ex = JSON.parse(fs.readFileSync(after, 'utf8'));
  console.log(`[${label}] 書き出し: 記録`, ex.items.length, '件・取り込み', ex.captures.length, '回・破棄した回の記録', ex.items.filter(i => i.captureId === last.id).length, '件・破棄した回の履歴', ex.captures.filter(c => c.id === last.id).length);
  // 7) 破棄前の書き出しを読み込み直しても戻らない
  await p.setInputFiles('#importInput', before);
  await p.waitForSelector('#toast:not([hidden])');
  await p.waitForTimeout(500);
  const s3 = await state(p);
  console.log(`[${label}] 破棄前の書き出しを読み込み → 取り込み`, capLine(s3), '／記録', s3.items, '件');
  // 8) 再読み込み後も残っている他の回
  await p.reload();
  await p.click('.tabs button[data-tab="import"]');
  console.log(`[${label}] 再読み込み後: 履歴`, await p.locator('#captureList .cap').count(), '行・記録', (await state(p)).items, '件');
  await ctx.close();
}
console.log('JSエラー:', errors.length ? errors : 'なし');
await b.close(); srv.close();
