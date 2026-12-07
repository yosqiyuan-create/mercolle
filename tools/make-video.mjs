// テスト用の疑似録画（メルカリ風のリスト表示をスクロール）を作る。実際のメルカリにはアクセスしない。
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
import fs from 'fs'; import path from 'path'; import { execSync } from 'child_process';
const out = process.argv[2] || 'test.mp4';
// 端末の種類: phone（390x844）/ tablet（800x1280 縦）/ tablet-land（1280x800 横）
const kind = process.argv[3] || 'phone';
const VP = { phone: { width: 390, height: 844, thumb: 108, outW: 780 }, tablet: { width: 800, height: 1280, thumb: 140, outW: 1600 }, 'tablet-land': { width: 1280, height: 800, thumb: 140, outW: 2560 } }[kind];
const names = ['ポケモンカード 151 ボックス 未開封','ピカチュウ ex SAR 美品','リザードン ex SR シュリンク付き','ミュウツー V UR 極美品','ナンジャモ SAR PSA10','スターターセット テラスタル','ポケカ 古代の咆哮 1BOX','モンスターボール デッキケース','イーブイ ヒーローズ プロモ','ルギア V SA','ミモザ SAR 美品','黒炎の支配者 未開封BOX','サーナイト ex SAR','ポケモンカード 引退品 まとめ売り','シャイニートレジャー ex BOX','バイオレット ex 1BOX'];
const items = names.map((n,i)=>({name:n, price:[12800,3480,15000,980,45000,1500,6200,880,2300,9999,7650,8400,3300,5000,11000,6000][i], sold:[1,0,1,0,0,1,0,0,1,0,1,0,0,1,0,0][i]===1, white:[0,0,0,1,0,0,0,0,0,1,0,0,0,0,0,0][i]===1}));
fs.writeFileSync(path.join(/\.(webm|mp4)$/.test(out) ? path.dirname(out) : out + '/..','expected.json'), JSON.stringify(items,null,1));
const b = await chromium.launch();
const p = await b.newPage({ viewport:{width:VP.width,height:VP.height}, deviceScaleFactor:2 });
await p.addInitScript(([it, th])=>{window.ITEMS=it; window.THUMB=th}, [items, VP.thumb]);
await p.goto('file://'+path.resolve('tools/mock-list.html'));
const dir = fs.mkdtempSync('/tmp/claude-0/-home-user/f2ee9fcc-c6b1-52a9-a14d-02516ccf8ddd/scratchpad/frames-');
let f=0;
const max = await p.evaluate(()=>document.body.scrollHeight-innerHeight);
// 録画の最初と最後に写るコントロールセンター（暗い背景に四角いボタン）の模型
const cc = async () => { await p.evaluate(() => { const d = document.createElement('div'); d.id = 'cc'; d.style.cssText = 'position:fixed;inset:0;z-index:9;background:#2a2a30;display:grid;grid-template-columns:repeat(4,1fr);gap:16px;padding:120px 24px;align-content:start'; for (let i = 0; i < 16; i++) { const b = document.createElement('div'); b.style.cssText = 'aspect-ratio:1;border-radius:18px;background:' + (i % 3 ? '#55555d' : '#e8e8ee'); d.appendChild(b); } document.body.appendChild(d); }); for (let k = 0; k < 8; k++) await p.screenshot({path:`${dir}/${String(f++).padStart(4,'0')}.png`}); await p.evaluate(() => document.getElementById('cc').remove()); };
// out が .webm/.mp4 以外（フォルダ）の時は、スクリーンショット（写真）を数枚書き出す
if (!/\.(webm|mp4)$/.test(out)) {
  fs.mkdirSync(out, { recursive: true });
  const step = Math.round(VP.height * 0.6); // 4割ほど重ねて撮る
  let n = 0;
  for (let y = 0; ; y += step) { const yy = Math.min(y, max); await p.evaluate(y=>scrollTo(0,y),yy); await p.screenshot({ path: `${out}/IMG_${String(++n).padStart(4,"0")}.png`, type: "png" }); if (yy >= max) break; }
  await b.close(); console.log('screenshots', n, '->', out); process.exit(0);
}
await cc();
for(let k=0;k<6;k++) await p.screenshot({path:`${dir}/${String(f++).padStart(4,'0')}.png`});
for(let y=0;y<=max;y+=Math.round(VP.height/47)){ await p.evaluate(y=>scrollTo(0,y),y); await p.screenshot({path:`${dir}/${String(f++).padStart(4,'0')}.png`}); }
for(let k=0;k<6;k++) await p.screenshot({path:`${dir}/${String(f++).padStart(4,'0')}.png`});
await cc();
await b.close();
const codec = out.endsWith(".webm") ? "-c:v libvpx-vp9 -b:v 2M" : "-c:v libx264";
execSync(`ffmpeg -y -loglevel error -framerate 15 -i ${dir}/%04d.png ${codec} -pix_fmt yuv420p -vf scale=${VP.outW}:-2 ${out}`);
console.log('frames',f,'->',out);
