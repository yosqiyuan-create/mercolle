// v1.10.0 のテスト用：メルカリ アプリ風の3列グリッド（tools/mock-app-grid.html）を少しずつスクロールして撮った写真を作る。実際のメルカリにはアクセスしない
// 使い方: node tools/make-shots-app.mjs <保存先> <商品名の欄 1/0> <枚数> [列数] [乱数の種]（<保存先>.expected.json に正解）
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import fs from 'fs'; import path from 'path';
const [out, names, nshots, cols = '3', seed = '1', mock = 'mock-app-grid.html'] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
let s = +seed; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
const models = ['GA-100CB-1AJF','GLX-5600-1JF','DW-5600UE-1JF','GA-2100-1A1JF','GW-M5610U-1JF','GBD-200-1JF','GA-110-1BJF','DW-6900BB-1JF','GM-2100-1AJF','GW-B5600BC-1BJF','GA-B2100-1AJF','DW-5600BB-1JF','GMW-B5000D-1JF','GA-700-1BJF','GBA-900-1AJF','AWG-M100SB-2AJF','GA-2110SU-3AJF','DW-H5600MB-1JR','GBX-100-1JF','GST-B400-1AJF'];
const words = ['CASIO G-SHOCK','カシオ Gショック','G-SHOCK','CASIO','【美品】G-SHOCK','Gショック'];
const tails = ['美品','腕時計','ブラック','電池交換済み','箱付き','中古','タフソーラー','メンズ',''];
const items = [];
for (let i = 0; i < 160; i++) {
  const m = models[Math.floor(rnd() * models.length)];
  const name = `${words[Math.floor(rnd() * words.length)]} ${m} ${tails[Math.floor(rnd() * tails.length)]}`.trim();
  const price = Math.round((800 + rnd() * 30000) / 10) * 10;
  items.push({ name: process.env.GARB && i % 5 === 2 ? 'ー一 | 人了 ~ ミ ^ ぶ_了 いい | ;' : name, price, sold: rnd() < 0.3 });
}
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 800, height: 1280 }, deviceScaleFactor: 1.5 });
const p = await ctx.newPage();
await p.addInitScript(`window.ITEMS=${JSON.stringify(items)};window.NAMES=${names === '1'};window.COLS=${cols};`);
await p.goto('file://' + path.resolve('tools', mock));
await p.waitForTimeout(300);
for (let k = 0; k < +nshots; k++) {
  await p.evaluate(y => window.scrollTo(0, y), Math.round(k * 1280 * 0.4));
  await p.waitForTimeout(50);
  await p.screenshot({ path: path.join(out, `shot_${String(k + 1).padStart(2, '0')}.png`) });
}
// 撮影範囲に入った商品（正解）
const vis = [];
await p.evaluate(() => window.scrollTo(0, 0));
const rects = await p.evaluate(() => [...document.querySelectorAll('.card')].map(c => { const r = c.getBoundingClientRect(); return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY }; }));
const lastY = (+nshots - 1) * Math.round(1280 * 0.4);
rects.forEach((r, i) => { if (r.top >= 132 && r.bottom <= lastY + 1280 - 56) vis.push(items[i]); });
fs.writeFileSync(out + '.expected.json', JSON.stringify(vis, null, 1));
console.log('shots', nshots, 'expected items fully visible', vis.length);
await b.close();
