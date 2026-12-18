// v1.12.0〜 の確認（v1.13.0 で eBay を足して13個）：12サイト＋その他のボタンが出る事、押すとドロイドの collect(サイト, 検索ワード, URL) が呼ばれる事、
// 検索ワードが空なら呼ばない事、ドロイドの外では「開く」と同じく検索を開く事、localStorage が残る事
// 使い方: node tools/e2e-v112.mjs <画面写真の保存先>
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path';
const shots = process.argv[2] || '/tmp';
const root = path.resolve('.');
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png' };
const srv = http.createServer((q, s) => {
  let p = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(root, p); if (!fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(s);
}).listen(0);
const base = `http://127.0.0.1:${srv.address().port}/`;
const b = await chromium.launch();
const ok = (c, m) => { if (!c) { console.error('NG: ' + m); process.exitCode = 1; } else console.log('OK: ' + m); };
// ドロイドの中
{
  const ctx = await b.newContext({ viewport: { width: 800, height: 1280 } });
  await ctx.addInitScript(() => { window.__calls = []; window.MercolleDroid = { collect: (s, w, u) => window.__calls.push([s, w, u]) }; try { localStorage.setItem('mine', 'keep'); } catch (_) {} });
  const pg = await ctx.newPage(); await pg.goto(base); await pg.waitForSelector('#pfButtons [data-pf]');
  const names = await pg.$$eval('#pfButtons [data-pf]', a => a.map(x => x.textContent));
  ok(names.length === 13, 'ボタン13個 ' + names.join(','));
  await pg.click('[data-pf="surugaya"]');
  ok((await pg.evaluate(() => window.__calls.length)) === 0, '検索ワードが空なら渡さない');
  await pg.click('[data-pf="ebay"]');
  ok((await pg.evaluate(() => window.__calls.length === 1 && window.__calls[0][0] === 'ebay')), 'eBay は検索ワードが空でも渡す');
  ok(await pg.$eval('.kwrow', e => e.hidden && getComputedStyle(e).display === 'none'), 'eBay を選ぶと検索ワードの段が隠れる');
  await pg.click('[data-pf="mercari"]');
  ok(await pg.$eval('.kwrow', e => !e.hidden && getComputedStyle(e).display !== 'none'), '他のサイトを選ぶと戻る');
  await pg.evaluate(() => { window.__calls = []; });
  await pg.fill('#keyword', 'Gショック');
  for (const id of ['surugaya', 'rakuma', 'sofmap', 'yauction', 'ebay']) await pg.click(`[data-pf="${id}"]`);
  const calls = await pg.evaluate(() => window.__calls);
  console.log(calls);
  ok(calls.length === 5 && calls[4][0] === 'ebay' && calls[4][2].includes('LH_Sold=1') && calls[0][0] === 'surugaya' && calls[0][1] === 'Gショック' && calls[1][2].startsWith('https://fril.jp/s?query='), 'サイトと検索ワードと URL を渡す');
  ok(await pg.$eval('[data-pf="ebay"]', e => e.classList.contains('on')), '押したボタンに色');
  ok((await pg.evaluate(() => localStorage.getItem('mine'))) === 'keep', 'localStorage が残る');
  await pg.screenshot({ path: path.join(shots, 'v112-droid.png') });
}
// ドロイドの外：検索を開く
{
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  // 外のサイトへは出ない（開こうとした URL だけ確かめる）
  const asked = [];
  await ctx.route(u => !u.href.startsWith(base), r => { asked.push(r.request().url()); r.fulfill({ status: 200, body: 'ok' }); });
  const pg = await ctx.newPage(); await pg.goto(base); await pg.waitForSelector('#pfButtons [data-pf]');
  await pg.fill('#keyword', 'iPhone');
  const [popup] = await Promise.all([ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null), pg.click('[data-pf="iosys"]')]);
  await pg.waitForTimeout(800);
  ok(popup && asked.some(u => u.startsWith('https://iosys.co.jp/items?t=g&q=iPhone')), 'ドロイドの外では検索を開く ' + asked.join(' '));
  await pg.screenshot({ path: path.join(shots, 'v112-phone.png') });
}
await b.close(); srv.close();
