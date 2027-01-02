// Расчёты дашборда в браузере по расшифрованным данным (вариант GitHub Pages).
// Отвечает на те же запросы, что и API сервера (dashboard/src/server.js), и использует
// те же модули: фильтры, бюджет, ряды графика (js/core — копии dashboard/src).
import { computePacing } from './core/budget.js';
import { addDays, addMonths, minutesSinceMidnight, monthEnd, todayInTz, TZ } from './core/dates.js';
import {
  BadRequest, BRANDS, parseBrand, parseFilters, parseGranularity, parseMonth, parsePlatforms, PLATFORMS,
} from './core/filters.js';
import { bucketize, bucketOf } from './core/series.js';

export const MAX_RANGE_DAYS = 1100;
export const REFRESH_SECONDS = 600;
export const CAMPAIGN_LIMIT = 2000;
export const PRODUCT_LIMIT = 5000;
export const PLACEMENT_LIMIT = 5000;
const SHOP_SUMS = ['total_sales', 'orders', 'gross_sales', 'discounts', 'returns', 'quantity_ordered', 'quantity_returned',
  'new_customers', 'sessions', 'sessions_that_completed_checkout'];
const SUMS = ['spend', 'revenue', 'conversions', 'impressions', 'clicks'];
// Подсказки команды агентов: сколько дней подсказка видна на странице (решение команды 24.11.2026).
// Наблюдение — 3 дня; проблема данных — 7; гипотеза и действие — до даты «Проверить», но не больше 14.
// Своя дата «Show until» (колонка U) — не дальше AGENT_MAX_DAYS. Отклонённые владельцем не показываются.
const AGENT_LIFETIME = { observation: 3, data: 7, hypothesis: 14, action: 14 };
const AGENT_MAX_DAYS = 30;
const emptySums = () => Object.fromEntries(SUMS.map((k) => [k, 0]));

// Последний плановый запуск обновления (cron-job.org): каждый день, каждый час 7:00–23:00 по Кишинёву
// и в 0:15 — закрытие прошедших суток (crontab «15 0,7-23 * * *»).
export const SCHEDULE_HOURS = [0, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23];
export function lastScheduledRun(now) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
  // Запуск может задержаться: слот считается пропущенным, если прошло больше 45 минут.
  let t = Math.floor((now.getTime() - 45 * 60_000) / 3_600_000) * 3_600_000;
  for (let i = 0; i < 24 * 8; i++, t -= 3_600_000) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    if (SCHEDULE_HOURS.includes(Number(p.hour))) return new Date(t);
  }
  return null;
}

const LABELS = {
  meta: 'Meta', google: 'Google', admixer: 'Admixer', budget: 'Budget', nbm: 'NBM rates', omnisend: 'Omnisend', ga4: 'GA4',
  meta_placement: 'Meta placements', meta_device: 'Meta devices', google_device: 'Google devices', google_age: 'Google age',
  admixer_placements: 'Admixer placements', admixer_creatives: 'Admixer creatives', shopify: 'Shopify', shopify_customers: 'Shopify customers', gsc: 'Search Console', dataedge: 'Data Edge', dataedge_sheet: 'Data Edge campaigns', gbp: 'Google Maps', onesignal: 'OneSignal', ahrefs: 'Ahrefs', agent: 'Team insights', meta_optimization: 'Meta optimization goals',
  meta_adset: 'Meta ad sets', google_adgroup: 'Google ad groups', meta_reach: 'Meta reach',
  meta_age: 'Meta age', meta_gender: 'Meta gender', meta_region: 'Meta regions', meta_quality: 'Meta ad quality', meta_video: 'Meta video', meta_ads: 'Meta ads (7 days)', google_search: 'Google search terms and impression share', google_conversions: 'Google conversion actions', meta_emq: 'Meta event match quality', meta_budgets: 'Meta campaign budgets', google_budgets: 'Google Ads campaign budgets', ga4_kpi: 'GA4 monthly KPI', google_kpi: 'Google Ads monthly KPI',
};

// Диагностика конверсий Google Ads: досчитанные дни — старше CONV_LAG_DAYS (покупки приходят через 4–5 дней);
// «последние» — 7 досчитанных дней, база — 28 досчитанных дней перед ними (в среднем за неделю).
const CONV_LAG_DAYS = 5;
const CONV_MIN_WEEKLY = 5; // меньше конверсий в неделю — без выводов о падении
const CONV_DROP = 0.6; // последние 7 дней ниже 60 % средней недели базы — «падение»

// Выгорание креативов Meta (окно 7 дней): частота от 3 и падение CTR по ссылке на 25 % к прошлой неделе; частота от 4 — высокая.
const FATIGUE_FREQ = 3;
const FATIGUE_CTR_DROP = 0.25;
const FATIGUE_MIN_IMPRESSIONS = 2000;
const HIGH_FREQ_7D = 4;

export function sourceStates(sources, now) {
  const slot = lastScheduledRun(now);
  return sources.map((s) => {
    const lastOkAt = s.last_ok_at ? new Date(s.last_ok_at) : null;
    let state;
    if (!s.last_run_at) state = 'never';
    else if (s.last_status === 'error') state = 'error';
    else if (s.last_status === 'backlog') state = 'stale';
    else if (!lastOkAt || (slot && lastOkAt < new Date(slot.getTime() - 10 * 60_000))) state = 'stale';
    else state = 'ok';
    return { source: s.source, label: LABELS[s.source] ?? s.source, state, lastOkAt: s.last_ok_at ?? null, lastRunAt: s.last_run_at ?? null };
  });
}

// Линейка кампании: название без месяца и года. Кампании пересоздаются каждый месяц («Octombrie 2026 | Sales | Lunare NPH»,
// «Noiembrie 2026 | Sales | Lunare NPH»), и по самим кампаниям периоды через границу месяца не сравнить.
// Убираются: месяц рядом с годом (в любом порядке), сегменты из одного месяца или одного года; месяц внутри текста
// без года остаётся («Black Friday» и т. п. не трогаются). Румынский, русский и английский.
const MONTHS = 'ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie'
  + '|январь|февраль|март|апрель|май|июнь|июль|август|сентябрь|октябрь|ноябрь|декабрь'
  + '|января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря'
  + '|january|february|march|april|may|june|july|august|september|october|november|december';
const B = '(?<![\\p{L}\\p{N}])';
const E_ = '(?![\\p{L}\\p{N}])';
const MONTH_YEAR = new RegExp(`${B}(?:(?:${MONTHS})[\\s._/-]*20\\d\\d|20\\d\\d[\\s._/-]*(?:${MONTHS}))${E_}`, 'giu');
const ONLY_DATE = new RegExp(`^(?:(?:${MONTHS})|20\\d\\d)$`, 'iu');
export function campaignFamily(name) {
  const segments = String(name ?? '').split('|')
    .map((s) => s.replace(MONTH_YEAR, ' ').replace(/\s{2,}/g, ' ').trim().replace(/^[\s._/-]+|[\s._/-]+$/g, ''))
    .filter((s) => s && !ONLY_DATE.test(s));
  const family = segments.join(' | ');
  return family || String(name ?? '');
}

export function createEngine(payload, { now = () => new Date() } = {}) {
  const { days, rows: R } = payload;
  const campaigns = payload.campaigns.map(([platform, account_id, campaign_id, name, brand, goal, optimization]) => ({ platform, account_id, campaign_id, name, brand, goal: goal ?? 'other', optimization: optimization ?? null }));
  const missing = new Set(payload.missingFx);
  const n = R.d.length;
  // Первая строка каждого дня (строки упорядочены по дню).
  const firstRow = new Int32Array(days.length + 1).fill(n);
  for (let i = n - 1; i >= 0; i--) firstRow[R.d[i]] = i;
  for (let d = days.length - 1; d >= 0; d--) if (firstRow[d] > firstRow[d + 1]) firstRow[d] = firstRow[d + 1];

  const lowerDay = (iso) => {
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid] < iso) lo = mid + 1; else hi = mid;
    }
    return lo;
  };

  // Обход строк периода с учётом платформ и бренда.
  function each(f, fn) {
    const platforms = new Set(f.platforms);
    const start = firstRow[lowerDay(f.from)];
    const end = firstRow[lowerDay(addDays(f.to, 1))];
    for (let i = start; i < end; i++) {
      const c = campaigns[R.c[i]];
      if (!platforms.has(c.platform) || (f.brand && c.brand !== f.brand)) continue;
      fn(i, c);
    }
  }

  const add = (acc, i) => {
    acc.spend += R.s[i];
    acc.revenue += R.r[i];
    acc.conversions += R.v[i];
    acc.impressions += R.i[i];
    acc.clicks += R.k[i];
  };

  // Расход в валютах аккаунтов (без пересчёта в MDL) — для сверки с кабинетами платформ.
  // В данных, собранных до появления R.u / R.o, сумм по валютам нет.
  const currencies = payload.currencies ?? [];
  const hasNative = Array.isArray(R.u) && Array.isArray(R.o);
  const addNative = (acc, i) => {
    const cur = currencies[R.u[i]];
    if (cur) acc[cur] = (acc[cur] ?? 0) + R.o[i];
  };

  function totals(f) {
    const byPlatform = Object.fromEntries(f.platforms.map((p) => [p, emptySums()]));
    const total = emptySums();
    const native = hasNative ? { total: {}, byPlatform: Object.fromEntries(f.platforms.map((p) => [p, {}])) } : null;
    let missingFx = 0;
    each(f, (i, c) => {
      add(byPlatform[c.platform], i);
      add(total, i);
      if (native) {
        addNative(native.total, i);
        addNative(native.byPlatform[c.platform], i);
      }
      if (missing.has(i)) missingFx++;
    });
    return { total, byPlatform, missingFx, native };
  }

  function daily(f) {
    const acc = new Map();
    each(f, (i, c) => {
      const k = `${days[R.d[i]]}|${c.platform}`;
      let a = acc.get(k);
      if (!a) acc.set(k, (a = { date: days[R.d[i]], platform: c.platform, ...emptySums() }));
      add(a, i);
    });
    return [...acc.values()];
  }

  // Кампании за период; spark — расход по отрезкам периода (не больше SPARK_POINTS точек) для мини-графика.
  const SPARK_POINTS = 40;
  function campaignRows(f) {
    const acc = new Map();
    const t0 = Date.parse(`${f.from}T00:00:00Z`);
    const span = Math.round((Date.parse(`${f.to}T00:00:00Z`) - t0) / 86_400_000) + 1;
    const step = Math.max(1, Math.ceil(span / SPARK_POINTS));
    const points = Math.ceil(span / step);
    each(f, (i, c) => {
      let a = acc.get(R.c[i]);
      if (!a) acc.set(R.c[i], (a = { ...c, ...emptySums(), spark: new Array(points).fill(0) }));
      add(a, i);
      const k = Math.floor((Date.parse(`${days[R.d[i]]}T00:00:00Z`) - t0) / 86_400_000 / step);
      if (k >= 0 && k < points) a.spark[k] += R.s[i];
    });
    for (const a of acc.values()) a.spark = a.spark.map((v) => Math.round(v * 100) / 100);
    return [...acc.values()].sort((a, b) => b.spend - a.spend || String(a.name).localeCompare(String(b.name)));
  }

  // Разбивки (площадка и устройство Meta, устройство и возраст Google Ads): суммы по значениям
  // за период с учётом бренда. Строки данных — суммы по дню × бренду × значению.
  const BREAKDOWN_PLATFORMS = {
    publisher_platform: 'meta', device_platform: 'meta', age: 'meta', gender: 'meta', region: 'meta', device: 'google', age_range: 'google',
  };
  const BD_SUMS = ['spend', 'revenue', 'conversions', 'impressions', 'clicks', 'clicksAll'];
  const BD_COLS = { spend: 's', revenue: 'r', conversions: 'v', impressions: 'i', clicks: 'k', clicksAll: 'a' };
  function breakdownTotals(bd, from, to, brand) {
    const sums = bd.values.map(() => Object.fromEntries(BD_SUMS.map((k) => [k, 0])));
    const B = bd.rows;
    for (let i = 0; i < B.d.length; i++) {
      const day = bd.days[B.d[i]];
      if (day < from || day > to) continue;
      if (brand && bd.brands[B.b[i]] !== brand) continue;
      const acc = sums[B.x[i]];
      for (const k of BD_SUMS) acc[k] += B[BD_COLS[k]]?.[i] ?? 0;
    }
    return sums;
  }

  function plans(month, platforms, brand) {
    const out = {};
    for (const [m, platform, b, amount] of payload.budget) {
      if (m === month && platforms.includes(platform) && (!brand || b === brand)) out[platform] = (out[platform] ?? 0) + amount;
    }
    return out;
  }

  // ---------- Shopify ----------
  const sh = payload.shopify ?? null;

  // Суммы показателей магазина по дням периода (и по шагу графика, если bucket задан).
  function shopEach(from, to, fn) {
    if (!sh) return;
    for (let i = 0; i < sh.days.length; i++) {
      const d = sh.days[i];
      if (d >= from && d <= to) fn(i, d);
    }
  }
  const emptyShop = () => Object.fromEntries(SHOP_SUMS.map((k) => [k, 0]));
  function shopTotals(from, to) {
    const acc = emptyShop();
    shopEach(from, to, (i) => { for (const k of SHOP_SUMS) acc[k] += sh.daily[k]?.[i] ?? 0; });
    return acc;
  }
  function shopReferrer(from, to) {
    const acc = new Map();
    if (!sh) return acc;
    const R = sh.referrer.rows;
    for (let i = 0; i < R.d.length; i++) {
      const d = sh.days[R.d[i]];
      if (d < from || d > to) continue;
      const source = sh.referrer.sources[R.x[i]];
      const a = acc.get(source) ?? { sales: 0, orders: 0 };
      a.sales += R.s[i];
      a.orders += R.o[i];
      acc.set(source, a);
    }
    return acc;
  }
  // Товары: по дням, если период целиком в окне дневных данных; иначе — суммы по целым месяцам,
  // которые пересекаются с периодом.
  function shopProducts(from, to) {
    const P = sh.products;
    const dailyFrom = P.daily.keys[0];
    const useDaily = dailyFrom && from >= dailyFrom;
    const part = useDaily ? P.daily : P.monthly;
    const inRange = useDaily ? (k) => k >= from && k <= to : (k) => k >= from.slice(0, 7) && k <= to.slice(0, 7);
    const keys = part.keys.map(inRange);
    const acc = new Map();
    const R = part.rows;
    for (let i = 0; i < R.k.length; i++) {
      if (!keys[R.k[i]]) continue;
      const a = acc.get(R.p[i]) ?? { title: P.titles[R.p[i]], orders: 0, quantity: 0, sales: 0 };
      a.orders += R.o[i];
      a.quantity += R.q[i];
      a.sales += R.s[i];
      acc.set(R.p[i], a);
    }
    const months = useDaily ? null : part.keys.filter(inRange);
    return { mode: useDaily ? 'daily' : 'monthly', months: months && months.length ? [months[0], months.at(-1)] : null, dailyFrom, rows: [...acc.values()] };
  }

  // ---------- Площадки Admixer ----------
  const pl = payload.placements ?? null;

  // Профили по сайтам: по дням, если период целиком в окне дневных данных; иначе — суммы
  // по целым месяцам, которые пересекаются с периодом (как товары Shopify).
  const cr = payload.creatives ?? null;
  // Бренды-партнёры (config/partner-brands.txt): у профиля площадок и креатива — четвёртое поле.
  // partner: '' — все, '-' — без бренда-партнёра, иначе — название бренда.
  const PARTNER_NONE = '-';
  const partnerList = payload.partnerBrands ?? [];
  const partnerOk = (prof, partner) => !partner || (partner === PARTNER_NONE ? !prof[3] : prof[3] === partner);
  // Meta и Google Ads: суммы по дню × кампании × бренду-партнёру (по группам объявлений).
  const pa = payload.partnerAds ?? null;
  function parsePartner(params) {
    const raw = String(params.get('partner') ?? '');
    if (!raw) return '';
    if (raw !== PARTNER_NONE && !partnerList.includes(raw)) throw new BadRequest('Unknown partner brand');
    if (!cr && !pa) throw new BadRequest('No data for partner brands');
    return raw;
  }
  // Бренды-партнёры платформы, у которых есть данные, и есть ли данные без бренда.
  function partnersOf(platform) {
    const seen = new Set();
    let none = false;
    if (platform === 'admixer') {
      for (const p of cr?.profiles ?? []) if (p[3]) seen.add(p[3]); else none = true;
    } else if (pa?.platforms.includes(platform)) {
      for (let i = 0; i < pa.rows.p.length; i++) {
        if (campaigns[pa.rows.c[i]].platform !== platform) continue;
        if (pa.rows.p[i] < 0) none = true; else seen.add(partnerList[pa.rows.p[i]]);
      }
    }
    return { brands: partnerList.filter((b) => seen.has(b)), none: none && seen.size > 0 };
  }
  function placements(from, to, brand, ds = pl, partner = '') {
    const pl = ds;
    const dailyFrom = pl.daily.keys[0];
    const useDaily = dailyFrom && from >= dailyFrom;
    const part = useDaily ? pl.daily : pl.monthly;
    const inRange = useDaily ? (k) => k >= from && k <= to : (k) => k >= from.slice(0, 7) && k <= to.slice(0, 7);
    const keys = part.keys.map(inRange);
    const acc = new Map();
    const R = part.rows;
    for (let i = 0; i < R.k.length; i++) {
      if (!keys[R.k[i]]) continue;
      const prof = pl.profiles[R.p[i]];
      const [profile, b, campaign] = prof;
      if ((brand && b !== brand) || !partnerOk(prof, partner)) continue;
      const key = R.p[i] * 1e6 + R.x[i];
      const a = acc.get(key) ?? {
        domain: pl.domains[R.x[i]], profile, campaign, brand: b, partner: prof[3] ?? '', impressions: 0, clicks: 0, spend: 0, spendNative: 0, viewable: 0,
      };
      a.impressions += R.i[i];
      a.clicks += R.c[i];
      a.spend += R.s[i];
      a.spendNative += R.o[i];
      a.viewable += R.w[i];
      acc.set(key, a);
    }
    const months = useDaily ? null : part.keys.filter(inRange);
    return {
      mode: useDaily ? 'daily' : 'monthly', months: months && months.length ? [months[0], months.at(-1)] : null,
      dailyFrom, dataFrom: pl.monthly.keys[0] ?? null, currency: pl.currency, rows: [...acc.values()],
    };
  }

  // Вкладка Admixer с брендом-партнёром: показатели, графики и кампании — из статистики креативов по дням
  // (сумма креативов бренда по кампании креатива). Отдельный движок на тех же расчётах, по бренду — один раз.
  const partnerEngines = new Map();
  function partnerEngine(partner) {
    let e = partnerEngines.get(partner);
    if (e) return e;
    const D = cr.daily;
    const sub = { d: [], c: [], s: [], r: [], v: [], i: [], k: [], u: [], o: [] };
    const list = [];
    const index = new Map();
    const acc = new Map();
    for (let i = 0; i < D.rows.k.length; i++) {
      const prof = cr.profiles[D.rows.p[i]];
      if (!partnerOk(prof, partner)) continue;
      const name = prof[2] || 'No campaign';
      let c = index.get(`${prof[1]}|${name}`);
      if (c === undefined) {
        c = list.length;
        index.set(`${prof[1]}|${name}`, c);
        list.push(['admixer', 'default', `partner-${c}`, name, prof[1], 'awareness']);
      }
      const key = D.rows.k[i] * 1e6 + c;
      let a = acc.get(key);
      if (!a) acc.set(key, (a = { d: D.rows.k[i], c, s: 0, i: 0, k: 0, o: 0 }));
      a.s += D.rows.s[i];
      a.i += D.rows.i[i];
      a.k += D.rows.c[i];
      a.o += D.rows.o[i];
    }
    for (const a of [...acc.values()].sort((x, y) => x.d - y.d || x.c - y.c)) {
      sub.d.push(a.d);
      sub.c.push(a.c);
      sub.s.push(Math.round(a.s * 100) / 100);
      sub.r.push(0);
      sub.v.push(0);
      sub.i.push(a.i);
      sub.k.push(a.k);
      sub.u.push(0);
      sub.o.push(Math.round(a.o * 100) / 100);
    }
    e = createEngine({
      days: D.keys, rows: sub, campaigns: list, currencies: [cr.currency], missingFx: [], budget: [],
      sources: payload.sources, generatedAt: payload.generatedAt, metaPurchaseConfigured: payload.metaPurchaseConfigured,
    }, { now });
    partnerEngines.set(partner, e);
    return e;
  }
  // Meta и Google Ads с брендом-партнёром: те же кампании, суммы — только части кампаний этого бренда.
  const adsPartnerEngines = new Map();
  function adsPartnerEngine(partner) {
    let e = adsPartnerEngines.get(partner);
    if (e) return e;
    if (!pa) throw new BadRequest('No data for partner brands on this platform');
    const want = partner === PARTNER_NONE ? -1 : partnerList.indexOf(partner);
    const P = pa.rows;
    const sub = { d: [], c: [], s: [], r: [], v: [], i: [], k: [], u: [], o: [] };
    for (let i = 0; i < P.d.length; i++) {
      if (P.p[i] !== want) continue;
      for (const key of Object.keys(sub)) sub[key].push(P[key][i]);
    }
    e = createEngine({
      days, rows: sub, campaigns: payload.campaigns, currencies: payload.currencies, missingFx: [], budget: [],
      sources: payload.sources, generatedAt: payload.generatedAt, metaPurchaseConfigured: payload.metaPurchaseConfigured,
    }, { now });
    adsPartnerEngines.set(partner, e);
    return e;
  }

  // Запросы вкладки, которые с брендом-партнёром считаются отдельно: Admixer — по креативам, Meta и Google Ads —
  // по группам объявлений.
  const PARTNER_ROUTES = ['/api/summary', '/api/daily', '/api/campaigns', '/api/monthly', '/api/budget', '/api/changes'];

  // ---------- Omnisend (push-кампании) ----------
  const om = payload.omnisend ?? null;
  const OM_KEYS = ['sent', 'opened', 'clicked', 'failed', 'unsubscribed', 'spam', 'orders', 'revenue'];
  const OM_COLS = ['s', 'o', 'k', 'f', 'u', 'm', 'n', 'r'];
  const emptyOm = () => Object.fromEntries(OM_KEYS.map((k) => [k, 0]));
  // Строки кампаний по дню отправки в периоде: fn(индекс строки, день).
  function omEach(from, to, fn) {
    const R = om.rows;
    for (let i = 0; i < R.d.length; i++) {
      const d = om.days[R.d[i]];
      if (d >= from && d <= to) fn(i, d);
    }
  }
  const omAdd = (acc, i) => { OM_KEYS.forEach((k, j) => { acc[k] += om.rows[OM_COLS[j]][i]; }); };
  function omTotals(from, to) {
    const acc = emptyOm();
    const ids = new Set();
    omEach(from, to, (i) => {
      omAdd(acc, i);
      if (om.rows.s[i] > 0) ids.add(om.rows.c[i]);
    });
    return { ...acc, campaigns: ids.size };
  }
  function omDevices(from, to) {
    const acc = new Map();
    const D = om.devices;
    for (let i = 0; i < D.rows.d.length; i++) {
      const d = D.days[D.rows.d[i]];
      if (d < from || d > to) continue;
      const type = D.types[D.rows.t[i]];
      const a = acc.get(type) ?? { opened: 0, clicked: 0 };
      a.opened += D.rows.o[i];
      a.clicked += D.rows.k[i];
      acc.set(type, a);
    }
    return acc;
  }

  // ---------- Search Console ----------
  const gsc = payload.gsc ?? null;
  const gscIndex = new Map((gsc?.days ?? []).map((d, i) => [d, i]));
  const GSC_DEVICES = ['MOBILE', 'DESKTOP', 'TABLET'];
  const gscZero = () => ({ clicks: 0, impressions: 0, pos: 0 });
  const gscAdd = (s, v) => { s.clicks += v[0]; s.impressions += v[1]; s.pos += v[2]; return s; };
  function gscSum(from, to, list) {
    const s = gscZero();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const i = gscIndex.get(d);
      if (i !== undefined) gscAdd(s, list[i]);
    }
    return s;
  }
  function gscDevices(from, to) {
    const acc = GSC_DEVICES.map(gscZero);
    const D = gsc.devices;
    for (let i = 0; i < D.d.length; i++) {
      const d = gsc.days[D.d[i]];
      if (d >= from && d <= to) gscAdd(acc[D.t[i]], D.v[i]);
    }
    return acc;
  }
  // Месяцы, которые пересекаются с периодом: таблицы запросов, страниц и стран — суммы по ним.
  const gscMonths = (from, to) => Object.keys(gsc.months).filter((m) => m >= from.slice(0, 7) && m <= to.slice(0, 7)).sort();
  function gscTable(months, dim) {
    const acc = new Map();
    for (const m of months) {
      for (const [key, c, i, p] of gsc.months[m][dim].rows) {
        const s = acc.get(key) ?? gscZero();
        gscAdd(s, [c, i, p]);
        acc.set(key, s);
      }
    }
    return acc;
  }
  const gscCount = (months, dim) => (months.length
    ? Math.round(months.reduce((n, m) => n + gsc.months[m][dim].n, 0) / months.length) : null);

  // ---------- Ahrefs ----------
  const ah = payload.ahrefs ?? null;
  const AH_FIELDS = ['sov', 'avgPos', 'top3', 'top4_10', 'top11_20', 'top21_50', 'top51', 'noRank', 'traffic', 'aiOverview'];
  const ahStats = (row) => (row ? Object.fromEntries(AH_FIELDS.map((k, i) => [k, row[i]])) : null);
  const ahDayAtOrBefore = (days, d) => { let best = null; for (const x of days) if (x <= d) best = x; return best; };

  // ---------- Data Edge (SMS, Viber) ----------
  const de = payload.dataedge ?? null;
  const DE_CHANNELS = ['sms', 'viber'];
  // Строка: [канал, день, название, отправлено, доставлено, прочитано, стоимость MDL, стоимость в валюте счёта, частей SMS, переходов].
  const deZero = () => ({ mailings: 0, sent: 0, delivered: 0, read: 0, clicks: 0, clickSent: 0, cost: 0, costNative: 0, parts: 0 });
  function deSums(from, to) {
    const acc = DE_CHANNELS.map(deZero);
    for (const r of de.rows) {
      if (r[1] < from || r[1] > to) continue;
      const a = acc[r[0]];
      a.mailings++;
      a.sent += r[3];
      a.delivered += r[4];
      a.read += r[5] ?? 0;
      // clickSent — отправлено в рассылках с данными о переходах (для CTR; без ссылки — null).
      if (r[9] !== null && r[9] !== undefined) { a.clicks += r[9]; a.clickSent += r[3]; }
      a.cost += r[6];
      a.costNative += r[7];
      a.parts += r[8] ?? 0;
    }
    return acc;
  }
  // Итог по каналам; viberDelivered — для доли прочтений (прочтения есть только у Viber).
  const deTotal = (acc) => ({
    ...acc.reduce((t, a) => {
      for (const k of Object.keys(t)) t[k] += a[k];
      return t;
    }, deZero()),
    viberDelivered: acc[1].delivered,
  });

  // ---------- OneSignal (пуши приложения FF) ----------
  const os = payload.onesignal ?? null;
  const OS_KINDS = { campaign: 0, automated: 3, api: 1 };
  const osZero = () => ({ messages: 0, recipients: 0, sent: 0, received: 0, clicks: 0, undelivered: 0, iosSent: 0, iosClicks: 0, androidSent: 0, androidClicks: 0 });
  // Outcomes (все пуши, включая Journeys): суммы по дням периода; подтверждённые — только дни, где они известны.
  function osOutcomeSums(from, to) {
    // null — показатель недоступен (тариф OneSignal): считаются только дни, где он есть.
    const a = { days: 0, clicks: 0, clicksDays: 0, confirmed: 0, confirmedDays: 0, sessions: 0, direct: 0, influenced: 0, sessionDays: 0 };
    for (const [d, clicks, confirmed, sessions, direct, influenced] of os.outcomes ?? []) {
      if (d < from || d > to) continue;
      a.days++;
      if (clicks !== null) { a.clicks += clicks; a.clicksDays++; }
      if (confirmed !== null) { a.confirmed += confirmed; a.confirmedDays++; }
      if (direct !== null || influenced !== null) { a.direct += direct ?? 0; a.influenced += influenced ?? 0; a.sessions += sessions ?? 0; a.sessionDays++; }
    }
    return a;
  }
  function osOutcomes(f, granularity, dates) {
    const buckets = new Map();
    for (const [d, clicks, confirmed, sessions] of os.outcomes ?? []) {
      if (d < f.from || d > f.to) continue;
      const b = bucketOf(d, granularity);
      const a = buckets.get(b) ?? { date: b, clicks: 0, confirmed: 0, sessions: 0 };
      a.clicks += clicks ?? 0; a.confirmed += confirmed ?? 0; a.sessions += sessions ?? 0;
      buckets.set(b, a);
    }
    const m = os.month;
    return {
      dataFrom: os.outcomes?.[0]?.[0] ?? null,
      current: osOutcomeSums(f.from, f.to),
      previous: osOutcomeSums(f.prevFrom, f.prevTo),
      series: { granularity, rows: dates.map((d) => buckets.get(d) ?? { date: d, clicks: 0, confirmed: 0, sessions: 0 }) },
      month: m ? { day: m.day, clicks: m.values[0], confirmed: m.values[1], sessions: m.values[2], direct: m.values[3], influenced: m.values[4] } : null,
    };
  }
  // Journeys: всего — последний снимок не позже конца периода; за период — разница со снимком до начала периода
  // (нет такого снимка — null: снимки копятся с первой загрузки).
  function osJourneys(f) {
    const at = (snaps, day) => { let r = null; for (const s of snaps) if (s[0] <= day) r = s; return r; };
    return (os.journeys ?? []).map(([id, name, status, snaps]) => {
      const end = at(snaps, f.to) ?? snaps.at(-1) ?? null;
      const start = at(snaps, addDays(f.from, -1));
      const total = end ? { sent: end[1], delivered: end[2], clicks: end[3], failed: end[4], started: end[5], completed: end[6] } : null;
      const period = end && start ? { sent: end[1] - start[1], delivered: end[2] - start[2], clicks: end[3] - start[3] } : null;
      return { id, name, status, total, period };
    });
  }
  // kind null — все виды (рассылки через API, кампании, автоматические). each(день, отправлено, клики, получено) — для рядов;
  // rows — сообщения периода.
  function osSums(from, to, kind, each, rows) {
    const a = osZero();
    for (const r of os.messages) {
      if ((kind !== null && r[0] !== kind) || r[1] < from || r[1] > to) continue;
      a.messages++; a.recipients += r[13] ?? 0; a.sent += r[5]; a.received += r[6]; a.clicks += r[7]; a.undelivered += r[8];
      a.iosSent += r[9]; a.iosClicks += r[10]; a.androidSent += r[11]; a.androidClicks += r[12];
      if (each) each(r[1], r[5], r[7], r[6]);
      if (rows) rows.push(r);
    }
    return a;
  }

  // ---------- Google Business Profile (Google Карты) ----------
  // Показатели строк: [показы Карты моб., Карты комп., Поиск моб., Поиск комп., сайт, звонки, маршруты, сообщения].
  const gbp = payload.gbp ?? null;
  const GBP_KEYS = ['mapsMobile', 'mapsDesktop', 'searchMobile', 'searchDesktop', 'website', 'calls', 'directions', 'messages'];
  const gbpZero = () => Object.fromEntries(GBP_KEYS.map((k) => [k, 0]));
  const gbpLoc = (row) => ({
    id: row[0], title: row[1], city: row[2], address: row[3], brand: row[4], mapsUri: row[5], status: row[6], rating: row[7], total: row[8],
  });
  const gbpLocs = gbp ? gbp.locations.map(gbpLoc) : [];
  const gbpBrandOk = (i, brand) => !brand || gbpLocs[i]?.brand === brand;
  function gbpFinish(a) {
    a.impressions = a.mapsMobile + a.mapsDesktop + a.searchMobile + a.searchDesktop;
    a.maps = a.mapsMobile + a.mapsDesktop;
    a.search = a.searchMobile + a.searchDesktop;
    a.actions = a.website + a.calls + a.directions + a.messages;
    return a;
  }
  // Суммы за период: по аптекам и всего; each(день, аптека, значения) — для рядов.
  function gbpSums(from, to, brand, each) {
    const byLoc = new Map();
    const total = gbpZero();
    const R = gbp.rows;
    for (let i = 0; i < R.d.length; i++) {
      const d = gbp.days[R.d[i]];
      if (d < from || d > to || !gbpBrandOk(R.l[i], brand)) continue;
      const a = byLoc.get(R.l[i]) ?? gbpZero();
      R.v[i].forEach((v, k) => { a[GBP_KEYS[k]] += v; total[GBP_KEYS[k]] += v; });
      byLoc.set(R.l[i], a);
      if (each) each(d, R.v[i]);
    }
    for (const a of byLoc.values()) gbpFinish(a);
    return { byLoc, total: gbpFinish(total) };
  }
  // Рейтинг на день: последний снимок не позже дня (по брендам) — средний, взвешенный по числу отзывов.
  function gbpRatingAt(day, brand) {
    let snap = null;
    for (const [d, s] of gbp.ratingDays) if (d <= day) snap = s;
    if (!snap) return { rating: null, reviewsTotal: null };
    let sum = 0;
    let n = 0;
    for (const [b, [s, c]] of Object.entries(snap)) if (!brand || b === brand) { sum += s; n += c; }
    return { rating: n ? sum / n : null, reviewsTotal: n || null };
  }
  function gbpReviewSums(from, to, brand) {
    const a = { newReviews: 0, starsSum: 0, replied: 0, lowReviews: 0 };
    for (const r of gbp.reviews) {
      if (r[1] < from || r[1] > to || !gbpBrandOk(r[0], brand)) continue;
      a.newReviews++;
      a.starsSum += r[2];
      a.replied += r[3];
      if (r[2] && r[2] <= 3) a.lowReviews++;
    }
    return a;
  }
  // Посты: один и тот же пост (день и текст) в разных аптеках — одной строкой со списком аптек.
  function gbpPostGroups(from, to, brand) {
    const groups = new Map();
    for (const p of gbp.posts) {
      if (p[1] < from || p[1] > to || !gbpBrandOk(p[0], brand)) continue;
      const key = `${p[1]}|${p[3]}`;
      const g = groups.get(key) ?? { date: p[1], type: p[2], summary: p[3], url: p[4], places: [] };
      const l = gbpLocs[p[0]];
      g.places.push({ location: l?.title ?? '', city: l?.city ?? '', address: l?.address ?? '', mapsUri: l?.mapsUri ?? '' });
      groups.set(key, g);
    }
    return [...groups.values()].slice(0, 500);
  }
  const gbpPostCount = (from, to, brand) => gbp.posts.filter((p) => p[1] >= from && p[1] <= to && gbpBrandOk(p[0], brand)).length;

  // ---------- GA4 ----------
  const ga = payload.ga4 ?? null;
  function gaGroups(from, to) {
    const acc = ga.groups.map(() => ({ sessions: 0, purchases: 0, revenue: 0 }));
    const R = ga.rows;
    for (let i = 0; i < R.d.length; i++) {
      const d = ga.days[R.d[i]];
      if (d < from || d > to) continue;
      const a = acc[R.g[i]];
      a.sessions += R.s[i];
      a.purchases += R.p[i];
      a.revenue += R.r[i];
    }
    return acc;
  }
  function gaFunnel(from, to) {
    const acc = ga.funnel.events.map(() => 0);
    ga.funnel.days.forEach((d, i) => {
      if (d >= from && d <= to) ga.funnel.counts[i].forEach((v, j) => { acc[j] += v; });
    });
    return acc;
  }
  const gaSum = (list) => list.reduce((t, a) => ({
    sessions: t.sessions + a.sessions, purchases: t.purchases + a.purchases, revenue: t.revenue + a.revenue,
  }), { sessions: 0, purchases: 0, revenue: 0 });

  const today = () => todayInTz(now(), TZ);
  // Пороги оповещений о расходе (/api/alerts).
  const ALERT_PLATFORMS = ['meta', 'google'];
  const ALERT_DAYS = 30; // лимит в день = план месяца / 30 (владелец, 03.12)
  const ALERT_CRITICAL = 1.5; // 🔴 — расход дня больше лимита в 1,5 раза
  const ALERT_MONTH_WARN = 0.9; // ⚠️ — израсходовано 90 % плана месяца
  const ALERT_UNPLANNED_MIN = 300; // MDL за день у кампании вне плана
  const ALERT_SPIKE = 2; // без плана: расход дня больше 2 медиан 14 дней
  const ALERT_BUDGET_UP = 1.5; // ⚠️ — бюджет кампании в кабинете вырос за день в 1,5 раза…
  const ALERT_BUDGET_UP_MIN = 300; // …и не меньше чем на 300 MDL в день
  const opts = { maxDays: MAX_RANGE_DAYS };

  const routes = {
    '/api/config': () => ({
      today: today(),
      timezone: TZ,
      currency: 'MDL',
      refreshSeconds: REFRESH_SECONDS,
      platforms: PLATFORMS,
      brands: BRANDS,
      metaPurchaseConfigured: payload.metaPurchaseConfigured,
      fxGaps: payload.fxGaps ?? {},
      dataFrom: days[0] ?? null,
      generatedAt: payload.generatedAt,
      features: {
        yoy: true, granularity: true, monthly: true, budgetMonthsBack: 36, budgetCampaigns: payload.budget.some((b) => b[4]), budgetVat: payload.budgetVat ?? null, maxRangeDays: MAX_RANGE_DAYS, shopify: Boolean(payload.shopify),
        placements: Boolean(pl), creatives: Boolean(cr), adsets: Boolean(payload.adsets),
        metaFunnel: Boolean(payload.metaFunnel), metaReach: Boolean(payload.metaReach), metaQuality: Boolean(payload.metaQuality), metaVideos: Boolean(payload.metaVideos), metaAds: Boolean(payload.metaAds), googleSearch: Boolean(payload.googleSearch), metaEmq: Boolean(payload.metaEmq),
        // Бренды-партнёры по платформам (порядок списка), у которых есть данные; none — есть данные без бренда.
        partners: Object.fromEntries(['meta', 'google', 'admixer'].map((p) => [p, partnersOf(p)])),
        partnerDailyFrom: cr?.daily.keys[0] ?? null, omnisend: Boolean(om), ga4: Boolean(ga), gsc: Boolean(gsc), dataedge: Boolean(de), ahrefs: Boolean(ah), maps: Boolean(gbp), onesignal: Boolean(os),
        agent: Boolean(payload.agent),
        chat: Boolean(payload.chat?.url),
        kpi: true,
        reports: Boolean(payload.agent?.reports?.length),
      },
    }),

    // Подсказки команды агентов (журнал в Google-таблице): последняя оценка качества данных, её история и
    // подсказки, срок которых не истёк (AGENT_LIFETIME). Новые выше, внутри дня: данные, действия, гипотезы, наблюдения.
    // Одна вкладка + одна метрика (+ кампания) — только самая новая подсказка.
    '/api/agent': () => {
      const a = payload.agent;
      if (!a) return { available: false };
      const dq = a.dq ?? [];
      const items = a.items ?? [];
      const day = today();
      const last = [...items.map((i) => i.date), ...dq.map((d) => d.date)].sort().at(-1) ?? null;
      const order = { data: 0, action: 1, hypothesis: 2, observation: 3 };
      const until = (i) => {
        if (i.showUntil) return i.showUntil < addDays(i.date, AGENT_MAX_DAYS) ? i.showUntil : addDays(i.date, AGENT_MAX_DAYS);
        const max = addDays(i.date, AGENT_LIFETIME[i.type] ?? 3);
        return (i.type === 'hypothesis' || i.type === 'action') && i.checkOn && i.checkOn < max ? i.checkOn : max;
      };
      const seen = new Set();
      const shown = items.filter((i) => i.decision !== 'rejected' && until(i) >= day)
        .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : (order[x.type] ?? 9) - (order[y.type] ?? 9)))
        .filter((i) => {
          if (!i.metric) return true;
          const k = `${i.channel ?? 'all'}|${i.metric}|${i.campaignId ?? ''}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .map((i) => ({ ...i, until: until(i) }));
      return {
        available: true,
        at: a.at,
        journal: a.journal ?? null,
        lastRun: last,
        dq: dq.at(-1) ?? null,
        dqHistory: dq.slice(-30).map((d) => [d.date, d.score, d.color]),
        items: shown,
        reports: (a.reports ?? []).map(({ date, task, title, dq: score, doc }, i) => ({ id: i, date, task, title, dq: score, doc })).reverse(),
      };
    },

    // Отчёт команды целиком (Markdown) — для вкладки Team. id — из списка reports в /api/agent.
    '/api/agent/report': (params) => {
      const list = payload.agent?.reports ?? [];
      const raw = params.get('id');
      const id = raw === null || raw === '' ? -1 : Number(raw);
      const r = Number.isInteger(id) && id >= 0 && id < list.length ? list[id] : list.at(-1);
      return r ? { available: true, id: list.indexOf(r), ...r } : { available: false };
    },

    // Чат «Ask AI»: адрес посредника и ключ доступа (из зашифрованных данных).
    '/api/chat': () => (payload.chat?.url ? { available: true, url: payload.chat.url, token: payload.chat.token } : { available: false }),

    // Вкладка KPI: показатели закрытого месяца против предыдущего — GA4 (сессии и пользователи по фильтрам
    // отчёта Looker, загружаются по месяцам), Facebook и Instagram (разбивка Meta по площадке), Google Ads.
    // month — 'YYYY-MM' закрытого месяца; по умолчанию — прошлый месяц.
    '/api/kpi': (params) => {
      const t = today();
      const thisMonth = `${t.slice(0, 7)}-01`;
      const months = [];
      for (let i = 1; i <= 13; i++) months.push(addMonths(thisMonth, -i).slice(0, 7));
      if (!params.get('month')) params = new URLSearchParams({ ...Object.fromEntries(params), month: months[0] });
      const { month, start, end } = parseMonth(params, t);
      if (start >= thisMonth) throw new BadRequest('Month is not closed yet');
      const prevStart = addMonths(start, -1);
      const prevEnd = monthEnd(prevStart);
      const prevMonth = prevStart.slice(0, 7);
      const ratio = (a, b) => (b > 0 ? a / b : null);
      const k = payload.ga4Kpi;
      const ga4 = k && k.values[month] ? {
        rows: k.tiles.map(([key, label, metric]) => ({ key, label, metric, current: k.values[month][key], previous: k.values[prevMonth]?.[key] ?? null })),
      } : null;
      const bd = payload.breakdowns?.publisher_platform;
      const meta = {};
      if (bd) {
        const cur = breakdownTotals(bd, start, end, null);
        const prev = breakdownTotals(bd, prevStart, prevEnd, null);
        for (const value of ['facebook', 'instagram']) {
          const x = bd.values.indexOf(value);
          const pick = (s) => (s && x >= 0 ? { impressions: s[x].impressions, clicksAll: s[x].clicksAll, clicks: s[x].clicks, conversions: s[x].conversions, cvr: ratio(s[x].clicksAll, s[x].impressions) } : null);
          meta[value] = { current: pick(cur), previous: bd.days[0] && bd.days[0] <= prevStart ? pick(prev) : null };
        }
      }
      const g = (from, to) => {
        const s = totals({ from, to, platforms: ['google'], brand: null }).total;
        return { impressions: s.impressions, clicks: s.clicks, conversions: s.conversions, cvr: ratio(s.conversions, s.clicks) };
      };
      // Итоги аккаунта за месяц (google_kpi): CVR — конверсии от взаимодействий / взаимодействия, как «Click conversion rate» в Looker.
      const gk = (m) => {
        const x = payload.googleKpi?.[m];
        return x ? { impressions: x.impressions, clicks: x.clicks, conversions: x.conversions, cvr: ratio(x.convInteractions, x.interactions) } : null;
      };
      const google = payload.googleKpi
        ? { current: gk(month), previous: gk(prevMonth) }
        : { current: g(start, end), previous: g(prevStart, prevEnd) };
      return { month, prevMonth, months, ga4, ga4Available: Boolean(k), metaAvailable: Boolean(bd), meta, google, metaFrom: bd?.days[0] ?? null };
    },

    '/api/status': () => ({ now: now().toISOString(), generatedAt: payload.generatedAt, sources: sourceStates(payload.sources, now()) }),

    '/api/summary': (params) => {
      const f = parseFilters(params, today(), opts);
      return {
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current: totals(f),
        previous: totals({ ...f, from: f.prevFrom, to: f.prevTo }),
      };
    },

    '/api/daily': (params) => {
      const f = parseFilters(params, today(), opts);
      return bucketize(f.from, f.to, daily(f), parseGranularity(params, f.from, f.to));
    },

    // Главные изменения: кампании за период и за период сравнения (те же фильтры) — для блока «What changed».
    '/api/changes': (params) => {
      const f = parseFilters(params, today(), opts);
      const strip = ({ spark, ...r }) => r;
      const cur = new Map(campaignRows(f).map((r) => [`${r.platform}|${r.account_id}|${r.campaign_id}`, strip(r)]));
      const prev = new Map(campaignRows({ ...f, from: f.prevFrom, to: f.prevTo }).map((r) => [`${r.platform}|${r.account_id}|${r.campaign_id}`, strip(r)]));
      // Строки — линейки кампаний (campaignFamily): кампании, пересозданные в новом месяце, сравниваются между собой.
      // name — название линейки; campaigns — сколько кампаний в ней; campaign_id, goal, optimization — у кампании с наибольшим расходом.
      const SUMS = ['spend', 'revenue', 'conversions', 'impressions', 'clicks'];
      const families = new Map();
      for (const key of new Set([...cur.keys(), ...prev.keys()])) {
        const c = cur.get(key);
        const p = prev.get(key);
        const base = c ?? p;
        const name = campaignFamily(base.name);
        const fk = `${base.platform}|${base.account_id}|${base.brand}|${name.toLocaleLowerCase('ro')}`;
        let g = families.get(fk);
        if (!g) {
          g = { platform: base.platform, account_id: base.account_id, name, brand: base.brand, campaigns: 0, top: base, topSpend: -1, current: { ...emptySums() }, previous: { ...emptySums() } };
          families.set(fk, g);
        }
        g.campaigns++;
        for (const k of SUMS) {
          g.current[k] += c?.[k] ?? 0;
          g.previous[k] += p?.[k] ?? 0;
        }
        const spend = (c?.spend ?? 0) + (p?.spend ?? 0);
        if (spend > g.topSpend) { g.top = base; g.topSpend = spend; }
      }
      const rows = [...families.values()].map(({ top, topSpend, ...g }) => ({
        ...g, campaign_id: top.campaign_id, goal: top.goal, optimization: top.optimization,
      }));
      return { period: { from: f.from, to: f.to, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare }, rows };
    },

    '/api/campaigns': (params) => {
      const rows = campaignRows(parseFilters(params, today(), opts));
      return { truncated: rows.length > CAMPAIGN_LIMIT, rows: rows.slice(0, CAMPAIGN_LIMIT) };
    },

    // Разбивка: dimension — publisher_platform, device_platform (Meta), device, age_range (Google Ads).
    // platformTotal — итог платформы за период (для доли статистики, попавшей в разбивку).
    // Нет данных — available: false.
    '/api/breakdown': (params) => {
      const dimension = params.get('dimension');
      if (!Object.hasOwn(BREAKDOWN_PLATFORMS, dimension ?? '')) throw new BadRequest('Unknown dimension');
      const f = parseFilters(params, today(), opts);
      const bd = payload.breakdowns?.[dimension];
      if (!bd) return { dimension, available: false, rows: [] };
      const cur = breakdownTotals(bd, f.from, f.to, f.brand);
      const prev = breakdownTotals(bd, f.prevFrom, f.prevTo, f.brand);
      const rows = bd.values.map((value, x) => ({ value, current: cur[x], previous: prev[x] }))
        .filter((r) => r.current.impressions > 0 || r.previous.impressions > 0 || r.current.clicks > 0 || r.current.spend > 0)
        .sort((a, b) => b.current.impressions - a.current.impressions || a.value.localeCompare(b.value));
      const platformTotal = totals({ ...f, platforms: [BREAKDOWN_PLATFORMS[dimension]] }).total;
      return { dimension, available: true, dataFrom: bd.days[0] ?? null, rows, platformTotal };
    },

    // Shopify: суммы за период и период сравнения, покупатели (только для стандартных периодов —
    // уникальные покупатели не суммируются по дням), рекламный расход всех платформ (для MER и
    // стоимости заказа), ряды графика, продажи по источникам. Нет данных — available: false.
    '/api/shopify': (params) => {
      if (!sh) return { available: false };
      const f = parseFilters(params, today(), opts);
      const adSpend = (from, to) => totals({ ...f, from, to, platforms: PLATFORMS, brand: '' }).total.spend;
      const sums = (from, to) => ({
        ...shopTotals(from, to), customers: sh.customers[`${from}|${to}`] ?? null, ad_spend: adSpend(from, to),
      });
      const granularity = parseGranularity(params, f.from, f.to);
      const buckets = new Map();
      shopEach(f.from, f.to, (i, d) => {
        const b = bucketOf(d, granularity);
        const a = buckets.get(b) ?? { date: b, ...emptyShop() };
        for (const k of SHOP_SUMS) a[k] += sh.daily[k]?.[i] ?? 0;
        buckets.set(b, a);
      });
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      const cur = shopReferrer(f.from, f.to);
      const prev = shopReferrer(f.prevFrom, f.prevTo);
      const referrer = [...new Set([...cur.keys(), ...prev.keys()])]
        .map((source) => ({ source, current: cur.get(source) ?? { sales: 0, orders: 0 }, previous: prev.get(source) ?? { sales: 0, orders: 0 } }))
        .sort((a, b) => b.current.sales - a.current.sales);
      return {
        available: true,
        dataFrom: sh.days[0] ?? null,
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current: sums(f.from, f.to),
        previous: sums(f.prevFrom, f.prevTo),
        series: { granularity, dates, rows: [...buckets.values()] },
        referrer,
      };
    },

    // Товары Shopify за период: по продажам, не больше PRODUCT_LIMIT.
    '/api/shopify/products': (params) => {
      if (!sh) return { available: false, rows: [] };
      const f = parseFilters(params, today(), opts);
      const p = shopProducts(f.from, f.to);
      p.rows.sort((a, b) => b.sales - a.sales || a.title.localeCompare(b.title));
      return { available: true, ...p, total: p.rows.length, truncated: p.rows.length > PRODUCT_LIMIT, rows: p.rows.slice(0, PRODUCT_LIMIT) };
    },

    // GA4: сессии и покупки по группам источников, воронка событий, ряд по дням, источники «Other».
    '/api/ga4': (params) => {
      if (!ga) return { available: false };
      const f = parseFilters(params, today(), opts);
      const granularity = parseGranularity(params, f.from, f.to);
      const cur = gaGroups(f.from, f.to);
      const prev = gaGroups(f.prevFrom, f.prevTo);
      const buckets = new Map();
      const R = ga.rows;
      for (let i = 0; i < R.d.length; i++) {
        const d = ga.days[R.d[i]];
        if (d < f.from || d > f.to) continue;
        const b = bucketOf(d, granularity);
        const a = buckets.get(b) ?? { date: b, sessions: 0, purchases: 0, revenue: 0 };
        a.sessions += R.s[i];
        a.purchases += R.p[i];
        a.revenue += R.r[i];
        buckets.set(b, a);
      }
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      // Источники «Other» — за месяцы, которые пересекаются с периодом.
      const other = new Map();
      for (const [m, bySm] of Object.entries(ga.other ?? {})) {
        if (m < f.from.slice(0, 7) || m > f.to.slice(0, 7)) continue;
        for (const [sm, n] of Object.entries(bySm)) other.set(sm, (other.get(sm) ?? 0) + n);
      }
      // Признаки неполных данных GA4 за месяцы периода.
      const quality = { otherRow: false, thresholding: false, sampling: false };
      for (const [m, flags] of Object.entries(ga.quality ?? {})) {
        if (m < f.from.slice(0, 7) || m > f.to.slice(0, 7)) continue;
        ['otherRow', 'thresholding', 'sampling'].forEach((k, i) => { if (flags[i]) quality[k] = true; });
      }
      return {
        available: true,
        quality,
        dataFrom: ga.days[0] ?? null,
        dimension: ga.dimension,
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        groups: ga.groups.map(([key, label, media, ai], i) => ({ key, label, media, ai: Boolean(ai), current: cur[i], previous: prev[i] })),
        current: gaSum(cur),
        previous: gaSum(prev),
        funnel: { events: ga.funnel.events, current: gaFunnel(f.from, f.to), previous: gaFunnel(f.prevFrom, f.prevTo) },
        series: { granularity, dates, rows: dates.map((d) => buckets.get(d) ?? { date: d, sessions: 0, purchases: 0, revenue: 0 }) },
        otherSources: [...other].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([source, sessions]) => ({ source, sessions })),
      };
    },

    // Omnisend: push-кампании за период — суммы, ряд по дням отправки, кампании, устройства, дни недели.
    // Search Console: период — по последний день с данными (последние 2–3 дня Google ещё досчитывает):
    // иначе неполные дни сравнивались бы с полными днями прошлого периода.
    '/api/gsc': (params) => {
      if (!gsc) return { available: false };
      const dataTo = gsc.days.at(-1) ?? null;
      let f = parseFilters(params, today(), opts);
      const requestedTo = f.to;
      if (dataTo && f.to > dataTo && dataTo >= f.from) {
        const p = new URLSearchParams(params);
        p.set('to', dataTo);
        f = parseFilters(p, today(), opts);
      }
      const granularity = parseGranularity(params, f.from, f.to);
      const buckets = new Map();
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
        const i = gscIndex.get(d);
        if (i === undefined) continue;
        const a = buckets.get(b) ?? { date: b, ...gscZero(), brandClicks: 0, brandImpressions: 0 };
        gscAdd(a, gsc.totals[i]);
        a.brandClicks += gsc.brand[i][0];
        a.brandImpressions += gsc.brand[i][1];
        buckets.set(b, a);
      }
      const curMonths = gscMonths(f.from, f.to);
      const prevMonths = gscMonths(f.prevFrom, f.prevTo);
      const table = (dim) => {
        const cur = gscTable(curMonths, dim);
        const prev = gscTable(prevMonths, dim);
        return {
          n: gscCount(curMonths, dim),
          rows: [...cur].map(([key, s]) => ({ key, current: s, previous: prev.get(key) ?? null })),
        };
      };
      const devCur = gscDevices(f.from, f.to);
      const devPrev = gscDevices(f.prevFrom, f.prevTo);
      const current = { ...gscSum(f.from, f.to, gsc.totals), queries: gscCount(curMonths, 'query') };
      const previous = { ...gscSum(f.prevFrom, f.prevTo, gsc.totals), queries: gscCount(prevMonths, 'query') };
      return {
        available: true,
        site: gsc.site,
        brandRegex: gsc.brandRegex,
        dataFrom: gsc.days[0] ?? null,
        dataTo,
        period: { from: f.from, to: f.to, requestedTo, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current,
        previous,
        brand: { current: gscSum(f.from, f.to, gsc.brand), previous: gscSum(f.prevFrom, f.prevTo, gsc.brand) },
        devices: GSC_DEVICES.map((type, t) => ({ type, current: devCur[t], previous: devPrev[t] })),
        series: { granularity, rows: dates.map((d) => buckets.get(d) ?? { date: d, ...gscZero(), brandClicks: 0, brandImpressions: 0 }) },
        tables: { months: curMonths, prevMonths, query: table('query'), page: table('page'), country: table('country') },
      };
    },

    // Ahrefs: сила сайта — помесячно (месяц конца периода против предыдущего), позиции Rank Tracker — по дням
    // (последний день периода против последнего дня периода сравнения), слова и страницы — последний снимок.
    '/api/ahrefs': (params) => {
      if (!ah) return { available: false };
      const f = parseFilters(params, today(), opts);
      const device = params.get('device') === 'desktop' ? 'desktop' : 'mobile';
      const months = Object.keys(ah.monthly).sort();
      const monthRow = (m) => {
        const r = ah.monthly[m];
        return { month: m, dr: r[0], refdomains: r[1], traffic: r[2], cost: r[3], top3: r[4], top4_10: r[5], top11: r[6] };
      };
      const endMonth = ahDayAtOrBefore(months, f.to.slice(0, 7));
      const prevMonth = endMonth ? ahDayAtOrBefore(months.filter((m) => m < endMonth), endMonth) : null;
      const days = Object.keys(ah.rank).filter((d) => ah.rank[d][device]).sort();
      const own = ah.target;
      const curDay = ahDayAtOrBefore(days, f.to);
      const prevDay = ahDayAtOrBefore(days, f.prevTo);
      const cur = curDay ? ah.rank[curDay][device] : {};
      const prev = prevDay ? ah.rank[prevDay][device] : {};
      const series = days.filter((d) => d >= f.from && d <= f.to).map((d) => ({ date: d, ...ahStats(ah.rank[d][device][own]) }));
      return {
        available: true,
        target: own,
        device,
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        monthly: { rows: months.map(monthRow), current: endMonth ? monthRow(endMonth) : null, previous: prevMonth ? monthRow(prevMonth) : null },
        rank: {
          day: curDay, prevDay, series,
          current: ahStats(cur[own]), previous: ahStats(prev[own]),
          competitors: Object.keys(cur).filter((k) => k !== own).map((name) => ({ name, current: ahStats(cur[name]), previous: ahStats(prev[name]) })),
        },
        keywords: ah.keywords ? { date: ah.keywords.date, compared: ah.keywords.compared, rows: (ah.keywords[device] ?? []).map((r) => ({
          keyword: r[0], position: r[1], previous: r[2], volume: r[3], traffic: r[4], url: r[5], branded: Boolean(r[6]),
        })) } : null,
        pages: ah.pages ? { date: ah.pages.date, rows: ah.pages.rows.map((r) => ({ url: r[0], traffic: r[1], previous: r[2], keywords: r[3], topKeyword: r[4] })) } : null,
      };
    },

    // Data Edge: кампании из кабинета по дате отправки.
    '/api/dataedge': (params) => {
      if (!de) return { available: false };
      const f = parseFilters(params, today(), opts);
      const granularity = parseGranularity(params, f.from, f.to);
      const cur = deSums(f.from, f.to);
      const prev = deSums(f.prevFrom, f.prevTo);
      const buckets = new Map();
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      const empty = (date) => ({ date, smsSent: 0, viberSent: 0, smsDelivered: 0, viberDelivered: 0, viberRead: 0, cost: 0 });
      const mailings = [];
      for (const r of de.rows) {
        if (r[1] < f.from || r[1] > f.to) continue;
        const b = bucketOf(r[1], granularity);
        const a = buckets.get(b) ?? empty(b);
        if (r[0] === 0) { a.smsSent += r[3]; a.smsDelivered += r[4]; } else { a.viberSent += r[3]; a.viberDelivered += r[4]; a.viberRead += r[5] ?? 0; }
        a.cost += r[6];
        buckets.set(b, a);
        const hasClicks = r[9] !== null && r[9] !== undefined;
        mailings.push({
          channel: DE_CHANNELS[r[0]], date: r[1], name: r[2], sent: r[3], delivered: r[4], read: r[5],
          cost: r[6], costNative: r[7], parts: r[8], clicks: hasClicks ? r[9] : null, clickSent: hasClicks ? r[3] : 0,
        });
      }
      return {
        available: true,
        currency: de.currency,
        balance: de.balance,
        sheet: de.sheet ?? null,
        dataFrom: de.rows[0]?.[1] ?? null,
        // Последняя рассылка в таблице по каналам: таблица — выгрузка из кабинета, сама она не обновляется.
        dataTo: de.rows.at(-1)?.[1] ?? null,
        lastDay: Object.fromEntries(DE_CHANNELS.map((ch) => [ch, de.rows.findLast((r) => r[0] === ch)?.[1] ?? null])),
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current: deTotal(cur),
        previous: deTotal(prev),
        channels: DE_CHANNELS.map((channel, i) => ({ channel, current: cur[i], previous: prev[i] })),
        series: { granularity, dates, rows: dates.map((d) => buckets.get(d) ?? empty(d)) },
        mailings,
      };
    },

    // OneSignal: пуши приложения по дню отправки; kind — campaign (кампании, по умолчанию), automated, api.
    '/api/onesignal': (params) => {
      if (!os) return { available: false };
      const f = parseFilters(params, today(), opts);
      const raw = String(params.get('kind') ?? 'api').toLowerCase();
      const kindName = raw in OS_KINDS ? raw : 'api';
      const kind = OS_KINDS[kindName];
      const granularity = parseGranularity(params, f.from, f.to);
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      const buckets = new Map();
      const rows = [];
      const current = osSums(f.from, f.to, kind, (d, sent, clicks, received) => {
        const b = bucketOf(d, granularity);
        const a = buckets.get(b) ?? { date: b, sent: 0, clicks: 0, received: 0 };
        a.sent += sent; a.clicks += clicks; a.received += received;
        buckets.set(b, a);
      }, rows);
      const previous = osSums(f.prevFrom, f.prevTo, kind);
      const first = os.messages.find((r) => r[0] === kind)?.[1];
      return {
        available: true,
        kind: kindName,
        dataFrom: first ?? null,
        historyDone: kind === 1 ? os.apiCaughtUp : os.historyDone,
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current,
        previous,
        series: { granularity, rows: dates.map((d) => buckets.get(d) ?? { date: d, sent: 0, clicks: 0, received: 0 }) },
        outcomes: osOutcomes(f, granularity, dates),
        // Все пуши (все виды сообщений) по дню отправки — главный блок и верхний график.
        all: (() => {
          const b2 = new Map();
          const cur = osSums(f.from, f.to, null, (d, sent, clicks, received) => {
            const b = bucketOf(d, granularity);
            const a = b2.get(b) ?? { date: b, sent: 0, clicks: 0, received: 0 };
            a.sent += sent; a.clicks += clicks; a.received += received;
            b2.set(b, a);
          });
          return {
            current: cur,
            previous: osSums(f.prevFrom, f.prevTo, null),
            series: { granularity, rows: dates.map((d) => b2.get(d) ?? { date: d, sent: 0, clicks: 0, received: 0 }) },
            dataFrom: os.messages.find((r) => r[0] === 1)?.[1] ?? os.messages[0]?.[1] ?? null,
          };
        })(),
        journeys: osJourneys(f),
        messages: rows.map((r) => ({
          date: r[1], name: r[2], title: r[3], text: r[4], sent: r[5], received: r[6], clicks: r[7], undelivered: r[8],
          iosSent: r[9], iosClicks: r[10], androidSent: r[11], androidClicks: r[12], recipients: r[13] ?? null,
        })),
      };
    },

    // Google Карты: показы и действия за период — по последний день с данными (Google досчитывает последние дни);
    // рейтинг — снимок на конец периода; отзывы, посты — по дате публикации; фразы — за месяцы периода.
    '/api/maps': (params) => {
      if (!gbp) return { available: false };
      const brandRaw = String(params.get('brand') ?? '').toUpperCase();
      const brand = ['FF', 'DITA', 'OPTICA'].includes(brandRaw) ? brandRaw : '';
      const dataTo = gbp.days.at(-1) ?? null;
      let f = parseFilters(params, today(), opts);
      const requestedTo = f.to;
      if (dataTo && f.to > dataTo && dataTo >= f.from) {
        const p = new URLSearchParams(params);
        p.set('to', dataTo);
        f = parseFilters(p, today(), opts);
      }
      const granularity = parseGranularity(params, f.from, f.to);
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      const buckets = new Map();
      const cur = gbpSums(f.from, f.to, brand, (d, v) => {
        const b = bucketOf(d, granularity);
        const a = buckets.get(b) ?? { date: b, impressions: 0, website: 0, calls: 0, directions: 0 };
        a.impressions += v[0] + v[1] + v[2] + v[3];
        a.website += v[4];
        a.calls += v[5];
        a.directions += v[6];
        buckets.set(b, a);
      });
      const prev = gbpSums(f.prevFrom, f.prevTo, brand);
      const open = gbpLocs.filter((l, i) => gbpBrandOk(i, brand) && l.status === 'OPEN').length;
      const summary = (sums, from, to, ratingDay) => {
        const r = gbpReviewSums(from, to, brand);
        const rating = gbpRatingAt(ratingDay, brand);
        return { ...sums.total, ...r, ...rating, posts: gbpPostCount(from, to, brand) };
      };
      // Рейтинг: период до вчера — последний снимок (он делается в день загрузки), иначе — снимок на конец периода.
      const ratingDay = requestedTo >= addDays(today(), -2) ? today() : requestedTo;
      const current = { ...summary(cur, f.from, requestedTo, ratingDay), locations: open };
      const previous = summary(prev, f.prevFrom, f.prevTo, f.prevTo);
      const locRev = new Map();
      for (const r of gbp.reviews) {
        if (r[1] < f.from || r[1] > requestedTo || !gbpBrandOk(r[0], brand)) continue;
        const a = locRev.get(r[0]) ?? { newReviews: 0, starsSum: 0, replied: 0 };
        a.newReviews++;
        a.starsSum += r[2];
        a.replied += r[3];
        locRev.set(r[0], a);
      }
      const locPosts = new Map();
      for (const p of gbp.posts) if (p[1] >= f.from && p[1] <= requestedTo && gbpBrandOk(p[0], brand)) locPosts.set(p[0], (locPosts.get(p[0]) ?? 0) + 1);
      const locations = gbpLocs.flatMap((l, i) => {
        if (!gbpBrandOk(i, brand)) return [];
        const c = cur.byLoc.get(i) ?? gbpFinish(gbpZero());
        const p = prev.byLoc.get(i) ?? null;
        return [{ ...l, ...c, previousActions: p ? p.actions : null, ...(locRev.get(i) ?? { newReviews: 0, starsSum: 0, replied: 0 }), posts: locPosts.get(i) ?? 0 }];
      });
      let months = Object.keys(gbp.keywords).filter((m) => m >= f.from.slice(0, 7) && m <= f.to.slice(0, 7)).sort();
      // Месяц периода ещё не закончен (фразы — только за полные месяцы) — последний полный месяц до конца периода.
      const latest = !months.length;
      if (latest) months = Object.keys(gbp.keywords).filter((m) => m <= f.to.slice(0, 7)).sort().slice(-1);
      const kw = new Map();
      for (const m of months) {
        for (const [b, list] of Object.entries(gbp.keywords[m])) {
          if (brand && b !== brand) continue;
          for (const [k, n] of list) kw.set(k, (kw.get(k) ?? 0) + n);
        }
      }
      const keywords = [...kw].sort((a, b) => b[1] - a[1]).slice(0, 300).map(([keyword, impressions]) => ({ keyword, impressions }));
      const name = (i) => gbpLocs[i]?.title ?? '';
      const city = (i) => gbpLocs[i]?.city ?? '';
      return {
        available: true,
        brand,
        syncedDay: gbp.syncedDay,
        dataFrom: gbp.days[0] ?? null,
        dataTo,
        period: { from: f.from, to: f.to, requestedTo, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current,
        previous,
        series: { granularity, rows: dates.map((d) => buckets.get(d) ?? { date: d, impressions: 0, website: 0, calls: 0, directions: 0 }) },
        locations,
        reviews: gbp.reviews.filter((r) => r[1] >= f.from && r[1] <= requestedTo && gbpBrandOk(r[0], brand)).slice(0, 1000)
          .map((r) => ({ location: name(r[0]), city: city(r[0]), address: gbpLocs[r[0]]?.address ?? '', mapsUri: gbpLocs[r[0]]?.mapsUri ?? '', date: r[1], stars: r[2], replied: Boolean(r[3]), text: r[4] })),
        posts: gbpPostGroups(f.from, requestedTo, brand),
        keywords: { months, latest: latest && months.length > 0, rows: keywords },
      };
    },

    '/api/omnisend': (params) => {
      if (!om) return { available: false };
      const f = parseFilters(params, today(), opts);
      const granularity = parseGranularity(params, f.from, f.to);
      const buckets = new Map();
      const byCampaign = new Map();
      const week = Array.from({ length: 7 }, (_, w) => ({ weekday: w, ids: new Set(), ...emptyOm() }));
      omEach(f.from, f.to, (i, d) => {
        const b = bucketOf(d, granularity);
        const a = buckets.get(b) ?? { date: b, ...emptyOm() };
        omAdd(a, i);
        buckets.set(b, a);
        const c = om.rows.c[i];
        const [id, name] = om.campaigns[c];
        const r = byCampaign.get(c) ?? { id, name, date: d, ...emptyOm() };
        if (d < r.date) r.date = d;
        omAdd(r, i);
        byCampaign.set(c, r);
        // День недели отправки: 0 — понедельник.
        const w = week[(new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7];
        omAdd(w, i);
        if (om.rows.s[i] > 0) w.ids.add(c);
      });
      const dates = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const b = bucketOf(d, granularity);
        if (dates.at(-1) !== b) dates.push(b);
      }
      const cur = omDevices(f.from, f.to);
      const prev = omDevices(f.prevFrom, f.prevTo);
      const devices = [...new Set([...cur.keys(), ...prev.keys()])]
        .map((type) => ({ type, current: cur.get(type) ?? { opened: 0, clicked: 0 }, previous: prev.get(type) ?? { opened: 0, clicked: 0 } }))
        .sort((a, b) => b.current.opened - a.current.opened);
      return {
        available: true,
        dataFrom: om.days[0] ?? null,
        currency: om.currency,
        period: { from: f.from, to: f.to, days: f.days, prevFrom: f.prevFrom, prevTo: f.prevTo, compare: f.compare },
        current: omTotals(f.from, f.to),
        previous: omTotals(f.prevFrom, f.prevTo),
        // Дни без отправок — нули (линия отправок опускается до нуля, как в Looker; доли — пропуски).
        series: { granularity, dates, rows: dates.map((d) => buckets.get(d) ?? { date: d, ...emptyOm() }) },
        campaigns: [...byCampaign.values()].sort((a, b) => b.sent - a.sent || a.name.localeCompare(b.name)),
        devices,
        weekdays: week.map(({ ids, ...w }) => ({ ...w, campaigns: ids.size })),
      };
    },

    // Площадки Admixer за период: профиль × сайт, по показам, не больше PLACEMENT_LIMIT.
    '/api/admixer/placements': (params) => {
      if (!pl) return { available: false, rows: [] };
      const f = parseFilters(params, today(), opts);
      const p = placements(f.from, f.to, f.brand, pl, parsePartner(params));
      p.rows.sort((a, b) => b.impressions - a.impressions || a.domain.localeCompare(b.domain));
      return { available: true, ...p, total: p.rows.length, truncated: p.rows.length > PLACEMENT_LIMIT, rows: p.rows.slice(0, PLACEMENT_LIMIT) };
    },

    // Креативы Admixer: те же правила, что у площадок; «domain» — размер креатива, «profile» — креатив.
    '/api/admixer/creatives': (params) => {
      if (!cr) return { available: false, rows: [] };
      const f = parseFilters(params, today(), opts);
      const p = placements(f.from, f.to, f.brand, cr, parsePartner(params));
      p.rows.sort((a, b) => b.impressions - a.impressions);
      return {
        available: true, ...p, total: p.rows.length, truncated: p.rows.length > PLACEMENT_LIMIT, rows: p.rows.slice(0, PLACEMENT_LIMIT),
        partnerWarnings: payload.partnerWarnings ?? [],
      };
    },

    // Группы объявлений Meta (ad sets) и Google Ads (ad groups) за период: суммы по группе, по расходу.
    // Фильтры — платформы, бренд (по кампании) и бренд-партнёр (по группе). Части кампаний без групп
    // (Performance Max) здесь нет.
    '/api/adsets': (params) => {
      const as = payload.adsets ?? null;
      if (!as) return { available: false, rows: [] };
      const f = parseFilters(params, today(), opts);
      const partner = parsePartner(params);
      const platforms = new Set(f.platforms);
      const want = (it) => platforms.has(it[0]) && (!f.brand || campaigns[it[1]].brand === f.brand)
        && (!partner || (partner === PARTNER_NONE ? !it[4] : it[4] === partner));
      const ok = as.items.map(want);
      const sums = new Map();
      const R = as.rows;
      const start = lowerDay(f.from);
      const end = lowerDay(addDays(f.to, 1));
      for (let i = 0; i < R.d.length; i++) {
        if (R.d[i] < start || R.d[i] >= end || !ok[R.a[i]]) continue;
        const a = sums.get(R.a[i]) ?? { ...emptySums() };
        a.spend += R.s[i];
        a.revenue += R.r[i];
        a.conversions += R.v[i];
        a.impressions += R.i[i];
        a.clicks += R.k[i];
        sums.set(R.a[i], a);
      }
      const rows = [...sums].map(([a, s]) => {
        const [platform, c, id, name, p] = as.items[a];
        const camp = campaigns[c];
        return { platform, adset_id: id, name, campaign: camp.name, campaign_id: camp.campaign_id, brand: camp.brand, partner: p, ...s };
      }).sort((x, y) => y.spend - x.spend || y.impressions - x.impressions);
      return { available: true, dataFrom: as.from, total: rows.length, truncated: rows.length > CAMPAIGN_LIMIT, rows: rows.slice(0, CAMPAIGN_LIMIT) };
    },

    // Воронка Meta за период: просмотры посадочной страницы, добавления в корзину, начала оформления (покупки,
    // клики и расход — из /api/summary). Фильтр бренда — по кампании; с брендом-партнёром воронки нет (она по кампаниям).
    '/api/meta/funnel': (params) => {
      const mf = payload.metaFunnel ?? null;
      if (!mf) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const sum = (from, to) => {
        const acc = { landingPageViews: 0, addsToCart: 0, checkouts: 0 };
        const start = lowerDay(from);
        const end = lowerDay(addDays(to, 1));
        const R = mf.rows;
        for (let i = 0; i < R.d.length; i++) {
          if (R.d[i] < start || R.d[i] >= end) continue;
          if (f.brand && campaigns[R.c[i]].brand !== f.brand) continue;
          acc.landingPageViews += R.l[i];
          acc.addsToCart += R.a[i];
          acc.checkouts += R.k[i];
        }
        return acc;
      };
      return { available: true, dataFrom: mf.from, current: sum(f.from, f.to), previous: sum(f.prevFrom, f.prevTo) };
    },

    // Охват и частота Meta: только за стандартные периоды (охват считается Meta целиком за период). С брендом —
    // сумма охватов кампаний бренда (approx: люди из нескольких кампаний посчитаны несколько раз).
    '/api/meta/reach': (params) => {
      const mr = payload.metaReach ?? null;
      if (!mr) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner', weeks: mr.weeks };
      const at = (from, to) => {
        const key = `${from}|${to}`;
        if (!f.brand) {
          const r = mr.ranges[key];
          return r ? { reach: r[0], impressions: r[1], spend: r[2] } : null;
        }
        const list = mr.campaigns[key];
        if (!list) return null;
        const acc = { reach: 0, impressions: 0, spend: null };
        for (const [c, reach, imp] of list) if (campaigns[c].brand === f.brand) { acc.reach += reach; acc.impressions += imp; }
        return acc;
      };
      const byCampaign = Object.fromEntries((mr.campaigns[`${f.from}|${f.to}`] ?? []).map(([c, reach, imp]) => [campaigns[c].campaign_id, [reach, imp]]));
      return {
        available: true, at: mr.at, approx: Boolean(f.brand),
        current: at(f.from, f.to), previous: at(f.prevFrom, f.prevTo), weeks: mr.weeks, campaigns: byCampaign,
      };
    },

    // Видео Meta: объявления с роликом за период — суммы по объявлению, итоги текущего периода и периода сравнения.
    '/api/meta/videos': (params) => {
      const mv = payload.metaVideos ?? null;
      if (!mv) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const KEYS = ['spend', 'revenue', 'conversions', 'impressions', 'clicks', 'plays', 'views', 'thruplay', 'p25', 'p50', 'p75', 'p100', 'watch'];
      const COLS = ['s', 'r', 'v', 'i', 'k', 'p', 'w', 't', 'q1', 'q2', 'q3', 'q4', 'm'];
      const empty = () => Object.fromEntries(KEYS.map((k) => [k, 0]));
      const okAd = (a) => !f.brand || campaigns[mv.ads[a][0]].brand === f.brand;
      const R = mv.rows;
      const sum = (from, to, byAd) => {
        const total = empty();
        for (let i = 0; i < R.d.length; i++) {
          const d = days[R.d[i]];
          if (d < from || d > to || !okAd(R.a[i])) continue;
          const acc = byAd ? (byAd.get(R.a[i]) ?? byAd.set(R.a[i], empty()).get(R.a[i])) : null;
          KEYS.forEach((k, j) => {
            const v = R[COLS[j]][i];
            total[k] += v;
            if (acc) acc[k] += v;
          });
        }
        return total;
      };
      const byAd = new Map();
      const current = sum(f.from, f.to, byAd);
      const previous = sum(f.prevFrom, f.prevTo, null);
      const rows = [...byAd.entries()].map(([a, s]) => {
        const [c, ad_id, name] = mv.ads[a];
        return { ad_id, name, campaign: campaigns[c].name, campaign_id: campaigns[c].campaign_id, brand: campaigns[c].brand, ...s };
      }).sort((x, y) => y.spend - x.spend);
      const first = R.d.length ? days[R.d[0]] : null;
      return { available: true, dataFrom: first, current, previous, rows };
    },

    // Оценки качества объявлений Meta: снимок за последние 7 дней (не зависит от периода), с фильтром бренда.
    '/api/meta/quality': (params) => {
      const q = payload.metaQuality ?? null;
      if (!q) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const rank = (i) => q.ranks[i] ?? null;
      const rows = q.rows.filter(([c]) => !f.brand || campaigns[c].brand === f.brand).map(([c, ad_id, name, impressions, spend, ql, en, cv]) => ({
        ad_id, name, campaign: campaigns[c].name, campaign_id: campaigns[c].campaign_id, brand: campaigns[c].brand,
        impressions, spend, quality: rank(ql), engagement: rank(en), conversion: rank(cv),
      }));
      return { available: true, at: q.at, from: q.from, to: q.to, rows };
    },

    // Объявления Meta: последние 7 полных дней против предыдущих 7 (снимок, не зависит от периода), с фильтром бренда.
    // Признаки: fatigue — частота за 7 дней от FATIGUE_FREQ и CTR по ссылке упал на FATIGUE_CTR_DROP и больше
    // (при FATIGUE_MIN_IMPRESSIONS показов в обоих окнах); high_frequency — частота от HIGH_FREQ_7D.
    '/api/meta/ads': (params) => {
      const q = payload.metaAds ?? null;
      if (!q) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const win = (w) => {
        if (!w) return null;
        const [spend, revenue, conversions, impressions, reach, clicks] = w;
        return {
          spend, revenue, conversions, impressions, reach, clicks,
          frequency: reach > 0 ? impressions / reach : null,
          ctr: impressions > 0 ? clicks / impressions : null,
          cpa: conversions > 0 && spend !== null ? spend / conversions : null,
          roas: spend > 0 && revenue !== null ? revenue / spend : null,
        };
      };
      const rows = q.rows.filter(([c]) => !f.brand || campaigns[c].brand === f.brand).map(([c, ad_id, name, cw, pw]) => {
        const current = win(cw);
        const previous = win(pw);
        const ctrChange = current?.ctr != null && previous?.ctr > 0 ? current.ctr / previous.ctr - 1 : null;
        const enough = (w) => (w?.impressions ?? 0) >= FATIGUE_MIN_IMPRESSIONS;
        const flags = [];
        if (enough(current) && enough(previous) && current.frequency >= FATIGUE_FREQ && ctrChange !== null && ctrChange <= -FATIGUE_CTR_DROP) flags.push('fatigue');
        if (enough(current) && current.frequency >= HIGH_FREQ_7D) flags.push('high_frequency');
        return {
          ad_id, name, campaign: campaigns[c].name, campaign_id: campaigns[c].campaign_id, brand: campaigns[c].brand, goal: campaigns[c].goal ?? null, optimization: campaigns[c].optimization ?? null,
          current, previous, ctrChange, flags,
        };
      });
      return {
        available: true, at: q.at, current: q.cur, previous: q.prev, rows,
        rules: { fatigueFrequency: FATIGUE_FREQ, fatigueCtrDrop: FATIGUE_CTR_DROP, minImpressions: FATIGUE_MIN_IMPRESSIONS, highFrequency: HIGH_FREQ_7D },
      };
    },

    // Доля показов Google Ads в поиске (кампании Search и Shopping): последние 7 полных дней и предыдущие 7 — снимок.
    '/api/google/impression-share': (params) => {
      const g = payload.googleSearch ?? null;
      if (!g) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const win = (w) => {
        if (!w) return null;
        const [share, lostBudget, lostRank, top, absTop, impressions, clicks, spend, conversions, revenue] = w;
        return {
          share, lostBudget, lostRank, top, absTop, impressions, clicks, spend, conversions, revenue,
          cpa: conversions > 0 && spend !== null ? spend / conversions : null,
          roas: spend > 0 && revenue !== null ? revenue / spend : null,
        };
      };
      const rows = g.is.filter(([c]) => !f.brand || campaigns[c].brand === f.brand).map(([c, channel, cw, pw]) => ({
        campaign: campaigns[c].name, campaign_id: campaigns[c].campaign_id, brand: campaigns[c].brand, goal: campaigns[c].goal ?? null, channel,
        current: win(cw), previous: win(pw),
      }));
      return { available: true, at: g.at, current: g.cur, previous: g.prev, rows };
    },

    // Диагностика конверсий Google Ads: действия-конверсии (настройки), итоги по досчитанным окнам, досчёт первого дня,
    // проверки и строки по дням. Параметры: category (purchase, download…), action (id), from, to — для строк по дням.
    '/api/google/conversions': (params) => {
      const g = payload.googleConversions ?? null;
      if (!g) return { available: false };
      const end = addDays(g.to, -CONV_LAG_DAYS);
      const recent = { from: addDays(end, -6), to: end };
      const base = { from: addDays(end, -34), to: addDays(end, -7) };
      const sum = () => ({ conversions: 0, value: 0, all: 0, allValue: 0 });
      const acc = g.actions.map(() => ({ recent: sum(), base: sum(), firstConv: 0, laterConv: 0, firstDays: 0 }));
      for (const [d, i, conv, value, all, allValue, first] of g.rows) {
        const a = acc[i];
        const w = d >= recent.from && d <= recent.to ? a.recent : d >= base.from && d <= base.to ? a.base : null;
        if (w) { w.conversions += conv; w.value += value ?? 0; w.all += all; w.allValue += allValue ?? 0; }
        // Досчёт: дни старше 7 суток, у которых записано первое значение.
        if (first !== null && d <= addDays(g.to, -7)) { a.firstConv += first; a.laterConv += conv; a.firstDays++; }
      }
      const r2 = (v) => Math.round(v * 100) / 100;
      const actions = g.actions.map(([account, id, name, category, type, origin, status, primary, inMetric, counting, model, window], i) => {
        const a = acc[i];
        const weekly = { conversions: a.base.conversions / 4, all: a.base.all / 4 };
        return {
          account, id, name, category, type, origin, status, primary, inMetric, counting, model, window,
          recent: { conversions: r2(a.recent.conversions), value: r2(a.recent.value), all: r2(a.recent.all), allValue: r2(a.recent.allValue) },
          baseWeekly: { conversions: r2(weekly.conversions), value: r2(a.base.value / 4), all: r2(weekly.all), allValue: r2(a.base.allValue / 4) },
          change: weekly.all > 0 ? r2(a.recent.all / weekly.all - 1) : null,
          firstDayShare: a.firstDays >= 3 && a.laterConv > 0 ? r2(a.firstConv / a.laterConv) : null,
          firstDays: a.firstDays,
        };
      });
      const checks = [];
      const label = (a) => `${a.name} (${a.category || 'no category'}, ${a.origin || 'unknown source'})`;
      for (const a of actions) {
        const used = a.baseWeekly.all >= CONV_MIN_WEEKLY;
        if (a.status !== 'enabled' && a.recent.all > 0) checks.push({ kind: 'not_enabled', severity: 'warn', action: a.id, text: `${label(a)}: status ${a.status || 'unknown'}, but ${a.recent.all} conversions in the last counted 7 days` });
        if (a.status === 'enabled' && used && a.recent.all === 0) checks.push({ kind: 'stopped', severity: 'error', action: a.id, text: `${label(a)}: 0 conversions in ${recent.from}…${recent.to} vs ${a.baseWeekly.all} a week before` });
        else if (a.status === 'enabled' && used && a.recent.all < CONV_DROP * a.baseWeekly.all) checks.push({ kind: 'drop', severity: 'warn', action: a.id, text: `${label(a)}: ${a.recent.all} conversions in ${recent.from}…${recent.to} vs ${a.baseWeekly.all} a week before (${Math.round(a.change * 100)}%)` });
        if (a.recent.all > 0 && !a.inMetric && a.category === 'purchase') checks.push({ kind: 'purchase_not_in_metric', severity: 'info', action: a.id, text: `${label(a)}: secondary — its ${a.recent.all} purchases are not in the Conversions column and do not steer bidding` });
      }
      const counted = actions.filter((a) => a.category === 'purchase' && a.inMetric && a.recent.conversions > 0);
      if (counted.length > 1) checks.push({ kind: 'purchase_double_count', severity: 'warn', action: counted.map((a) => a.id).join(','), text: `${counted.length} purchase actions count in the Conversions column: ${counted.map((a) => a.name).join('; ')}. One order may be counted more than once` });
      if (!counted.length && actions.some((a) => a.category === 'purchase')) checks.push({ kind: 'no_primary_purchase', severity: 'error', action: '', text: 'No purchase action counted in the Conversions column in the last counted 7 days' });
      for (const a of actions) if (a.firstDayShare !== null && a.category === 'purchase' && a.inMetric) checks.push({ kind: 'lag', severity: 'info', action: a.id, text: `${a.name}: on the next day ${Math.round(a.firstDayShare * 100)}% of the final count is reported (${a.firstDays} days measured); the rest arrives later` });
      const cat = params.get('category');
      const act = params.get('action');
      const from = params.get('from') ?? g.from;
      const to = params.get('to') ?? g.to;
      const daily = g.rows.filter(([d, i]) => d >= from && d <= to && (!cat || g.actions[i][3] === cat) && (!act || g.actions[i][1] === act))
        .map(([date, i, conversions, value, all, allValue, first, firstAll]) => ({ date, action: g.actions[i][1], name: g.actions[i][2], conversions, value, all, allValue, first, firstAll }));
      return { available: true, at: g.at, from: g.from, to: g.to, countedTo: end, recent, base, rules: { lagDays: CONV_LAG_DAYS, dropBelow: CONV_DROP, minWeekly: CONV_MIN_WEEKLY }, actions, checks, daily };
    },

    // Поисковые запросы Google Ads за последние 30 полных дней (снимок): запрос × кампания, статус (added — добавлен
    // ключом, excluded — минус-слово), расход и результат. Запросы с малым числом поисков Google не отдаёт.
    '/api/google/search-terms': (params) => {
      const g = payload.googleSearch ?? null;
      if (!g) return { available: false };
      const f = parseFilters(params, today(), opts);
      if (params.get('partner')) return { available: false, reason: 'partner' };
      const rows = g.terms.filter(([c]) => !f.brand || campaigns[c].brand === f.brand).map(([c, term, status, spend, revenue, conversions, impressions, clicks]) => ({
        term, status, campaign: campaigns[c].name, campaign_id: campaigns[c].campaign_id, brand: campaigns[c].brand,
        spend, revenue, conversions, impressions, clicks,
        ctr: impressions > 0 ? clicks / impressions : null,
        cpa: conversions > 0 && spend !== null ? spend / conversions : null,
        roas: spend > 0 && revenue !== null ? revenue / spend : null,
      }));
      return { available: true, at: g.at, from: g.termsWindow.from, to: g.termsWindow.to, rows };
    },

    // Качество событий Meta (EMQ) по пикселям: оценка 0–10 событий сайта из Conversions API — снимок, без фильтров.
    '/api/meta/emq': () => {
      const e = payload.metaEmq ?? null;
      if (!e) return { available: false };
      return { available: true, at: e.at, pixels: e.pixels };
    },

    '/api/budget': (params) => {
      const t = today();
      const { month, start, end } = parseMonth(params, t);
      const platforms = parsePlatforms(params);
      const brand = parseBrand(params);
      const from = addDays(t, -7) < start ? addDays(t, -7) : start;
      const spend = daily({ from, to: end, platforms, brand }).map((r) => ({ date: r.date, platform: r.platform, spend: r.spend }));
      return computePacing({ month, today: t, minutes: minutesSinceMidnight(now(), TZ), plans: plans(start, platforms, brand), daily: spend, platforms });
    },

    // Освоение по кампаниям: план месяца на кампанию (лист Budget, точное название без учёта регистра и лишних пробелов)
    // → расход кампаний с этим названием на этой платформе, прогноз и статус — как у плана месяца (core/budget.js).
    // unmatched — строки плана, для которых нет кампании с таким названием (опечатка или кампания ещё не создана);
    // unplanned — кампании с расходом в месяце на платформах с планом по кампаниям, но без своей строки плана.
    '/api/budget/campaigns': (params) => {
      const t = today();
      const { month, start, end } = parseMonth(params, t);
      const platforms = parsePlatforms(params);
      const brand = parseBrand(params);
      const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('ro');
      const items = new Map();
      for (const [m, platform, b, amount, name] of payload.budget) {
        if (m !== start || !name || !platforms.includes(platform) || (brand && b !== brand)) continue;
        const key = `${platform}|${norm(name)}`;
        const it = items.get(key) ?? items.set(key, { key: `c${items.size}`, platform, brand: b, campaign: name, plan: 0, ids: new Set(), names: new Set(), match: null, candidates: [] }).get(key);
        it.plan += amount;
      }
      if (!items.size) {
        // Плана на месяц нет — только кампании с расходом (заготовка строк для листа Budget).
        const spent = new Map();
        each({ from: start, to: end, platforms, brand }, (i, c) => {
          if (!(R.s[i] > 0)) return;
          const u = spent.get(c.campaign_id) ?? spent.set(c.campaign_id, { platform: c.platform, campaign: c.name, campaign_id: c.campaign_id, brand: c.brand, spend: 0 }).get(c.campaign_id);
          u.spend += R.s[i];
        });
        return {
          available: false, month: start.slice(0, 7),
          unplanned: [...spent.values()].map((u) => ({ ...u, spend: Math.round(u.spend * 100) / 100 })).sort((a, b) => b.spend - a.spend),
        };
      }
      const list = [...items.values()];
      const planned = new Set(list.map((it) => it.platform));
      const from = addDays(t, -7) < start ? addDays(t, -7) : start;
      // Кампании платформ с планом, у которых есть статистика с 1-го числа (или за 7 дней до сегодня) — кандидаты.
      const active = new Map();
      each({ from, to: end, platforms: [...planned], brand }, (i, c) => { if (!active.has(R.c[i])) active.set(R.c[i], c); });
      // 1) Точное название (без учёта регистра и лишних пробелов). 2) Если точного нет — часть названия: ровно одна
      // активная кампания платформы, в названии которой есть все слова строки плана по порядку, не занятая точным совпадением.
      const owner = new Map(); // индекс кампании → строка плана
      // Точное совпадение — по всем кампаниям (и ещё без расхода в этом месяце), часть названия — только по активным.
      campaigns.forEach((c, ci) => {
        const it = items.get(`${c.platform}|${norm(c.name)}`);
        if (it) { owner.set(ci, it); it.match = 'exact'; }
      });
      const escape = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      for (const it of list) {
        if (it.match) continue;
        const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escape(norm(it.campaign)).replace(/ /g, '\\s*')}($|[^\\p{L}\\p{N}])`, 'u');
        const found = [...active].filter(([ci, c]) => c.platform === it.platform && !owner.has(ci) && re.test(norm(c.name)));
        if (found.length === 1) { owner.set(found[0][0], it); it.match = 'partial'; }
        else it.candidates = found.slice(0, 3).map(([, c]) => c.name);
      }
      for (const [ci, it] of owner) { it.ids.add(campaigns[ci].campaign_id); it.names.add(campaigns[ci].name); }
      const spend = [];
      const unplanned = new Map();
      each({ from, to: end, platforms: [...planned], brand }, (i, c) => {
        const day = days[R.d[i]];
        const it = owner.get(R.c[i]);
        if (it) spend.push({ date: day, platform: it.key, spend: R.s[i] });
        else if (day >= start && R.s[i] > 0) {
          const u = unplanned.get(c.campaign_id) ?? unplanned.set(c.campaign_id, { platform: c.platform, campaign: c.name, campaign_id: c.campaign_id, brand: c.brand, spend: 0 }).get(c.campaign_id);
          u.spend += R.s[i];
        }
      });
      const pacing = computePacing({
        month: start.slice(0, 7), today: t, minutes: minutesSinceMidnight(now(), TZ),
        plans: Object.fromEntries(list.map((it) => [it.key, it.plan])), daily: spend, platforms: list.map((it) => it.key),
      });
      const byKey = new Map(pacing.rows.map((r) => [r.platform, r]));
      const rows = list.map((it) => {
        const { platform: _key, ...p } = byKey.get(it.key);
        return {
          platform: it.platform, campaign: it.campaign, brand: it.brand, matched: Boolean(it.match), match: it.match,
          campaign_ids: [...it.ids], campaign_names: [...it.names], candidates: it.candidates, ...p,
        };
      }).sort((a, b) => b.plan - a.plan);
      return {
        available: true, month: pacing.month, mode: pacing.mode, daysInMonth: pacing.daysInMonth, daysElapsed: pacing.daysElapsed,
        daysRemaining: pacing.daysRemaining, thresholds: pacing.thresholds, total: pacing.total, rows,
        unmatched: rows.filter((r) => !r.matched).map((r) => ({ platform: r.platform, campaign: r.campaign, plan: r.plan, candidates: r.candidates })),
        unplanned: [...unplanned.values()].map((u) => ({ ...u, spend: Math.round(u.spend * 100) / 100 })).sort((a, b) => b.spend - a.spend),
      };
    },

    // Оповещения о расходе (Telegram, collector/src/lib/alerts.js): Meta и Google Ads, расход за сегодня (неполный день).
    // Лимит владельца — месячный план кампании / 30 в день и не больше плана за месяц. Кампания без строки в плане
    // (или плана на месяц нет) — бюджет в день, настроенный в кабинете (кампании или сумма групп; на весь срок —
    // делённый на дни показа); без бюджета — рост к медиане 14 дней. Отдельно — рост бюджета в кабинете за день.
    // Admixer не проверяется (решение владельца 03.12).
    '/api/alerts': () => {
      const t = today();
      const platforms = ALERT_PLATFORMS;
      const k = (c) => `${c.platform}|${c.campaign_id}`;
      const sumBy = (from, to) => {
        const m = new Map();
        each({ from, to, platforms }, (i, c) => {
          const e = m.get(k(c)) ?? m.set(k(c), { platform: c.platform, campaign_id: c.campaign_id, campaign: c.name, spend: 0 }).get(k(c));
          e.spend += R.s[i];
        });
        return m;
      };
      const todaySpend = sumBy(t, t);
      const month = `${t.slice(0, 7)}-01`;
      const mtd = sumBy(month, t);
      const items = [];
      const r2 = (v) => Math.round(v * 100) / 100;
      const add = (o) => items.push({ ...o, today: r2(o.today ?? 0), ...(o.cap !== undefined ? { cap: r2(o.cap) } : {}), ...(o.mtd !== undefined ? { mtd: r2(o.mtd) } : {}) });
      const budgets = payload.campaignBudgets ?? {};
      // Лимит по бюджету в кабинете: true — проверено (есть дневной бюджет), false — бюджета в день нет.
      const budgetCheck = (x, e) => {
        const cap = budgets[x]?.[0];
        if (!(cap > 0)) return false;
        const base = { platform: e.platform, campaign: e.campaign, campaign_id: e.campaign_id, today: e.spend, cap, mtd: mtd.get(x)?.spend ?? 0, budget_kind: budgets[x][2], unplanned: b.available };
        if (e.spend > cap * ALERT_CRITICAL) add({ ...base, kind: 'budget', level: 'critical' });
        else if (e.spend > cap) add({ ...base, kind: 'budget', level: 'warn' });
        return true;
      };
      const b = routes['/api/budget/campaigns'](new URLSearchParams({ month: t.slice(0, 7), platforms: platforms.join(',') }));
      if (b.available) {
        const owned = new Set();
        const byPlatform = new Map(platforms.map((p) => [p, { plan: 0, today: 0, mtd: 0 }]));
        for (const r of b.rows) {
          const keys = r.campaign_ids.map((id) => `${r.platform}|${id}`);
          keys.forEach((x) => owned.add(x));
          const day = keys.reduce((s, x) => s + (todaySpend.get(x)?.spend ?? 0), 0);
          const fact = keys.reduce((s, x) => s + (mtd.get(x)?.spend ?? 0), 0);
          const P = byPlatform.get(r.platform);
          P.plan += r.plan;
          if (!r.matched || r.plan <= 0) continue;
          const cap = r.plan / ALERT_DAYS;
          const base = { platform: r.platform, campaign: r.campaign, plan: r.plan, cap, today: day, mtd: fact };
          if (day > cap * ALERT_CRITICAL) add({ ...base, kind: 'day', level: 'critical' });
          else if (day > cap) add({ ...base, kind: 'day', level: 'warn' });
          if (fact >= r.plan) add({ ...base, kind: 'month', level: 'critical' });
          else if (fact >= r.plan * ALERT_MONTH_WARN) add({ ...base, kind: 'month', level: 'warn' });
        }
        for (const [x, e] of todaySpend) {
          const P = byPlatform.get(e.platform);
          P.today += e.spend;
          if (!owned.has(x) && !budgetCheck(x, e) && e.spend >= ALERT_UNPLANNED_MIN) {
            add({ platform: e.platform, campaign: e.campaign, campaign_id: e.campaign_id, today: e.spend, mtd: mtd.get(x)?.spend ?? 0, kind: 'unplanned', level: 'warn' });
          }
        }
        for (const e of mtd.values()) byPlatform.get(e.platform).mtd += e.spend;
        for (const [platform, P] of byPlatform) {
          if (P.plan <= 0) continue;
          const cap = P.plan / ALERT_DAYS;
          const base = { platform, campaign: null, plan: P.plan, cap, today: P.today, mtd: P.mtd };
          if (P.today > cap * ALERT_CRITICAL) add({ ...base, kind: 'platform_day', level: 'critical' });
          else if (P.today > cap) add({ ...base, kind: 'platform_day', level: 'warn' });
          if (P.mtd >= P.plan) add({ ...base, kind: 'platform_month', level: 'critical' });
        }
      } else {
        // План на месяц не загружен: рост расхода к медиане 14 прошлых дней (с нулями).
        const hist = new Map();
        each({ from: addDays(t, -14), to: addDays(t, -1), platforms }, (i, c) => {
          const m = hist.get(k(c)) ?? hist.set(k(c), new Map()).get(k(c));
          m.set(R.d[i], (m.get(R.d[i]) ?? 0) + R.s[i]);
        });
        for (const [x, e] of todaySpend) {
          if (budgetCheck(x, e)) continue;
          const vals = [...(hist.get(x)?.values() ?? [])];
          while (vals.length < 14) vals.push(0);
          vals.sort((a, c) => a - c);
          const med = (vals[6] + vals[7]) / 2;
          const cap = Math.max(med * ALERT_SPIKE, ALERT_UNPLANNED_MIN);
          if (e.spend > cap) add({ platform: e.platform, campaign: e.campaign, campaign_id: e.campaign_id, today: e.spend, cap, median: r2(med), kind: 'spike', level: e.spend > cap * ALERT_CRITICAL ? 'critical' : 'warn' });
        }
        add({ platform: null, campaign: null, today: 0, kind: 'no_plan', level: 'warn' });
      }
      // Бюджет в кабинете подняли за день (с первого снимка дня) — до перерасхода, пока деньги ещё не потрачены.
      const names = new Map(campaigns.map((c) => [`${c.platform}|${c.campaign_id}`, c.name]));
      for (const [x, [daily, base]] of Object.entries(budgets)) {
        const [platform, campaign_id] = x.split('|');
        if (!platforms.includes(platform) || !(daily > 0) || !(base > 0)) continue;
        if (daily >= base * ALERT_BUDGET_UP && daily - base >= ALERT_BUDGET_UP_MIN) {
          add({ platform, campaign: names.get(x) ?? campaign_id, campaign_id, today: todaySpend.get(x)?.spend ?? 0, cap: daily, base: r2(base), kind: 'budget_up', level: 'warn' });
        }
      }
      for (const it of items) it.key = [it.kind, it.platform ?? '', it.campaign_id ?? it.campaign ?? '', it.level].join('|');
      const order = { critical: 0, warn: 1 };
      items.sort((a, c) => order[a.level] - order[c.level] || c.today - a.today);
      return { date: t, minutes: minutesSinceMidnight(now(), TZ), plan: b.available, month: t.slice(0, 7), items };
    },

    // По месяцам: факт за дни периода, план — за весь месяц.
    '/api/monthly': (params) => {
      const f = parseFilters(params, today(), opts);
      const out = [];
      for (let m = `${f.from.slice(0, 7)}-01`; m <= f.to; m = addMonths(m, 1)) {
        const from = m < f.from ? f.from : m;
        const end = monthEnd(m);
        const to = end > f.to ? f.to : end;
        const t = totals({ ...f, from, to });
        const plan = Object.values(plans(m, f.platforms, f.brand)).reduce((s, v) => s + v, 0);
        out.push({
          month: m,
          partial: from !== m || to !== end,
          ...t.total,
          plan,
          byPlatform: Object.fromEntries(f.platforms.map((p) => [p, t.byPlatform[p].spend])),
        });
      }
      const total = { ...emptySums(), plan: 0, byPlatform: Object.fromEntries(f.platforms.map((p) => [p, 0])) };
      for (const r of out) {
        for (const k of [...SUMS, 'plan']) total[k] += r[k];
        for (const p of f.platforms) total.byPlatform[p] += r.byPlatform[p];
      }
      return { rows: out, total };
    },
  };

  return {
    handle(path, params) {
      const route = routes[path];
      if (!route) throw new BadRequest('Not found');
      if (PARTNER_ROUTES.includes(path) && params.get('partner')) {
        const rest = new URLSearchParams(params);
        rest.delete('partner');
        const partner = parsePartner(params);
        const admixerOnly = String(params.get('platforms') ?? '') === 'admixer';
        if (admixerOnly && !cr) throw new BadRequest('No Admixer creative data');
        return (admixerOnly ? partnerEngine(partner) : adsPartnerEngine(partner)).handle(path, rest);
      }
      return route(params);
    },
  };
}
