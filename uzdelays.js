'use strict';
// === Затримки поїздів через Вільногірськ для сайту: GET /api/uz-delays (дані для вікна), GET /api/uz-delays-status (перевірка) ===
// Джерело — сторінки Укрзалізниці «Що з моїм поїздом?» на uz-vezemo.uz.gov.ua: «Дальні» (/delayform),
// «Регіональні» (/regional-delayform) і «Приміські» (/suburban-delayform). Це звичайний HTML із таблицею,
// тож розбираємо її тут, а сайт отримує короткий JSON лише з потрібними поїздами.
//
// Які поїзди беремо: до Дніпра, з Дніпра або через Дніпро, що йдуть лінією повз Вільногірськ — через П'ятихатки
// й Кам'янське (або із зупинкою у Вільногірську). У скасованих поїздів списку зупинок немає: беремо їх, якщо обидві
// кінцеві на цій лінії (напр. П'ятихатки → Дніпро); дальні скасовані з Дніпром на кінці віддаємо з позначкою
// pathKnown: false — сайт покаже їх, лише якщо номер є в розкладі «Потяги».
//
// Для кожного поїзда — усі його зупинки (план, прогноз, відхилення, де вже проїхав): сайт показує розклад по зупинках.
//
// Як часто: УЗ оновлює таблиці раз на хвилину-кілька хвилин. Поки хтось дивиться (сайт питав /api/uz-delays протягом
// останніх 2 хв), сервер бере одну сторінку кожні 5 с по черзі (кожну — раз на 15 с). Сайт питає наш сервер
// раз на 5 с. Скільки б людей не відкрило вікно, до УЗ ходить тільки цей сервер.
//
// Історія затримки (поле hist у поїзда): коли УЗ змінила затримку і якою вона була. Самі сторінки УЗ часу зміни не
// дають — сервер помічає зміну, порівнюючи свіжу таблицю з попередньою, і записує час оновлення таблиці УЗ. Щоб
// історія була й тоді, коли людина лише відкрила сайт, сторінки з історією (типово — «Приміські») сервер бере й без
// глядачів: раз на хвилину, а коли наших поїздів у таблиці немає (уночі) — раз на 5 хв.
const PAGES = [
  { key: 'long', path: '/delayform', label: 'Дальні' },
  { key: 'regional', path: '/regional-delayform', label: 'Регіональні' },
  { key: 'suburban', path: '/suburban-delayform', label: 'Приміські' }
];

const ENT = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', rsquo: '’', lsquo: '‘', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
    return Object.prototype.hasOwnProperty.call(ENT, e.toLowerCase()) ? ENT[e.toLowerCase()] : m;
  });
}
const text = (html) => decode(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[’ʼ`‘´]/g, "'").replace(/\s+/g, ' ').trim();
const dash = (s) => (s && s !== '—' && s !== '-' ? s : null);
// «КАМ'ЯНСЬКЕ-ПАС.» → «Кам'янське-Пас.»
const title = (s) => String(s || '').toLowerCase().replace(/(^|[\s\-(])(\S)/g, (m, a, b) => a + b.toUpperCase());

const ST = {
  dnipro: /^дніпро(?:[-\s.]|$)/,
  pyat: /^п'ятихатки/,
  kam: /^кам'янське/,
  vil: /^вільногірськ/,
  verkh: /^верхньодніпровськ/
};
const onLine = (n) => ST.dnipro.test(n) || ST.pyat.test(n) || ST.kam.test(n) || ST.vil.test(n) || ST.verkh.test(n);

// «+2:00» → 120, «-0:05» → -5, інше → null
function delayMin(s) {
  const m = /^([+\-−])?\s*(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const v = +m[2] * 60 + +m[3];
  return m[1] === '-' || m[1] === '−' ? -v : v;
}

// Історія затримки: останні зміни кожного поїзда. Поїзд зник із таблиці на 3 год — забуваємо (наступного дня той
// самий номер — уже інший рейс). Між двома таблицями, де бачили поїзд, понад 3 хв (збій, тиша) — точного часу зміни
// не знаємо: пишемо, між якими оновленнями УЗ вона сталася.
const HIST_MAX = 6;
const HIST_FORGET_MS = 3 * 3600 * 1000;
const HIST_GAP_MS = 3 * 60 * 1000;
// «07 грудня 19:57» → «19:57»
const hmOf = (s) => { const m = /(\d{1,2}):(\d{2})\s*$/.exec(String(s || '')); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };
const kyivHm = (ms) => {
  try { return new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms)); }
  catch (e) { return null; }
};

// Сторінка uz-vezemo → { updated: '06 грудня 17:04', rows: [усі поїзди таблиці з їхніми зупинками] }
function parseDelayPage(html) {
  html = String(html || '');
  const um = /supply-main-last-update"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  const updated = um ? text(um[1]) : null;
  const a = html.indexOf('<table class="supply-table');
  if (a < 0) return { updated, rows: null }; // таблиці немає — сторінка інша (помилка, заглушка)
  const b = html.indexOf('</table>', a);
  const table = html.slice(a, b < 0 ? html.length : b);
  const rows = [];
  let cur = null;
  const trRe = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(table))) {
    const cm = /class="([^"]*)"/.exec(m[1]);
    const cls = cm ? cm[1] : '';
    const tds = [];
    const tdRe = /<td\b([^>]*)>([\s\S]*?)<\/td>/g;
    let t;
    while ((t = tdRe.exec(m[2]))) tds.push(t[2]);
    if (/\bdelay-row__detail\b/.test(cls)) {
      if (!cur || !/--stop\b/.test(cls) || tds.length < 5) continue;
      cur.stops.push({
        name: text(tds[1]), dev: dash(text(tds[2])), fc: dash(text(tds[3])), sched: dash(text(tds[4])),
        passed: /--passed\b/.test(cls), here: /--last-passed\b/.test(cls)
      });
    } else if (/\bdelay-row\b/.test(cls) && tds.length >= 6) {
      const num = /js-delay-train-number[^>]*>([\s\S]*?)<\/div>/.exec(tds[0]);
      const date = /supply-table-departure-date[^>]*>([\s\S]*?)<\/div>/.exec(tds[0]);
      const from = /supply-table-connections__from[^>]*>([\s\S]*?)<\/div>/.exec(tds[1]);
      const to = /supply-table-connections__to[^>]*>([\s\S]*?)<\/div>/.exec(tds[1]);
      cur = {
        number: text(num ? num[1] : tds[0]).slice(0, 20),
        date: date ? text(date[1]).slice(0, 10) : null,
        from: (from ? text(from[1]) : text(tds[1]).split('→')[0]).replace(/\s*→\s*$/, '').trim().slice(0, 60),
        to: (to ? text(to[1]) : text(tds[1]).split('→')[1] || '').trim().slice(0, 60),
        delay: dash(text(tds[2])),
        fc: dash(text(tds[3])), sched: dash(text(tds[4])),
        status: dash(text(tds[5])),
        reliability: tds[6] != null ? dash(text(tds[6])) : null,
        reason: tds[7] != null ? dash(text(tds[7])) : null,
        stops: []
      };
      rows.push(cur);
    }
  }
  return { updated, rows };
}

// Поїзд таблиці → запис для сайту або null (не наша лінія)
function pickTrain(r, kind) {
  const from = norm(r.from), to = norm(r.to);
  const names = r.stops.map(s => norm(s.name)).concat([from, to]);
  const has = (re) => names.some(n => re.test(n));
  const cancelled = /скасован/i.test(r.status || '');
  let pathKnown = true;
  if (r.stops.length) {
    if (!(has(ST.dnipro) && (has(ST.vil) || (has(ST.pyat) && has(ST.kam))))) return null;
  } else {
    const dn = ST.dnipro.test(from) || ST.dnipro.test(to);
    if (!dn) return null;
    const other = ST.dnipro.test(from) ? to : from;
    if (!(onLine(other) && !ST.dnipro.test(other))) {
      // Дальній без маршруту — сайт звірить номер із розкладом «Потяги»; приміські й регіональні туди не потрапляють
      if (kind !== 'long') return null;
      pathKnown = false;
    }
  }
  const line = r.stops.filter(s => onLine(norm(s.name))).map(s => ({ name: title(s.name), dev: s.dev, fc: s.fc, sched: s.sched, passed: s.passed }));
  const v = r.stops.find(s => ST.vil.test(norm(s.name)));
  return {
    kind, number: r.number, date: r.date, from: r.from, to: r.to,
    dir: ST.dnipro.test(to) ? 'to' : ST.dnipro.test(from) ? 'from' : 'via',
    delay: r.delay, delayMin: delayMin(r.delay),
    fc: r.fc, sched: r.sched, status: r.status, cancelled,
    reliability: r.reliability, reason: r.reason,
    pathKnown, line,
    vil: v ? { dev: v.dev, fc: v.fc, sched: v.sched, passed: v.passed } : null,
    // Усі зупинки — для розкладу по зупинках на сайті: відхилення, прогноз, план; passed — уже проїхав,
    // here — остання пройдена (поїзд зараз між нею й наступною), our — станція нашої лінії. Порожні поля не пишемо
    stops: r.stops.map(s => {
      const o = { name: title(s.name) };
      if (s.dev) o.dev = s.dev;
      if (s.fc) o.fc = s.fc;
      if (s.sched) o.sched = s.sched;
      if (s.passed) o.passed = true;
      if (s.here) o.here = true;
      if (onLine(norm(s.name))) o.our = true;
      return o;
    })
  };
}

function setupUzDelays(app, opts = {}) {
  const env = opts.env || process.env;
  const cfg = {
    base: String(opts.base || env.UZD_BASE || 'https://uz-vezemo.uz.gov.ua').replace(/\/+$/, ''),
    stepMs: opts.stepMs || (+env.UZD_STEP_SEC > 0 ? +env.UZD_STEP_SEC * 1000 : 5000),
    idleMs: opts.idleMs || 2 * 60 * 1000,      // ніхто не дивиться 2 хв — далі беремо лише сторінки з історією, рідко
    timeoutMs: opts.timeoutMs || 20000,
    staleMs: opts.staleMs || 5 * 60 * 1000,    // сторінку не вдається оновити довше — дані позначаємо застарілими
    // Без глядачів — лише сторінки з історією затримки: раз на bgMs (UZD_BG_SEC, 0 — не брати), без наших поїздів — раз на bgIdleMs
    bgPages: String(opts.bgPages != null ? opts.bgPages : env.UZD_BG_PAGES != null ? env.UZD_BG_PAGES : 'suburban').split(',').map(s => s.trim()).filter(Boolean),
    bgMs: opts.bgMs != null ? opts.bgMs : env.UZD_BG_SEC != null && env.UZD_BG_SEC !== '' && +env.UZD_BG_SEC >= 0 ? +env.UZD_BG_SEC * 1000 : 60 * 1000,
    bgIdleMs: opts.bgIdleMs || 5 * 60 * 1000,
    on: opts.on !== false && env.UZD_OFF !== '1',
    now: opts.now || Date.now
  };
  const st = { idx: 0, lastClientAt: 0, busy: new Set(), requests: [], started: cfg.now(), pages: {}, hist: new Map() };
  PAGES.forEach(p => { st.pages[p.key] = { at: 0, tryAt: 0, nextAt: 0, fails: 0, error: null, updated: null, total: 0, trains: [] }; });
  let timer = null, stopped = false;

  // Історія затримки поїздів сторінки (лише сторінок із bgPages — їх беремо й без глядачів, тож дірок майже немає).
  // Запис: t — час оновлення таблиці УЗ, де вперше побачили ці значення; d — затримка поїзда (як у таблиці),
  // v — відхилення у Вільногірську (немає зупинки — null); s: 1 — перший запис (відтоді бачимо поїзд, це не зміна);
  // g — зміна сталася десь між оновленням УЗ g і t (поїзд довше не бачили). Додаємо запис, лише коли d чи v змінились.
  function track(p, trains, updated) {
    if (!cfg.bgPages.includes(p.key)) return;
    const now = cfg.now(), t0 = hmOf(updated) || kyivHm(now) || '';
    for (const t of trains) {
      const key = `${p.key}|${t.number}|${t.date || ''}|${t.from}|${t.to}`;
      const d = t.delayMin, v = t.vil ? delayMin(t.vil.dev) : null;
      const np = t.stops.filter(s => s.passed).length;
      let h = st.hist.get(key);
      // Той самий номер, але новий рейс: давно не бачили або пройдених зупинок поменшало
      if (h && (now - h.seenAt > HIST_FORGET_MS || np < h.np)) h = null;
      if (!h) {
        h = { log: [{ t: t0, d, v, s: 1 }] };
        st.hist.set(key, h);
      } else {
        const last = h.log[h.log.length - 1];
        if (last.d !== d || last.v !== v) {
          const e = { t: t0, d, v };
          if (now - h.seenAt > HIST_GAP_MS && h.seenT && h.seenT !== t0) e.g = h.seenT;
          h.log.push(e);
          if (h.log.length > HIST_MAX) h.log.splice(0, h.log.length - HIST_MAX);
        }
      }
      h.seenAt = now; h.seenT = t0; h.np = np;
      t.hist = h.log.map(e => Object.assign({}, e));
    }
    for (const [k, h] of st.hist) if (now - h.seenAt > HIST_FORGET_MS) st.hist.delete(k);
  }

  async function loadPage(p) {
    const ps = st.pages[p.key];
    if (st.busy.has(p.key)) return;
    st.busy.add(p.key);
    ps.tryAt = cfg.now();
    st.requests.push(ps.tryAt);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    try {
      const r = await fetch(cfg.base + p.path, {
        signal: ctrl.signal, redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; delays-reader/1.0)', 'Accept': 'text/html', 'Accept-Language': 'uk' }
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const page = parseDelayPage(await r.text());
      if (!page.rows) throw new Error('на сторінці немає таблиці затримок');
      const trains = page.rows.map(row => pickTrain(row, p.key)).filter(Boolean);
      track(p, trains, page.updated);
      Object.assign(ps, { at: cfg.now(), fails: 0, error: null, nextAt: 0, updated: page.updated, total: page.rows.length, trains });
    } catch (e) {
      ps.fails++;
      ps.error = e && e.name === 'AbortError' ? `немає відповіді ${Math.round(cfg.timeoutMs / 1000)} с` : String(e && e.message || e).slice(0, 120);
      ps.nextAt = cfg.now() + Math.min(5 * 60 * 1000, 30000 * 2 ** Math.min(ps.fails - 1, 4)); // 30 с, 1 хв, 2 хв… до 5 хв
      console.error(`Затримки УЗ (${p.label}):`, ps.error);
    } finally {
      clearTimeout(t);
      st.busy.delete(p.key);
    }
  }

  const watching = () => cfg.now() - st.lastClientAt <= cfg.idleMs;
  // Як часто брати сторінку з історією без глядачів: є наші поїзди — раз на bgMs, немає — раз на bgIdleMs
  const bgEvery = (p) => (st.pages[p.key].trains.length ? cfg.bgMs : Math.max(cfg.bgMs, cfg.bgIdleMs));
  // Крок: поки дивляться — одна сторінка по черзі (пропускаємо ту, що після збою чекає паузи);
  // ніхто не дивиться — лише сторінки з історією затримки, рідко
  async function tick() {
    if (stopped || !cfg.on) return;
    const now = cfg.now();
    if (watching()) {
      for (let i = 0; i < PAGES.length; i++) {
        const p = PAGES[st.idx++ % PAGES.length];
        if (now >= st.pages[p.key].nextAt) { await loadPage(p); return; }
      }
      return;
    }
    if (!(cfg.bgMs > 0)) return;
    for (const p of PAGES) {
      const ps = st.pages[p.key];
      if (cfg.bgPages.includes(p.key) && now >= ps.nextAt && now - ps.tryAt >= bgEvery(p)) { await loadPage(p); return; }
    }
  }
  function loop() {
    if (stopped) return;
    timer = setTimeout(async () => { try { await tick(); } catch (e) {} loop(); }, cfg.stepMs);
  }
  // Перший запит після тиші — одразу всі три сторінки паралельно (сайт за 5 с спитає знову й отримає свіже)
  function wake() {
    const was = watching();
    st.lastClientAt = cfg.now();
    if (was || !cfg.on) return null;
    const now = cfg.now();
    return Promise.all(PAGES.filter(p => now >= st.pages[p.key].nextAt && now - st.pages[p.key].at > cfg.stepMs).map(loadPage));
  }

  function snapshot() {
    const now = cfg.now();
    const pages = {};
    let any = false, fresh = true;
    const trains = [];
    PAGES.forEach(p => {
      const ps = st.pages[p.key];
      pages[p.key] = { ok: !!ps.at && !ps.error, at: ps.at || null, updated: ps.updated, error: ps.error };
      if (ps.at) { any = true; trains.push(...ps.trains); }
      if (!ps.at || now - ps.at > cfg.staleMs) fresh = false;
    });
    trains.sort((x, y) => (y.cancelled - x.cancelled) || ((y.delayMin || 0) - (x.delayMin || 0)));
    if (!cfg.on) return { ok: false, off: true, serverTime: new Date(now).toISOString() };
    if (!any) return { ok: false, error: 'starting', serverTime: new Date(now).toISOString(), pages };
    return { ok: true, fresh, serverTime: new Date(now).toISOString(), pages, trains };
  }

  const kyiv = (ms) => {
    if (!ms) return 'ще не було';
    try { return new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(ms)).replace(',', ''); }
    catch (e) { return new Date(ms).toISOString(); }
  };
  function statusPage() {
    const now = cfg.now();
    st.requests = st.requests.filter(x => now - x < 3600 * 1000);
    const bg = PAGES.filter(p => cfg.bgPages.includes(p.key));
    const quiet = cfg.bgMs > 0 && bg.length
      ? `ніхто не дивиться — ${bg.map(p => `«${p.label}»`).join(', ')} беремо для історії затримок: ${bg.map(p => `раз на ${Math.round(bgEvery(p) / 1000)} с`).join(', ')}`
      : 'ніхто не дивиться — до УЗ не ходимо';
    const out = {
      'джерело': cfg.base,
      'стан': !cfg.on ? 'вимкнено (UZD_OFF=1)' : watching() ? `оновлюємо: одна сторінка кожні ${Math.round(cfg.stepMs / 1000)} с` : quiet,
      'останній запит сайту': kyiv(st.lastClientAt),
      'запитів до УЗ за годину': st.requests.length
    };
    // Затримка для людей: 88 → «+1:28», -5 → «-0:05», немає → «—»
    const fmt = (m) => (m == null ? '—' : `${m < 0 ? '-' : '+'}${Math.floor(Math.abs(m) / 60)}:${String(Math.abs(m) % 60).padStart(2, '0')}`);
    const histText = (h) => h.map(e => `${e.g ? e.g + '…' : ''}${e.t} ${fmt(e.d)}${e.v != null && e.v !== e.d ? ` (Вільногірськ ${fmt(e.v)})` : ''}${e.s ? ' — почали стежити' : ''}`).join(' → ');
    PAGES.forEach(p => {
      const ps = st.pages[p.key];
      out[`${p.label}: перевірено`] = ps.at ? `${kyiv(ps.at)} · УЗ оновила: ${ps.updated || '?'} · поїздів у таблиці ${ps.total}, на нашій лінії ${ps.trains.length}` : 'ще не було';
      if (ps.error) out[`${p.label}: помилка`] = `${ps.error} (спроба ${kyiv(ps.tryAt)}, наступна не раніше ${kyiv(ps.nextAt)})`;
      if (ps.trains.length) out[`${p.label}: поїзди`] = ps.trains.map(t => `${t.number} ${t.from} → ${t.to} · ${t.cancelled ? 'скасовано' : t.delay || 'без затримки'}${t.vil ? ' · Вільногірськ ' + (t.vil.fc || '?') : ''}${t.pathKnown ? '' : ' · маршрут невідомий'}${t.hist ? ' · історія: ' + histText(t.hist) : ''}`);
    });
    out['працює від'] = kyiv(st.started);
    return out;
  }

  app.get('/api/uz-delays', async (req, res) => {
    const p = wake();
    // Перший запит після тиші: дальні й регіональні давно не брали — у пам'яті можуть бути поїзди, яких на сторінці
    // УЗ уже немає. Чекаємо свіжих сторінок, але не довше 6 с (сайт чекає відповідь 8 с): поїзд, що зник у УЗ,
    // не має й на мить з'явитися на сайті
    if (p) await Promise.race([p, new Promise(r => setTimeout(r, 6000))]);
    res.set('Cache-Control', 'no-store');
    res.json(snapshot());
  });
  app.get('/api/uz-delays-status', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(statusPage()); });

  if (cfg.on && opts.autoStart !== false) loop();
  return { snapshot, statusPage, tick, wake, stop() { stopped = true; clearTimeout(timer); }, _state: st };
}

module.exports = { setupUzDelays, parseDelayPage, pickTrain, delayMin };
