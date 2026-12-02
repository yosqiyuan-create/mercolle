// 撮る物リスト（Muse が出す「メルカリで撮る対象」の一覧）の読み取り・保存・撮影済みチェック
import * as db from './db.js';
import { normName } from './parse.js';

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

// Markdown の文章をリストに変換する。
// 「## 見出し」ごとに区切り、番号付きの行（1. 検索語 — メモ）は撮る物、「- 」の行は決まり・申し送り等の文として扱う。
export function parseShotList(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const list = { title: '', intro: [], sections: [] };
  let sec = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let m;
    if ((m = line.match(/^#\s+(.+)$/))) { list.title = m[1].trim(); continue; }
    if ((m = line.match(/^#{2,6}\s+(.+)$/))) { sec = { heading: m[1].trim(), items: [], notes: [] }; list.sections.push(sec); continue; }
    if ((m = line.match(/^(\d+)[.)．、]\s*(.+)$/))) {
      if (!sec) { sec = { heading: '撮る物', items: [], notes: [] }; list.sections.push(sec); }
      const body = m[2].trim();
      // 「検索語 — メモ」：区切りは —, ―, –, -- , ：, : のどれか
      const parts = body.split(/\s*(?:—|―|–|--|：)\s*|\s+-\s+|\s*:\s+/);
      const term = (parts.shift() || '').replace(/^[「『]|[」』]$/g, '').trim();
      const note = parts.join(' — ').trim();
      if (term) sec.items.push({ no: parseInt(m[1], 10), term, note });
      continue;
    }
    if ((m = line.match(/^[-*・●]\s*(.+)$/))) {
      if (!sec) list.intro.push(m[1].trim()); else sec.notes.push(m[1].trim());
      continue;
    }
    if (!sec) list.intro.push(line); else sec.notes.push(line);
  }
  const count = list.sections.reduce((n, s) => n + s.items.length, 0);
  if (!count) throw new Error('撮る物が見つかりませんでした。「1. 検索語 — メモ」の形の行が必要です。');
  if (!list.title) list.title = '撮る物リスト';
  return list;
}

// ---------- 保存（端末内） ----------

export async function loadAll() {
  const r = await db.get('meta', 'shotlists');
  return r ? { lists: r.lists || [], currentId: r.currentId || null } : { lists: [], currentId: null };
}

async function saveAll(st) { await db.put('meta', { k: 'shotlists', lists: st.lists, currentId: st.currentId }); }

// 初回は同梱の第1回リストを入れておく
export async function ensureDefault() {
  const st = await loadAll();
  if (st.lists.length) return st;
  try {
    const r = await fetch('lists/2026-12-02.md');
    if (r.ok) return await addList(await r.text(), 'add');
  } catch (_) {}
  return st;
}

// mode: 'add'（新しいリストとして追加し、今のリストにする） / 'replace'（今のリストを置き換え。同じ検索語の撮影済みは引き継ぐ）
export async function addList(text, mode) {
  const parsed = parseShotList(text);
  const st = await loadAll();
  const now = new Date().toISOString();
  const cur = st.lists.find(l => l.id === st.currentId);
  if (mode === 'replace' && cur) {
    const oldChecks = cur.checks || {};
    const checks = {};
    for (const s of parsed.sections) for (const it of s.items) {
      const k = termKey(it.term);
      if (oldChecks[k]) checks[k] = oldChecks[k];
    }
    Object.assign(cur, parsed, { raw: text, updatedAt: now, checks });
  } else {
    const l = { id: uid(), ...parsed, raw: text, importedAt: now, checks: {} };
    st.lists.unshift(l);
    st.currentId = l.id;
  }
  await saveAll(st);
  return st;
}

export async function setCurrent(id) { const st = await loadAll(); st.currentId = id; await saveAll(st); return st; }

export async function deleteList(id) {
  const st = await loadAll();
  st.lists = st.lists.filter(l => l.id !== id);
  if (st.currentId === id) st.currentId = st.lists[0] ? st.lists[0].id : null;
  await saveAll(st);
  return st;
}

export function termKey(term) { return normName(term); }

export function isChecked(c) { return !!c && !c.off && !!(c.manual || c.auto); }

// 手動のチェック切り替え
export async function toggleManual(listId, term) {
  const st = await loadAll();
  const l = st.lists.find(x => x.id === listId);
  if (!l) return st;
  l.checks = l.checks || {};
  const k = termKey(term);
  const c = l.checks[k] || {};
  if (isChecked(c)) { c.manual = false; c.off = true; }
  else { c.manual = true; c.off = false; c.at = new Date().toISOString(); }
  l.checks[k] = c;
  await saveAll(st);
  return st;
}

// 検索語の単語のうち、商品名に含まれる割合
function tokenHit(term, name) {
  const toks = term.normalize('NFKC').toLowerCase().split(/[\s　]+/).filter(Boolean);
  const n = normName(name);
  if (!toks.length) return 0;
  return toks.filter(t => n.includes(normName(t))).length / toks.length;
}

// 取り込みを保存した後に呼ぶ：検索ワードが一致する、または取り込んだ商品名の多くが検索語に当てはまる物を撮影済みにする
export async function autoCheck(capture, items) {
  const st = await loadAll();
  const lbl = normName(capture.label || '');
  const touched = [];
  for (const l of st.lists) {
    l.checks = l.checks || {};
    for (const s of l.sections) for (const it of s.items) {
      const k = termKey(it.term);
      let hit = lbl && (lbl === k || lbl.includes(k) || k.includes(lbl));
      if (!hit && items.length >= 3) {
        const matched = items.filter(x => tokenHit(it.term, x.name) >= 0.6).length;
        hit = matched / items.length >= 0.5;
      }
      if (!hit) continue;
      const c = l.checks[k] || {};
      const sold = items.filter(x => x.sold).length;
      const prev = c.auto || { captures: 0, items: 0, sold: 0 };
      c.auto = { at: capture.capturedAt, captureId: capture.id, captures: prev.captures + 1, items: prev.items + items.length, sold: prev.sold + sold, device: capture.device || '' };
      c.off = false;
      l.checks[k] = c;
      if (l.id === st.currentId) touched.push(it.term);
    }
  }
  await saveAll(st);
  return touched;
}
