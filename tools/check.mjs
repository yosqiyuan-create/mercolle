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
import { templateFromURL } from '../js/platforms.js';
assert.equal(templateFromURL('https://aucfan.com/search1/q-%E3%83%9D%E3%82%B1%E3%83%A2%E3%83%B3/?x=1&query=%E3%83%9D%E3%82%B1%E3%83%A2%E3%83%B3', 'ポケモン').url, 'https://aucfan.com/search1/q-%E3%83%9D%E3%82%B1%E3%83%A2%E3%83%B3/?x=1&query={q}');
assert.equal(templateFromURL('https://example.com/search/%E3%83%9D%E3%82%B1%E3%82%AB?page=1', 'ポケカ').url, 'https://example.com/search/{q}?page=1');
assert.equal(templateFromURL('見て https://shop.example.jp/list?cat=3&kw=seiko+watch', '').url, 'https://shop.example.jp/list?cat=3&kw={q}');
assert.equal(templateFromURL('https://jp.mercari.com/search?keyword=G-SHOCK%20%E9%99%90%E5%AE%9A&status=sold_out', 'G-SHOCK 限定').url, 'https://jp.mercari.com/search?keyword={q}&status=sold_out');
assert.throws(() => templateFromURL('https://example.com/item/12345', ''));
console.log('OK: 「その他」URL の登録');
import { strictPrice, garbleCheck, modelTokens } from '../js/parse.js';
assert.equal(strictPrice('¥1,190').value, 1190);
assert.equal(strictPrice('¥ 29,620').value, 29620);
assert.equal(strictPrice('¥2a,1').ok, false);
assert.equal(strictPrice('¥6.160').value, 6160);
assert.equal(garbleCheck('カシオ Gショック GST-B400-1AJF 箱付き').garbled, false);
assert.equal(garbleCheck('ポケモンカード 151 BOX シュリンク付き').garbled, false);
assert.equal(garbleCheck('ー 一 | 人 了 ~ 4 ミ').garbled, true);
assert.equal(garbleCheck('了開4でで-くHOQCK AWにに-M100くSR-2AIFカカシオ人ショックDDひW-EEGQOQLIIFEF-1IF中古').garbled, true);
assert.deepEqual(modelTokens('CASIO G-SHOCK DW-5600UE-1JF GLX-5600 GA-100CB'), ['DW-5600UE-1JF', 'GLX-5600', 'GA-100CB']);
console.log('OK: 価格の厳密な読み・文字化けの判定・型番');
