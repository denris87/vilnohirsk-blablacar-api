'use strict';
// === Повітряна тривога для сайту: GET /api/alarm (стан для сайту), GET /api/alarm-status (перевірка роботи) ===
// Дані — api.ukrainealarm.com. Ключ API лише тут, у змінній Railway ALARM_API_KEY: на сайт він не потрапляє,
// і скільки б людей не відкрило сайт, до ukrainealarm ходить тільки цей сервер.
//
// Як працює:
//  • ключ пропускає приблизно ОДИН запит на хвилину (другий раніше — HTTP 429), тож робимо рівно один запит
//    за крок, крок — 65 с (змінна ALARM_SLOT_SEC). Здебільшого це /api/v3/alerts — усі регіони з тривогами;
//    коли він свіжий — по черзі історія (по одному рівню) і раз на добу список регіонів;
//  • тривогу для міста оголошують на рівні області, Кам'янського району або самої Вільногірської громади —
//    стежимо за всіма трьома й пишемо, де саме оголошено;
//  • історію (останні 25 тривог кожного з трьох рівнів, /api/v3/alerts/regionHistory) зводимо в спільні
//    проміжки — раз на 30 хв і за 2 хв після зміни стану міста; початок і відбій тривоги в місті ще й
//    записуємо самі, щойно їх побачили, — «Останні тривоги» не чекають на історію з API;
//  • ID регіонів — з /api/v3/regions за назвами (раз на добу). За потреби їх можна задати вручну змінними
//    ALARM_OBLAST_ID, ALARM_RAION_ID, ALARM_HROMADA_ID.
// Без ключа модуль нічого не запитує, а /api/alarm відповідає { ok: false, configured: false }.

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
    historyMs: opts.historyMs || 30 * 60 * 1000, // історія трьох рівнів
    historyAfterMs: opts.historyAfterMs || 2 * 60 * 1000, // після зміни стану міста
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
    pingTimeoutMs: opts.pingTimeoutMs || 20000,
    pingRetryMs: opts.pingRetryMs || 10 * 60 * 1000,
    now: opts.now || Date.now
  };
  const st = {
    flat: new Map(), ids: null, regionsAt: 0, regionsRetryAt: 0, regionsDiag: null,
    alerts: null, alertsAt: 0, own: [], ownOpen: null,
    // Запасний режим: повний список тривог API раз у раз відхиляє (429) — питаємо тривоги громади за її ID,
    // а сусідів (район, громади поруч, області) — по одному за вільний крок
    mode: 'all', allFails: 0, modeUntil: 0, perRegion: new Map(), rot: 0,
    ping: { due: false, dueAt: 0, gaveUp: false, busy: false, p: null, text: 'ще не було' },
    history: null, historyAt: 0, historyDue: 0, cityActive: null, cityKey: null, calmAt: 0,
    histParts: {}, histQueue: [],
    pausedUntil: 0, lastError: null, requests: [], started: cfg.now(), slow: 1, rateAt: 0
  };
  let timer = null, stopped = false;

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

  // --- Історія: тривоги області, району й громади, зведені в спільні проміжки ---
  // Історію беремо по одному рівню за крок опитування (область → район → громада), а не трьома запитами підряд
  async function loadHistoryLevel(level) {
    const d = await api(`/api/v3/alerts/regionHistory?regionId=${encodeURIComponent(st.ids[level])}`);
    const out = [];
    for (const reg of Array.isArray(d) ? d : [d]) {
      for (const a of Array.isArray(reg && reg.alarms) ? reg.alarms : []) {
        const s = toMs(a.startDate);
        const e = a.isContinue ? null : toMs(a.endDate);
        if (!s || (!a.isContinue && (!e || e < s))) continue;
        out.push({ s, e, type: String(a.alertType || 'UNKNOWN').toUpperCase(), level });
      }
    }
    st.histParts[level] = out;
    st.history = [].concat(st.histParts.oblast || [], st.histParts.raion || [], st.histParts.hromada || []);
  }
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
    // Тривога в місті почалась, скінчилась чи перейшла на інший рівень — згодом оновимо й історію з API
    const c = regionStatus(st.ids.hromada, declared(st.alerts));
    const key = c.where.map(w => w.id + ':' + w.type).sort().join(',');
    const active = c.status === 'alarm';
    if (st.cityKey !== null && key !== st.cityKey) {
      st.historyDue = cfg.now() + cfg.historyAfterMs;
      if (!active) st.calmAt = cfg.now();
    }
    if (st.cityActive !== null && active !== st.cityActive) Object.assign(st.ping, { due: true, dueAt: cfg.now(), gaveUp: false }); // тривога почалась чи скінчилась — push
    // Власний запис: початок — щойно побачили тривогу, відбій — щойно її не стало
    if (active && !st.ownOpen) { st.ownOpen = { s: c.since || cfg.now(), e: null, type: c.types[0] || 'UNKNOWN', level: levelOfId(c.where[0].id) }; st.own.push(st.ownOpen); }
    if (!active && st.ownOpen) { st.ownOpen.e = cfg.now(); st.ownOpen = null; }
    if (st.own.length > 50) st.own.splice(0, st.own.length - 50);
    st.cityKey = key;
    st.cityActive = active;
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
  // Найважливіше — список тривог. Коли він свіжий (щойно отриманий), крок віддаємо історії (по рівню)
  // чи раз на добу — списку регіонів; наступний крок — знову список тривог.
  async function tick() {
    if (stopped || !cfg.key) return;
    const now = cfg.now();
    if (now < st.pausedUntil) return;
    if (!st.ids && cfg.fallback) useFallback();
    if (st.slow > 1 && now - st.rateAt > cfg.slowDecayMs) { st.slow = 1; st.rateAt = now; }
    if (st.ids && !st.histQueue.length && (st.history == null || now - st.historyAt > cfg.historyMs || (st.historyDue && now >= st.historyDue))) {
      st.historyDue = 0;
      st.historyAt = now;
      st.histQueue = ['oblast', 'raion', 'hromada'];
    }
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
      } else if (fresh && st.histQueue.length) {
        what = 'історія';
        await loadHistoryLevel(st.histQueue[0]);
        st.histQueue.shift();
      } else if (fresh && st.mode === 'region') {
        const ids = [...new Set([st.ids.raion, st.ids.oblast].concat(st.ids.near.map(n => n.id), st.ids.oblasts.map(o => o.id)))].filter(id => id !== st.ids.hromada);
        const id = ids[st.rot++ % ids.length];
        st.perRegion.set(id, await api(`/api/v3/alerts/${encodeURIComponent(id)}`));
        st.alerts = [].concat(...[...st.perRegion.values()].map(v => (Array.isArray(v) ? v : [])));
      } else {
        await loadAlerts();
      }
    } catch (e) {
      fail(what, e);
      // «Забагато запитів» на регіонах — повторимо за 2 хв, а не за 10; історію — тим самим рівнем наступного разу
      if (what === 'регіони' && e && e.rate) st.regionsRetryAt = cfg.now() + 2 * 60 * 1000;
      if (what === 'історія' && !(e && (e.rate || e.pause))) st.histQueue.shift();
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
    const dec = declared(st.alerts);
    const levelOf = (id) => (id === st.ids.oblast ? 'oblast' : id === st.ids.raion ? 'raion' : id === st.ids.hromada ? 'hromada' : 'other');
    const c = regionStatus(st.ids.hromada, dec);
    const active = c.status === 'alarm';
    // Історія оновлюється рідше за стан: якщо в ній тривога ще «йде», а в місті вже тихо — закриваємо її
    // моментом, коли побачили відбій. Поточну тривогу, якої в історії ще немає, додаємо з живих даних
    const hist = (st.history || []).concat(st.own)
      .map(p => (!active && p.e == null ? Object.assign({}, p, { e: Math.max(p.s, st.calmAt || st.historyAt) }) : p));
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
      'історію оновлено': kyivText(st.historyAt),
      'крок опитування': `один запит раз на ${Math.round(cfg.slotMs * st.slow / 1000)} с${st.slow > 1 ? ' (сповільнено після «забагато запитів»)' : ''}`,
      'push про тривогу (Apps Script)': !cfg.appScriptUrl ? 'не налаштовано' : st.ping.text + (st.ping.busy ? ' · надсилаємо…' : st.ping.due ? ' · чекає повтору' : st.ping.gaveUp ? ' · більше не повторюємо: Apps Script перевірить сам (тригер раз на 5 хв)' : ''),
      'режим': st.mode === 'all' ? 'повний список тривог' : `тривоги громади за ID (повний список API не віддає) до ${kyivText(st.modeUntil)}`,
      'запитів до ukrainealarm за годину': st.requests.filter(t => t > hourAgo).length,
      'остання помилка': st.lastError ? `${kyivText(st.lastError.at)} · ${st.lastError.what}: ${st.lastError.text}` : 'немає',
      'пауза після помилки до': st.pausedUntil > now ? kyivText(st.pausedUntil) : 'немає',
      'працює від': kyivText(st.started)
    };
  }

  app.get('/api/alarm', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(snapshot()); });
  app.get('/api/alarm-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(statusPage()); });

  if (cfg.key) {
    timer = setTimeout(async () => { await tick(); loop(); }, opts.startDelayMs != null ? opts.startDelayMs : cfg.slotMs);
  } else {
    console.log('Тривога: ALARM_API_KEY не задано — розділ «Повітряна тривога» показує, що дані не налаштовані');
  }

  return {
    snapshot, statusPage, tick,
    stop() { stopped = true; clearTimeout(timer); },
    _state: st
  };
}

module.exports = { setupAlarm, flattenRegions, kyivDayStart };
