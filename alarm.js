'use strict';
// === Повітряна тривога для сайту: GET /api/alarm (стан для сайту), GET /api/alarm-status (перевірка роботи) ===
// Дані — api.ukrainealarm.com. Ключ API лише тут, у змінній Railway ALARM_API_KEY: на сайт він не потрапляє,
// і скільки б людей не відкрило сайт, до ukrainealarm ходить тільки цей сервер.
//
// Як працює (якомога швидше):
//  • ВЕБХУК: ukrainealarm сам надсилає події тривог і відбоїв на /api/alarm/hook/<секрет> (секрет виводимо з ключа,
//    тож нових змінних не треба; адресу реєструємо в API самі). Початок тривоги в громаді (подія для області,
//    Кам'янського району чи самої громади) — одразу: стан на сайті й push за секунди. ВІДБІЙ — лише після перевірки
//    списком тривог: хибний «відбій» небезпечніший за хвилину затримки;
//  • ОПИТУВАННЯ: ключ пропускає приблизно ОДИН запит на хвилину (другий раніше — HTTP 429), тож рівно один запит
//    за крок, крок — 65 с (змінна ALARM_SLOT_SEC). Майже завжди це /api/v3/alerts — усі регіони з тривогами
//    (історію більше не беремо: сайт її не показує). Раз на добу — список регіонів, після запуску — реєстрація вебхука;
//  • тривогу, що прийшла вебхуком, але ще не з'явилася в списку тривог (API оновлює список трохи пізніше),
//    тримаємо до 5 хв; список її підтвердив — далі все за списком;
//  • ID регіонів — з /api/v3/regions за назвами. За потреби їх можна задати вручну змінними
//    ALARM_OBLAST_ID, ALARM_RAION_ID, ALARM_HROMADA_ID.
// Без ключа модуль нічого не запитує, а /api/alarm відповідає { ok: false, configured: false }.
const crypto = require('crypto');
const express = require('express');

const CITY_NAMES = { oblast: /^дніпропетровська/, raion: /^кам'янський район/, hromada: /вільногірськ/ };
// Поруч — громади області за назвою (якщо в списку регіонів такої не знайдеться, рядок просто не покажемо)
const NEAR = [
  // У ukrainealarm міські громади звуться «м. Кам’янське та Кам’янська територіальна громада» — підходить і так, і так
  { key: 'kamianske', label: "Кам'янське", re: /^(м\. ?кам'янське(\s|$)|кам'янська (міська )?(територіальна )?громада)/ },
  { key: 'verkhnodniprovsk', label: 'Верхньодніпровськ', re: /^(м\. ?)?верхньодніпровськ/ },
  { key: 'piatykhatky', label: "П'ятихатки", re: /^(м\. ?)?п'ятихат/ },
  { key: 'zhovti-vody', label: 'Жовті Води', re: /^(м\. ?жовті води(\s|$)|жовтоводська)/ },
  { key: 'dnipro', label: 'Дніпро', re: /^(м\. ?дніпро(\s|$)|дніпровська (міська )?(територіальна )?громада)/ }
];
// Вбудовані ID регіонів ukrainealarm (перевірено 05.12.2026 на живому API): з ними тривоги працюють одразу після
// запуску, навіть поки повний список регіонів ще не завантажився (його API дозволяє брати нечасто)
const FALLBACK_REGIONS = [
  ['9', 'Дніпропетровська область', 'State', null],
  ['42', "Кам'янський район", 'District', '9'],
  ['297', 'м. Вільногірськ та Вільногірська територіальна громада', 'Community', '42'],
  ['295', 'Верхньодніпровська територіальна громада', 'Community', '42'],
  ['303', "П'ятихатська територіальна громада", 'Community', '42'],
  ['15', 'Кіровоградська область', 'State', null], ['19', 'Полтавська область', 'State', null], ['22', 'Харківська область', 'State', null],
  ['28', 'Донецька область', 'State', null], ['12', 'Запорізька область', 'State', null], ['23', 'Херсонська область', 'State', null],
  ['17', 'Миколаївська область', 'State', null]
];
// Своя область і всі сусідні
const OBLASTS = ['Дніпропетровська', 'Кіровоградська', 'Полтавська', 'Харківська', 'Донецька', 'Запорізька', 'Херсонська', 'Миколаївська'];

const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[’ʼ`‘´]/g, "'").replace(/\s+/g, ' ').trim();
const iso = (ms) => (ms && isFinite(ms) ? new Date(ms).toISOString() : null);
const toMs = (v) => { const t = Date.parse(v); return isFinite(t) && t > 0 ? t : null; };

// Київський час без залежності від часового поясу сервера: зсув від UTC у мс для моменту ms
function kyivOffset(ms) {
  try {
    const p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000;
  } catch (e) {
    return 2 * 3600 * 1000;
  }
}
const kyivDayStart = (ms) => { const off = kyivOffset(ms), wall = ms + off; return wall - (wall % 86400000) - off; };
const kyivText = (ms) => { if (!ms) return 'ще не було'; const s = new Date(ms + kyivOffset(ms)).toISOString(); return `${s.slice(8, 10)}.${s.slice(5, 7)} ${s.slice(11, 19)}`; };

// Дерево /api/v3/regions → Map id → { id, name, type, parentId }. Діти бувають і об'єктами, і просто ID
function flattenRegions(data) {
  const flat = new Map();
  const walk = (node, parentId, depth) => {
    if (node == null || depth > 6) return;
    if (typeof node !== 'object') { const id = String(node); if (!flat.has(id)) flat.set(id, { id, name: '', type: '', parentId }); return; }
    const id = node.regionId != null ? String(node.regionId) : '';
    if (id) flat.set(id, { id, name: String(node.regionName || ''), type: String(node.regionType || ''), parentId });
    const kids = node.regionChildIds || node.children;
    if (Array.isArray(kids)) kids.forEach(k => walk(k, id || parentId, depth + 1));
  };
  const top = Array.isArray(data) ? data : data && Array.isArray(data.states) ? data.states : [];
  top.forEach(s => walk(s, null, 0));
  return flat;
}

function setupAlarm(app, opts = {}) {
  const env = opts.env || process.env;
  const cfg = {
    base: String(opts.base || env.ALARM_API_BASE || 'https://api.ukrainealarm.com').replace(/\/+$/, ''),
    key: String(opts.key != null ? opts.key : env.ALARM_API_KEY || '').trim(),
    // Крок: один запит до ukrainealarm; змінна ALARM_SLOT_SEC — щоб змінити без нового коду
    slotMs: opts.slotMs || (+env.ALARM_SLOT_SEC > 0 ? +env.ALARM_SLOT_SEC * 1000 : 65000),
    regionsMs: opts.regionsMs || 24 * 3600 * 1000,
    regionsRetryMs: opts.regionsRetryMs || 10 * 60 * 1000,
    authPauseMs: opts.authPauseMs || 10 * 60 * 1000, // ключ не прийняли — не смикаємо API щокроку
    slowDecayMs: opts.slowDecayMs || 15 * 60 * 1000, // «забагато запитів» — крок удвічі довший; 15 хв без 429 — звичайний
    timeoutMs: opts.timeoutMs || 10000,
    staleMs: opts.staleMs || 6 * 60 * 1000,
    ids: { oblast: String(env.ALARM_OBLAST_ID || '').trim(), raion: String(env.ALARM_RAION_ID || '').trim(), hromada: String(env.ALARM_HROMADA_ID || '').trim() },
    fallback: opts.fallback !== false,
    // Push про початок і відбій: на зміні стану міста «смикаємо» Apps Script (файл Alarm.gs), він сам перевіряє й шле
    appScriptUrl: String(opts.appScriptUrl || env.APP_SCRIPT_URL || '').trim(),
    pingTimeoutMs: opts.pingTimeoutMs || 30000,
    pingRetryMs: opts.pingRetryMs || 10 * 60 * 1000,
    pingThrottleMs: opts.pingThrottleMs || 16000, // Apps Script перевіряє не частіше разу на 15 с
    // Вебхук: публічна адреса сервера (Railway дає її в RAILWAY_PUBLIC_DOMAIN), а без неї — з першого запиту сайту
    hookBase: String(opts.hookBase != null ? opts.hookBase : env.ALARM_HOOK_BASE || (env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, ''),
    hookOn: opts.hook !== false && env.ALARM_WEBHOOK !== 'off',
    hookHoldMs: opts.hookHoldMs || 5 * 60 * 1000,      // тримаємо тривогу з вебхука, поки її не підтвердить список
    hookMaxAgeMs: opts.hookMaxAgeMs || 10 * 60 * 1000, // старіші події (запізнилися) — не зважаємо
    hookRetryMs: opts.hookRetryMs || 60 * 60 * 1000,   // реєстрація не вдалася — спробуємо за годину
    now: opts.now || Date.now
  };
  // Секрет в адресі вебхука: його знаємо лише ми й ukrainealarm (виводимо з ключа — стабільний між перезапусками)
  const hookSecret = cfg.key ? crypto.createHmac('sha256', cfg.key).update('vilnohirsk-alarm-webhook').digest('hex').slice(0, 32) : '';
  const st = {
    flat: new Map(), ids: null, regionsAt: 0, regionsRetryAt: 0, regionsDiag: null,
    alerts: null, alertsAt: 0, own: [], ownOpen: null,
    // Запасний режим: повний список тривог API раз у раз відхиляє (429) — питаємо тривоги громади за її ID,
    // а сусідів (район, громади поруч, області) — по одному за вільний крок
    mode: 'all', allFails: 0, modeUntil: 0, perRegion: new Map(), rot: 0,
    ping: { due: false, dueAt: 0, gaveUp: false, busy: false, p: null, text: 'ще не було' },
    cityActive: null, cityKey: null, calmAt: 0,
    // Вебхук: тривоги, що прийшли подією, але ще не в списку (id:тип → { id, type, since, until }), і журнал подій
    hookAlerts: new Map(),
    hook: { state: 'pending', tries: 0, retryAt: 0, at: 0, text: 'ще не реєстрували', count: 0, lastAt: 0, recent: [], ours: [], headers: '' },
    pausedUntil: 0, lastError: null, requests: [], started: cfg.now(), slow: 1, rateAt: 0
  };
  let timer = null, pingTimer = null, stopped = false;

  const hide = (s) => (cfg.key ? String(s).split(cfg.key).join('***') : String(s));
  function fail(what, e) {
    const text = hide(e && e.message || e).slice(0, 200);
    st.lastError = { at: cfg.now(), what, text };
    if (e && e.pause) st.pausedUntil = cfg.now() + e.pause;
    console.error(`Тривога (${what}): ${text}`);
  }

  async function api(path) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    st.requests.push(cfg.now());
    if (st.requests.length > 2000) st.requests.splice(0, 1000);
    try {
      const r = await fetch(cfg.base + path, { headers: { Authorization: cfg.key, Accept: 'application/json' }, signal: ctrl.signal });
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`ключ не прийнято (HTTP ${r.status})`), { pause: cfg.authPauseMs });
      if (r.status === 429) {
        st.slow = 2; // наступний крок — удвічі пізніше
        st.rateAt = cfg.now();
        throw Object.assign(new Error('забагато запитів (HTTP 429)'), { rate: true });
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`ukrainealarm не відповів за ${Math.round(cfg.timeoutMs / 1000)} с`);
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  async function apiSend(method, path, body) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    st.requests.push(cfg.now());
    try {
      const r = await fetch(cfg.base + path, { method, headers: { Authorization: cfg.key, 'Content-Type': 'application/json', Accept: '*/*' }, body: JSON.stringify(body), signal: ctrl.signal });
      const text = hide(await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      if (r.status === 429) { st.slow = 2; st.rateAt = cfg.now(); throw Object.assign(new Error('забагато запитів (HTTP 429)'), { rate: true }); }
      return { ok: r.ok, status: r.status, text };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`ukrainealarm не відповів за ${Math.round(cfg.timeoutMs / 1000)} с`);
      throw e;
    } finally {
      clearTimeout(t);
    }
  }

  // --- Регіони ---
  const ancestors = (id) => { const out = []; for (let r = st.flat.get(String(id)), n = 0; r && r.parentId && n < 8; r = st.flat.get(r.parentId), n++) out.push(r.parentId); return out; };
  const isUnder = (id, anc) => ancestors(id).includes(String(anc));
  const nameOf = (id, fallback) => (st.flat.get(String(id)) || {}).name || fallback || String(id);

  // Область, район і громада за назвами. Громаду шукаємо по всій області за «вільногірськ» будь-де в назві
  // («Вільногірська … громада», «м. Вільногірськ …»), а район — той, у якому вона в списку ukrainealarm
  function findCity() {
    const all = [...st.flat.values()];
    const find = (pred) => all.find(pred) || {};
    const oblast = cfg.ids.oblast || find(r => r.type === 'State' && CITY_NAMES.oblast.test(norm(r.name))).id;
    const named = oblast ? find(r => r.parentId === oblast && CITY_NAMES.raion.test(norm(r.name))).id : undefined;
    let hromada = cfg.ids.hromada;
    if (!hromada && oblast) {
      const hits = all.filter(r => CITY_NAMES.hromada.test(norm(r.name)) && r.type !== 'State' && r.type !== 'District' && isUnder(r.id, oblast));
      const h = hits.find(r => r.type === 'Community') || hits[0];
      if (h) hromada = h.id;
    }
    const parent = hromada && st.flat.get(String(hromada)) ? st.flat.get(st.flat.get(String(hromada)).parentId) : null;
    const raion = cfg.ids.raion || (parent && parent.parentId === oblast ? parent.id : named);
    return { all, find, oblast, raion, named, hromada };
  }
  // Що є в списку — для сторінки перевірки, коли громаду не знайшли
  function regionsDiag(c) {
    const kids = (id) => c.all.filter(r => r.parentId === String(id));
    const label = (r) => `${r.name || '(без назви)'} · ${r.type || '?'} · id ${r.id}`;
    return {
      'усього регіонів у списку': st.flat.size,
      'область': c.oblast ? label(st.flat.get(String(c.oblast)) || { id: c.oblast }) : 'не знайдено',
      'райони області': c.oblast ? kids(c.oblast).map(label).slice(0, 30) : [],
      "Кам'янський район": c.named ? label(st.flat.get(String(c.named))) : 'не знайдено',
      'громади району': c.named ? kids(c.named).map(label).slice(0, 40) : [],
      'схожі назви': c.all.filter(r => /вільног|вольног/.test(norm(r.name))).map(label).slice(0, 10)
    };
  }

  function resolveIds() {
    const c = findCity();
    const { find, oblast, raion, hromada } = c;
    if (!oblast || !raion || !hromada) {
      st.regionsDiag = regionsDiag(c);
      const miss = !oblast ? 'Дніпропетровську область' : !hromada ? 'Вільногірську громаду' : "Кам'янський район";
      throw new Error(`у списку регіонів не знайшли ${miss} — подробиці в «діагностика регіонів»; або задайте ID вручну (ALARM_OBLAST_ID / ALARM_RAION_ID / ALARM_HROMADA_ID)`);
    }
    st.regionsDiag = null;
    const near = [{ key: 'raion', label: "Кам'янський район", id: raion }];
    NEAR.forEach(n => {
      const r = find(x => x.id !== hromada && n.re.test(norm(x.name)) && isUnder(x.id, oblast));
      if (r.id) near.push({ key: n.key, label: n.label, id: r.id });
    });
    const oblasts = OBLASTS.map(label => {
      const r = find(x => x.type === 'State' && norm(x.name).startsWith(norm(label)));
      return r.id ? { label, id: r.id } : null;
    }).filter(Boolean);
    return { oblast: String(oblast), raion: String(raion), hromada: String(hromada), near, oblasts };
  }

  // У списку регіонів діти бувають лише ID, без назв. Тоді назви беремо з /api/v3/alerts/{id} — лише районів
  // нашої області й громад Кам'янського району (кілька десятків запитів раз на добу)
  async function nameUnnamed(ids) {
    for (const id of ids.slice(0, 60)) {
      const r = st.flat.get(String(id));
      if (!r || r.name) continue;
      try {
        const d = await api(`/api/v3/alerts/${encodeURIComponent(r.id)}`);
        const x = Array.isArray(d) ? d.find(v => v && String(v.regionId) === r.id) || d[0] : d;
        if (x && x.regionName) { r.name = String(x.regionName); if (!r.type && x.regionType) r.type = String(x.regionType); }
      } catch (e) {
        if (e && (e.pause || e.rate)) throw e; // ключ не прийняли чи забагато запитів — далі не смикаємо
      }
    }
  }

  async function loadRegions() {
    st.regionsRetryAt = cfg.now() + cfg.regionsRetryMs;
    const data = await api('/api/v3/regions');
    const flat = flattenRegions(data);
    if (!flat.size && !(cfg.ids.oblast && cfg.ids.raion && cfg.ids.hromada)) throw new Error('порожній список регіонів');
    const prev = st.flat;
    st.flat = flat; // resolveIds шукає в st.flat; не вдалося — лишаємо попередній список і ID
    try {
      let c = findCity();
      if (c.oblast && !c.hromada) {
        const kids = (id) => [...st.flat.values()].filter(r => r.parentId === String(id)).map(r => r.id);
        if (!c.named) { await nameUnnamed(kids(c.oblast)); c = findCity(); }
        if (c.named && !c.hromada) await nameUnnamed(kids(c.named));
      }
      st.ids = resolveIds();
    } catch (e) { st.flat = prev; throw e; }
    // ID, задані вручну, можуть бути без зв'язків у списку — громада однаково «під» районом, район — «під» областю
    const link = (id, parentId) => { const r = st.flat.get(id); if (!r) st.flat.set(id, { id, name: '', type: '', parentId }); else if (!r.parentId) r.parentId = parentId; };
    link(st.ids.raion, st.ids.oblast);
    link(st.ids.hromada, st.ids.raion);
    st.regionsAt = cfg.now();
  }

  // Список регіонів не завантажився — працюємо з вбудованими ID, а список перепитуємо згодом
  function useFallback() {
    const prev = st.flat;
    st.flat = new Map(FALLBACK_REGIONS.map(([id, name, type, parentId]) => [id, { id, name, type, parentId }]));
    try { st.ids = resolveIds(); st.idsFallback = true; } catch (e) { st.flat = prev; }
  }

  // --- Активні тривоги ---
  // Де оголошено: ID регіону → Map(тип → коли почалась)
  function declared(list) {
    const m = new Map();
    for (const r of Array.isArray(list) ? list : []) {
      for (const a of Array.isArray(r && r.activeAlerts) ? r.activeAlerts : []) {
        const id = String(a.regionId != null ? a.regionId : r.regionId);
        const type = String(a.type || 'UNKNOWN').toUpperCase();
        const since = toMs(a.lastUpdate) || toMs(r.lastUpdate);
        if (!m.has(id)) m.set(id, new Map());
        const t = m.get(id);
        if (!t.has(type) || (since && (!t.get(type) || since < t.get(type)))) t.set(type, since);
      }
    }
    return m;
  }
  // Стан регіону: тривога (оголошена в ньому самому чи вище — у районі, області), частково (лише десь усередині) або тихо
  function regionStatus(id, dec) {
    const chain = [String(id)].concat(ancestors(id));
    const where = [];
    chain.forEach(a => { const t = dec.get(a); if (t) t.forEach((since, type) => where.push({ id: a, type, since })); });
    if (where.length) {
      const since = Math.min(...where.map(w => w.since || Infinity));
      return { status: 'alarm', since: isFinite(since) ? since : null, types: [...new Set(where.map(w => w.type))], where };
    }
    for (const d of dec.keys()) if (isUnder(d, id)) return { status: 'partial', since: null, types: [], where: [] };
    return { status: 'calm', since: null, types: [], where: [] };
  }

  // --- Проміжки тривог (власні записи початку й відбою) ---
  function mergePeriods(list, now) {
    const arr = list.map(p => ({ s: p.s, e: p.e == null ? now : Math.min(p.e, now), open: p.e == null, types: new Set([p.type]), levels: new Set([p.level]) }))
      .filter(p => p.e >= p.s).sort((a, b) => a.s - b.s);
    const out = [];
    for (const p of arr) {
      const last = out[out.length - 1];
      if (last && p.s <= last.e + 60000) { // перекриваються чи йдуть підряд (до хвилини) — одна тривога
        last.e = Math.max(last.e, p.e); last.open = last.open || p.open;
        p.types.forEach(t => last.types.add(t)); p.levels.forEach(l => last.levels.add(l));
      } else out.push(p);
    }
    return out;
  }

  // --- Список тривог (один запит) ---
  const levelOfId = (id) => (id === st.ids.oblast ? 'oblast' : id === st.ids.raion ? 'raion' : id === st.ids.hromada ? 'hromada' : 'other');
  async function loadAlerts() {
    if (st.mode === 'region' && cfg.now() > st.modeUntil) st.mode = 'all'; // за годину — знову пробуємо повний список
    if (st.mode === 'all') {
      try {
        const list = await api('/api/v3/alerts');
        st.allFails = 0;
        st.alerts = Array.isArray(list) ? list : [];
      } catch (e) {
        if (e && e.rate && ++st.allFails >= 3) { st.mode = 'region'; st.modeUntil = cfg.now() + 60 * 60 * 1000; st.allFails = 0; }
        throw e;
      }
    } else {
      st.perRegion.set(st.ids.hromada, await api(`/api/v3/alerts/${encodeURIComponent(st.ids.hromada)}`));
      st.alerts = [].concat(...[...st.perRegion.values()].map(v => (Array.isArray(v) ? v : [])));
    }
    st.alertsAt = cfg.now();
    // Тривоги з вебхука: список їх уже має — підтверджено (далі все за списком); не має, а 5 хв минуло — знімаємо
    const listed = declared(st.alerts);
    for (const [k, h] of st.hookAlerts) {
      if ((listed.get(h.id) || new Map()).has(h.type) || cfg.now() > h.until) st.hookAlerts.delete(k);
    }
    cityUpdate();
  }
  // Усе, що оголошено зараз: список тривог + ще не підтверджені тривоги з вебхука
  function declaredNow() {
    const dec = declared(st.alerts);
    const now = cfg.now();
    for (const h of st.hookAlerts.values()) {
      if (now > h.until) continue;
      if (!dec.has(h.id)) dec.set(h.id, new Map());
      if (!dec.get(h.id).has(h.type)) dec.get(h.id).set(h.type, h.since);
    }
    return dec;
  }
  // Стан міста змінився (почалась тривога чи скінчилась) — позначка для push і власний запис початку й відбою
  function cityUpdate() {
    if (!st.ids) return false;
    const c = regionStatus(st.ids.hromada, declaredNow());
    const key = c.where.map(w => w.id + ':' + w.type).sort().join(',');
    const active = c.status === 'alarm';
    const changed = st.cityActive !== null && active !== st.cityActive;
    if (st.cityKey !== null && key !== st.cityKey && !active) st.calmAt = cfg.now();
    if (changed) Object.assign(st.ping, { due: true, dueAt: cfg.now(), gaveUp: false }); // тривога почалась чи скінчилась — push
    if (active && !st.ownOpen) { st.ownOpen = { s: c.since || cfg.now(), e: null, type: c.types[0] || 'UNKNOWN', level: levelOfId(c.where[0].id) }; st.own.push(st.ownOpen); }
    if (!active && st.ownOpen) { st.ownOpen.e = cfg.now(); st.ownOpen = null; }
    if (st.own.length > 50) st.own.splice(0, st.own.length - 50);
    st.cityKey = key;
    st.cityActive = active;
    return changed;
  }

  // --- Вебхук ukrainealarm: події тривог і відбоїв по всій Україні ---
  // Значення status у документації не наведено — розпізнаємо лише очевидні слова; решта — просто запис у журнал
  const HOOK_END = ['deactivate', 'deactivated', 'deactivation', 'inactive', 'end', 'ended', 'finish', 'finished', 'stop', 'stopped', 'off', 'cancel', 'canceled', 'cancelled', 'clear', 'cleared', 'removed', 'alertend', 'alarmend', 'відбій'];
  const HOOK_START = ['activate', 'activated', 'activation', 'active', 'start', 'started', 'begin', 'on', 'new', 'alertstart', 'alarmstart', 'тривога'];
  function hookKind(ev) {
    const s = String(ev && ev.status || '').toLowerCase().replace(/[^a-zа-яіїєґ]/g, '');
    if (HOOK_END.includes(s)) return 'end';
    if (!HOOK_START.includes(s)) return '';
    if (Array.isArray(ev.activeAlertLevels) && !ev.activeAlertLevels.length) return ''; // «почалась», але активних рівнів немає — не віримо
    return 'start';
  }
  function hookEvent(ev, headerNames) {
    const now = cfg.now();
    st.hook.count++; st.hook.lastAt = now;
    if (headerNames) st.hook.headers = headerNames;
    const id = String(ev && ev.regionId != null ? ev.regionId : '');
    const type = String(ev && ev.alarmType || 'UNKNOWN').toUpperCase().replace(/[^A-Z_]/g, '').slice(0, 20) || 'UNKNOWN';
    const created = toMs(ev && ev.createdAt) || now;
    const kind = hookKind(ev);
    const line = `${kyivText(now)} · ${String(ev && ev.status || '?').slice(0, 20)} · регіон ${id.slice(0, 12) || '?'} · ${type} · ${kyivText(created)}`;
    st.hook.recent.unshift(line); st.hook.recent.length = Math.min(st.hook.recent.length, 8);
    const ours = !!st.ids && [st.ids.oblast, st.ids.raion, st.ids.hromada].includes(id);
    if (!ours) return;
    let action = 'лише запис';
    if (kind === 'start' && now - created > cfg.hookMaxAgeMs) action = 'стара подія — не зважаємо';
    else if (kind === 'start') {
      const k = id + ':' + type;
      if (!st.hookAlerts.has(k) && !(declared(st.alerts).get(id) || new Map()).has(type)) {
        st.hookAlerts.set(k, { id, type, since: Math.min(created, now), until: now + cfg.hookHoldMs });
        action = cityUpdate() ? 'ТРИВОГА — одразу на сайті й push' : 'тривога (у місті вже була)';
      } else action = 'уже знаємо';
    } else if (kind === 'end') {
      const k = id + ':' + type;
      // Відбій — за списком тривог; одразу знімаємо лише ще не підтверджену списком тривогу з вебхука
      if (st.hookAlerts.has(k)) { st.hookAlerts.delete(k); action = cityUpdate() ? 'відбій непідтвердженої тривоги' : 'відбій (у місті ще тривога)'; }
      else action = 'відбій — чекаємо підтвердження списком';
    }
    st.hook.ours.unshift(`${line} → ${action}`); st.hook.ours.length = Math.min(st.hook.ours.length, 8);
    if (st.ping.due) st.ping.p = pingAppsScript(); // push — не чекаючи кроку опитування
  }
  // Зареєструвати адресу вебхука в ukrainealarm (один запит у вільний крок): POST, а якщо не вийшло — PATCH
  async function hookRegister() {
    const url = `${cfg.hookBase}/api/alarm/hook/${hookSecret}`;
    const method = st.hook.tries % 2 === 0 ? 'POST' : 'PATCH';
    st.hook.tries++;
    const r = await apiSend(method, '/api/v3/webhook', { webHookUrl: url });
    if (r.ok) {
      Object.assign(st.hook, { state: 'ok', tries: 0, at: cfg.now(), text: `зареєстровано ${kyivText(cfg.now())} (${method})` });
      return;
    }
    st.hook.text = `${method}: HTTP ${r.status}${r.text ? ' · ' + r.text : ''}`;
    if (r.status === 401 || r.status === 403 || st.hook.tries >= 2) { st.hook.state = 'error'; st.hook.tries = 0; st.hook.retryAt = cfg.now() + cfg.hookRetryMs; }
  }

  // --- Push: «смикнути» Apps Script — він сам прочитає /api/alarm і, якщо стан справді змінився, розішле push ---
  // Іде у фоні: крок опитування на відповідь не чекає. Не вдалося — повтор щокроку, але не довше 10 хв:
  // далі Apps Script однаково помітить зміну сам (тригер раз на 5 хв).
  async function pingAppsScript() {
    if (!st.ping.due || st.ping.busy || !cfg.appScriptUrl) return;
    if (cfg.now() - st.ping.dueAt > cfg.pingRetryMs) { st.ping.due = false; st.ping.gaveUp = true; return; }
    st.ping.busy = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), cfg.pingTimeoutMs);
    try {
      const r = await fetch(cfg.appScriptUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ formType: 'alarm_check' }), signal: ctrl.signal });
      const d = await r.json().catch(() => null);
      if (!d || d.status !== 'ok') throw new Error(d && (d.message || d.status) || 'HTTP ' + r.status);
      // Apps Script щойно перевіряв (не частіше разу на 15 с) — цю зміну міг ще не бачити: повторимо наступним кроком
      if (d.skipped === 'throttled') {
        st.ping.text = `${kyivText(cfg.now())} · Apps Script щойно перевіряв — повторимо за ${Math.round(cfg.pingThrottleMs / 1000)} с`;
        // Не чекаємо кроку опитування (до 65 с): повтор, щойно мине пауза Apps Script
        if (!pingTimer && !stopped) {
          pingTimer = setTimeout(() => { pingTimer = null; if (!stopped) st.ping.p = pingAppsScript(); }, cfg.pingThrottleMs);
          if (pingTimer.unref) pingTimer.unref();
        }
        return;
      }
      st.ping.due = false;
      st.ping.text = `${kyivText(cfg.now())} · ok${d.title ? ' · ' + d.title : d.skipped ? ' · ' + d.skipped : d.first ? ' · перша перевірка, стан запам’ятовано' : ''}`;
    } catch (e) {
      st.ping.text = `${kyivText(cfg.now())} · не вдалося (${String(e && e.name === 'AbortError' ? `немає відповіді ${Math.round(cfg.pingTimeoutMs / 1000)} с` : e && e.message || e).slice(0, 120)})`;
      console.error('Тривога: Apps Script —', st.ping.text);
    } finally {
      clearTimeout(t);
      st.ping.busy = false;
    }
  }

  // --- Цикл опитування: рівно ОДИН запит до ukrainealarm за крок ---
  // Майже завжди — список тривог. Коли він свіжий (щойно отриманий), крок можна віддати раз на добу списку
  // регіонів чи після запуску — реєстрації вебхука; наступний крок — знову список тривог.
  async function tick() {
    if (stopped || !cfg.key) return;
    const now = cfg.now();
    if (now < st.pausedUntil) return;
    if (!st.ids && cfg.fallback) useFallback();
    if (st.slow > 1 && now - st.rateAt > cfg.slowDecayMs) { st.slow = 1; st.rateAt = now; }
    if (st.hook.state === 'error' && now >= st.hook.retryAt) st.hook.state = 'pending';
    const hookDue = cfg.hookOn && !!cfg.hookBase && !!hookSecret && st.hook.state === 'pending';
    const fresh = !!st.alerts && now - st.alertsAt < cfg.slotMs * st.slow * 1.5;
    const regionsDue = now >= st.regionsRetryAt && (!st.ids || st.idsFallback || now - st.regionsAt > cfg.regionsMs);
    let what = 'тривоги';
    try {
      if (regionsDue && (!st.ids || fresh)) {
        what = 'регіони';
        await loadRegions();
        st.idsFallback = false;
      } else if (!st.ids) {
        return;
      } else if (fresh && hookDue) {
        what = 'вебхук';
        await hookRegister();
      } else {
        await loadAlerts();
      }
    } catch (e) {
      fail(what, e);
      // «Забагато запитів» на регіонах — повторимо за 2 хв, а не за 10
      if (what === 'регіони' && e && e.rate) st.regionsRetryAt = cfg.now() + 2 * 60 * 1000;
      if (what === 'вебхук' && !(e && e.rate)) { st.hook.state = 'error'; st.hook.tries = 0; st.hook.retryAt = cfg.now() + cfg.hookRetryMs; st.hook.text = 'не вдалося: ' + hide(e && e.message || e).slice(0, 120); }
    }
    st.ping.p = pingAppsScript(); // у фоні
  }
  function loop() {
    if (stopped) return;
    timer = setTimeout(async () => { await tick(); loop(); }, cfg.slotMs * st.slow);
  }

  // --- Відповідь для сайту ---
  function snapshot() {
    const now = cfg.now();
    if (!cfg.key) return { ok: false, configured: false };
    if (!st.ids || !st.alerts) return { ok: false, configured: true, error: st.lastError ? st.lastError.what : 'starting' };
    const dec = declaredNow();
    const levelOf = (id) => (id === st.ids.oblast ? 'oblast' : id === st.ids.raion ? 'raion' : id === st.ids.hromada ? 'hromada' : 'other');
    const c = regionStatus(st.ids.hromada, dec);
    const active = c.status === 'alarm';
    // Проміжки — з власних записів (початок і відбій, щойно їх побачили); поточну тривогу додаємо з живих даних
    const hist = st.own.map(p => (!active && p.e == null ? Object.assign({}, p, { e: Math.max(p.s, st.calmAt || now) }) : p));
    if (active && c.since) hist.push({ s: c.since, e: null, type: c.types[0] || 'UNKNOWN', level: levelOf(c.where[0].id) });
    const periods = mergePeriods(hist, now);
    let since = c.since;
    if (active) { // тривога могла початися раніше на іншому рівні — беремо початок усього проміжку
      const cur = periods.filter(p => p.open).pop();
      if (cur && (!since || cur.s < since)) since = cur.s;
    }
    const done = periods.filter(p => !p.open);
    const lastDone = done[done.length - 1];
    const dayStart = kyivDayStart(now);
    let todayCount = 0, todayMs = 0;
    periods.forEach(p => { const ov = Math.min(p.e, now) - Math.max(p.s, dayStart); if (ov > 0 || (p.open && p.s >= dayStart)) { todayCount++; todayMs += Math.max(0, ov); } });
    const statusRow = (id) => { const r = regionStatus(id, dec); return { status: r.status, since: iso(r.since), types: r.types }; };
    return {
      ok: true,
      serverTime: iso(now),
      updatedAt: iso(st.alertsAt),
      stale: now - st.alertsAt > cfg.staleMs,
      city: {
        name: 'Вільногірська громада',
        active,
        since: active ? iso(since) : null,
        types: c.types,
        where: c.where.map(w => ({ level: levelOf(w.id), name: nameOf(w.id), type: w.type, since: iso(w.since) })),
        last: lastDone ? { start: iso(lastDone.s), end: iso(lastDone.e), minutes: Math.round((lastDone.e - lastDone.s) / 60000) } : null
      },
      near: st.ids.near.map(n => Object.assign({ key: n.key, name: n.label }, statusRow(n.id))),
      oblasts: st.ids.oblasts.map(o => Object.assign({ name: o.label }, statusRow(o.id))),
      today: { count: todayCount, minutes: Math.round(todayMs / 60000) },
      history: periods.slice(-15).reverse().map(p => ({
        start: iso(p.s), end: p.open ? null : iso(p.e), minutes: Math.round((p.e - p.s) / 60000), types: [...p.types], levels: [...p.levels]
      }))
    };
  }

  // --- Сторінка перевірки для адміністратора: без ключа, лише стан ---
  function statusPage() {
    const now = cfg.now();
    const hourAgo = now - 3600 * 1000;
    const snap = snapshot();
    return {
      'ключ ukrainealarm': cfg.key ? 'є' : 'немає — додайте змінну ALARM_API_KEY у Railway',
      'регіони': st.ids ? Object.assign(st.idsFallback ? { 'джерело': 'вбудовані ID — повний список регіонів ще не завантажено' } : {}, {
        'область': `${nameOf(st.ids.oblast)} (id ${st.ids.oblast})`,
        'район': `${nameOf(st.ids.raion)} (id ${st.ids.raion})`,
        'громада': `${nameOf(st.ids.hromada)} (id ${st.ids.hromada})`,
        'поруч': st.ids.near.map(n => `${n.label}: ${nameOf(n.id)} (id ${n.id})`),
        'області': st.ids.oblasts.map(o => `${nameOf(o.id)} (id ${o.id})`)
      }) : 'ще не визначено',
      ...(st.regionsDiag && !st.ids ? { 'діагностика регіонів': st.regionsDiag } : {}),
      'зараз у місті': !snap.ok ? 'немає даних' : snap.city.active ? `тривога з ${kyivText(toMs(snap.city.since))} (${snap.city.where.map(w => w.name).join(', ')})` : 'тривоги немає',
      'список тривог оновлено': kyivText(st.alertsAt),
      'вебхук ukrainealarm': !cfg.hookOn ? 'вимкнено (ALARM_WEBHOOK=off)' : !cfg.hookBase ? 'чекаємо адресу сервера (з першого запиту сайту)' : st.hook.state === 'ok' ? st.hook.text : st.hook.state === 'error' ? `${st.hook.text} · повторимо о ${kyivText(st.hook.retryAt)}` : 'реєструємо…' + (st.hook.tries ? ` (${st.hook.text})` : ''),
      'вебхук: подій отримано': st.hook.count ? `${st.hook.count} · остання ${kyivText(st.hook.lastAt)}` : 'ще не було',
      'вебхук: події області, району й громади': st.hook.ours.length ? st.hook.ours : 'ще не було',
      'вебхук: останні події по Україні': st.hook.recent.length ? st.hook.recent : 'ще не було',
      ...(st.hook.headers ? { 'вебхук: заголовки запиту': st.hook.headers } : {}),
      'тривоги з вебхука, ще не в списку': st.hookAlerts.size ? [...st.hookAlerts.values()].map(h => `регіон ${h.id} · ${h.type} · тримаємо до ${kyivText(h.until)}`) : 'немає',
      'крок опитування': `один запит раз на ${Math.round(cfg.slotMs * st.slow / 1000)} с${st.slow > 1 ? ' (сповільнено після «забагато запитів»)' : ''}`,
      'push про тривогу (Apps Script)': !cfg.appScriptUrl ? 'не налаштовано' : st.ping.text + (st.ping.busy ? ' · надсилаємо…' : st.ping.due ? ' · чекає повтору' : st.ping.gaveUp ? ' · більше не повторюємо: Apps Script перевірить сам (тригер раз на 5 хв)' : ''),
      'режим': st.mode === 'all' ? 'повний список тривог' : `тривоги громади за ID (повний список API не віддає) до ${kyivText(st.modeUntil)}`,
      'запитів до ukrainealarm за годину': st.requests.filter(t => t > hourAgo).length,
      'остання помилка': st.lastError ? `${kyivText(st.lastError.at)} · ${st.lastError.what}: ${st.lastError.text}` : 'немає',
      'пауза після помилки до': st.pausedUntil > now ? kyivText(st.pausedUntil) : 'немає',
      'працює від': kyivText(st.started)
    };
  }

  // Публічна адреса сервера для вебхука — якщо Railway не дав її змінною, беремо з першого запиту сайту
  const learnBase = (req) => {
    if (cfg.hookBase) return;
    const host = String(req.get('host') || '').toLowerCase();
    if (/^[a-z0-9.-]+\.up\.railway\.app$/.test(host)) cfg.hookBase = 'https://' + host;
  };
  app.get('/api/alarm', (req, res) => { learnBase(req); res.set('Cache-Control', 'no-store'); res.json(snapshot()); });
  const hookOk = (s) => { const a = Buffer.from(String(s || '')), b = Buffer.from(hookSecret); return !!hookSecret && a.length === b.length && crypto.timingSafeEqual(a, b); };
  app.post('/api/alarm/hook/:secret', express.text({ type: () => true, limit: '64kb' }), (req, res) => {
    if (!hookOk(req.params.secret)) return res.status(404).json({ error: 'Не знайдено' });
    res.json({ ok: true }); // відповідаємо одразу, подію розбираємо після
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch (e) { body = {}; } }
    const headerNames = Object.keys(req.headers).filter(h => !/^(host|content-length|connection|accept-encoding|x-forwarded-|x-real-ip|x-railway|cf-|true-client-ip)/.test(h)).sort().join(', ').slice(0, 300);
    for (const ev of (Array.isArray(body) ? body : [body]).slice(0, 50)) { try { hookEvent(ev || {}, headerNames); } catch (e) { console.error('Тривога (вебхук):', e.message); } }
  });
  app.get('/api/alarm-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(statusPage()); });

  if (cfg.key) {
    timer = setTimeout(async () => { await tick(); loop(); }, opts.startDelayMs != null ? opts.startDelayMs : cfg.slotMs);
  } else {
    console.log('Тривога: ALARM_API_KEY не задано — розділ «Повітряна тривога» показує, що дані не налаштовані');
  }

  return {
    snapshot, statusPage, tick, hookEvent, hookSecret,
    stop() { stopped = true; clearTimeout(timer); clearTimeout(pingTimer); },
    _state: st
  };
}

module.exports = { setupAlarm, flattenRegions, kyivDayStart };
