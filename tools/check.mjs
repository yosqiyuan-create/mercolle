// バージョン一致と、読み取り処理（parse.js）の単体テスト
import fs from 'fs';
import assert from 'assert/strict';
import { priceFromText, parseLines, tidyText, itemKey, median, mean } from '../js/parse.js';
const v1 = fs.readFileSync(new URL('../version.js', import.meta.url), 'utf8').match(/'([\d.]+)'/)[1];
const v2 = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8').match(/const VERSION = '([\d.]+)'/)[1];
assert.equal(v1, v2, `version.js (${v1}) と sw.js (${v2}) のバージョンが違います`);
assert.equal(priceFromText('¥12,800'), 12800);
assert.equal(priceFromText('半 3,480'), 3480);
assert.equal(priceFromText('￥980'), 980);
assert.equal(priceFromText('Y 45.000'), 45000);
assert.equal(priceFromText('送料込み'), null);
assert.equal(tidyText('ポ ケ モ ン カ ー ド 151 ボ ッ ク ス'), 'ポケモンカード151ボックス');
const r = parseLines([
  { text: 'ピ カ チ ュ ウ ex SAR', y: 0, h: 20 },
  { text: '美 品', y: 22, h: 20 },
  { text: '¥3,480', y: 60, h: 28 },
  { text: '送 料 込 み', y: 95, h: 14 },
]);
assert.equal(r.price, 3480);
assert.equal(r.name, 'ピカチュウex SAR美品');
assert.equal(itemKey('ピカチュウ ex', 100), itemKey('ピカチュウex', 100));
assert.equal(median([1, 3, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); assert.equal(mean([2, 4]), 3);
console.log('OK: version', v1, '/ parse tests passed');
