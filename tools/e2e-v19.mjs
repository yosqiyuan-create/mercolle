// v1.9.0 の確認：グリッド表示（タブレット3列・スマホ2列）とリスト表示の写真から商品を検出できる事、ログ窓、検出できない時のエラー
// 使い方: node tools/e2e-v19.mjs <画面写真の保存先> <set>...
//   set は「フォルダ:フリマ」（例 /tmp/g3-mercari:mercari）。フォルダの隣に <フォルダ名>.expected.json があれば正解と比べる
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path';
const [shots, ...sets] = process.argv.slice(2);
const root = path.resolve('.');
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.md':'text/markdown','.wasm':'application/wasm','.gz':'application/gzip' };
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
const ctx = await b.newContext({ viewport: { width: 800, height: 1280 }, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
const p = await ctx.newPage();
const errors = []; p.on('pageerror', e => errors.push(String(e)));
await p.goto(url);
console.log('版:', (await p.textContent('.brand')).replace(/\s+/g, ' ').trim());
await p.fill('#keyword', 'ポケモンカード');
let ok = true;
for (const set of sets) {
  const [dir, pf] = set.split(':');
  const files = fs.readdirSync(dir).filter(f => /\.png$/i.test(f)).sort().map(f => path.join(dir, f));
  const expPath = path.join(path.dirname(dir), path.basename(dir) + '.expected.json');
  const exp = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, 'utf8')) : null;
  await p.click(`#pfButtons [data-pf="${pf}"]`);
  // 取り込み中もログが見える事（取り込み中の窓の中にある）
  await p.setInputFiles('#photoInput', files);
  await p.waitForSelector('#busy:not([hidden])');
  await p.waitForFunction(() => document.querySelector('#logBusy #logBox') && document.querySelector('#logBox').children.length > 0);
  await p.waitForSelector('#review:not([hidden]), #errorModal:not([hidden])', { timeout: 600000 });
  const items = await p.evaluate(() => window.__mercolle.draft ? window.__mercolle.draft.items.map(i => ({ name: i.name, price: i.price, sold: i.sold })) : []);
  let line = `[${path.basename(dir)}] 検出 ${items.length}件`;
  if (exp) {
    const prices = new Set(exp.map(e => e.price));
    const priceHit = items.filter(i => prices.has(i.price)).length;
    const both = exp.filter(e => items.some(i => i.price === e.price && i.name && i.name.replace(/\s/g, '').includes(e.name.replace(/\s/g, '').slice(0, 4)))).length;
    const soldOk = exp.filter(e => { const it = items.find(i => i.price === e.price); return it && it.sold === e.sold; }).length;
    const uniqPrices = new Set(items.map(i => i.price)).size;
    line += ` / 正解 ${exp.length}件・価格が合う ${priceHit}件・商品名も合う ${both}件・SOLD が合う ${soldOk}件・重複なし ${uniqPrices === items.length ? 'OK' : 'NG'}`;
    if (priceHit < exp.length * 0.8) ok = false;
  }
  console.log(line);
  if (exp) { const miss = exp.filter(e => !items.some(i => i.price === e.price)); const sm = exp.filter(e => { const it = items.find(i => i.price === e.price); return it && it.sold !== e.sold; }); if (miss.length || sm.length) console.log('    取りこぼし:', miss.map(e => e.name + ' ' + e.price).join(', ') || 'なし', '／SOLD 違い:', sm.map(e => e.name).join(', ') || 'なし'); }
  console.log('   ', items.filter(i => !exp || !exp.some(e => e.price === i.price)).map(i => `${i.name || '（名前なし）'} ${i.price}${i.sold ? ' SOLD' : ''}`).join(' | '));
  if (!(await p.isHidden('#errorModal'))) { console.log('    エラー窓:', (await p.inputValue('#errorText')).split('\n').slice(0, 12).join(' / ')); await p.click('#errorClose'); }
  await p.screenshot({ path: path.join(shots, `review-${path.basename(dir)}.png`) });
  await p.click('#reviewDiscard');
  if (await p.isVisible('#reviewDiscard')) await p.click('#reviewDiscard').catch(() => {});
  await p.waitForSelector('#review[hidden]', { state: 'attached' }).catch(() => {});
}
// ログ窓：メイン画面に戻っている・一番下まで送られている・全コピー
const lg = await p.evaluate(() => { const b = document.getElementById('logBox'); return { home: !!document.querySelector('#logHome #logBox'), lines: b.children.length, bottom: Math.abs(b.scrollTop + b.clientHeight - b.scrollHeight) < 2, h: b.clientHeight, last: b.lastChild && b.lastChild.textContent }; });
console.log('ログ窓: メイン画面', lg.home ? 'に戻った' : 'NG', '・', lg.lines, '行・一番下', lg.bottom ? 'OK' : 'NG', '・高さ', lg.h, 'px・最後の行', lg.last);
await p.click('#logCopy');
const clip = await p.evaluate(() => navigator.clipboard.readText());
console.log('全コピー:', clip.split('\n').length, '行（先頭', clip.split('\n')[0], '）');
console.log('ログの例:\n' + clip.split('\n').slice(0, 14).map(x => '    ' + x).join('\n'));
await p.click('.tabs button[data-tab="import"]');
await p.screenshot({ path: path.join(shots, 'home-log.png') });
// 検出できない画像（真っ白）でエラーに枚数とサイズが出る事
const blank = path.join(shots, 'blank.png');
const bp = await ctx.newPage(); await bp.setViewportSize({ width: 500, height: 800 }); await bp.setContent('<body style="margin:0;background:#fff"></body>'); await bp.screenshot({ path: blank }); await bp.close();
await p.setInputFiles('#photoInput', [blank, blank]);
await p.waitForSelector('#errorModal:not([hidden])', { timeout: 600000 });
console.log('検出できない時のエラー:\n' + (await p.inputValue('#errorText')).split('\n').slice(0, 9).map(x => '    ' + x).join('\n'));
console.log('ログにエラーの全文:', (await p.evaluate(() => document.getElementById('logBox').textContent)).includes('画像のサイズ') ? 'あり' : 'なし');
console.log('JSエラー:', errors.length ? errors : 'なし');
console.log(ok ? '結果: OK' : '結果: 価格の合う件数が足りない物があります');
await b.close(); srv.close();
