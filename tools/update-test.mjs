// 「更新」ボタンの確認：最新版の時は「最新です」、新しい版を置いたらボタンで切り替わる事
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import http from 'http'; import fs from 'fs'; import path from 'path'; import os from 'os';
const src = path.resolve('.');
const root = fs.mkdtempSync(path.join(process.argv[2] || os.tmpdir(), 'upd-'));
fs.cpSync(src, root, { recursive: true });
const types = { '.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png' };
const srv = http.createServer((q, s) => { let p = decodeURIComponent(new URL(q.url,'http://x').pathname); if (p.endsWith('/')) p+='index.html'; const f = path.join(root, p); if (!fs.existsSync(f)) { s.writeHead(404); s.end(); return; } s.writeHead(200, {'content-type': types[path.extname(f)]||'application/octet-stream'}); fs.createReadStream(f).pipe(s); }).listen(0);
const url = `http://localhost:${srv.address().port}/`;
const b = await chromium.launch(); const ctx = await b.newContext(); const p = await ctx.newPage();
await p.goto(url);
await p.evaluate(() => navigator.serviceWorker.ready);
const v0 = await p.textContent('#ver');
console.log('起動時', v0, 'ボタン表示:', await p.isVisible('#updateBtn'), await p.textContent('#updateBtn'));
await p.click('#updateBtn');
await p.waitForSelector('#toast:not([hidden])');
console.log('最新版の時:', await p.textContent('#toast'));
// 新しい版をサーバーに置く
const bump = f => { const t = fs.readFileSync(path.join(root, f), 'utf8'); fs.writeFileSync(path.join(root, f), t.replace(/'(\d+\.\d+\.\d+)'/, "'9.9.9'")); };
bump('version.js'); bump('sw.js');
await p.waitForTimeout(1500);
await p.click('#updateBtn');
await p.waitForFunction(() => document.getElementById('ver').textContent === 'v9.9.9', null, { timeout: 30000 });
console.log('更新後', await p.textContent('#ver'));
await b.close(); srv.close();
fs.rmSync(root, { recursive: true, force: true });
