// Показатели: подписи, расчёт коэффициентов, форматы, направление «хорошо/плохо».
import * as fmt from './format.js';

const div = (a, b) => (b > 0 ? a / b : null);

export const PLATFORM_LABELS = { meta: 'Meta', google: 'Google Ads', admixer: 'Admixer' };

// Разбивки (Meta: площадка, устройство; Google Ads: устройство, возраст): подписи и цвета значений.
// Цвета — токены палитры дашборда; возрастные группы — оттенки синего по порядку возраста.
export const BREAKDOWN_TOKENS = ['--meta', '--google', '--admixer', '--plan', '--previous'];
export const AGE_ORDER = ['18_24', '25_34', '35_44', '45_54', '55_64', '65_up', 'undetermined'];
const AGE_ALPHA = [1, 0.82, 0.66, 0.52, 0.4, 0.3];

const BREAKDOWN_LABELS = {
  facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Audience Network', messenger: 'Messenger',
  threads: 'Threads', mobile_app: 'Mobile app', mobile_web: 'Mobile web', desktop: 'Desktop', unknown: 'Other',
  mobile: 'Mobile', tablet: 'Tablets', connected_tv: 'TV screens', other: 'Other devices', others: 'Others',
  '18_24': '18–24', '25_34': '25–34', '35_44': '35–44', '45_54': '45–54', '55_64': '55–64', '65_up': '65+',
  undetermined: 'Undetermined',
};
// Подписи, которые зависят от разбивки: у Google Ads «desktop» — компьютеры (как в Google Ads).
// У Meta: пол «unknown» — не указан, возраст «unknown» — неизвестен.
const BREAKDOWN_LABELS_BY_DIM = {
  device: { desktop: 'Computers' },
  gender: { female: 'Women', male: 'Men', unknown: 'Not specified' },
  age: { '13_17': '13–17', unknown: 'Unknown' },
};
const BREAKDOWN_COLORS = {
  facebook: 0, instagram: 1, audience_network: 2, threads: 3, messenger: 4,
  mobile_app: 0, desktop: 1, mobile_web: 2, mobile: 0, others: 1, tablet: 2, connected_tv: 3, other: 4, undetermined: 4,
  female: 0, male: 1,
};

export const breakdownLabel = (v, dim) => BREAKDOWN_LABELS_BY_DIM[dim]?.[v] ?? BREAKDOWN_LABELS[v]
  ?? v.replace(/_/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase());

// Цвет значения: токен палитры и непрозрачность (1 — сплошной).
export function breakdownStyle(v) {
  const age = AGE_ORDER.indexOf(v);
  if (age >= 0 && age < AGE_ALPHA.length) return { token: BREAKDOWN_TOKENS[0], alpha: AGE_ALPHA[age] };
  return { token: BREAKDOWN_TOKENS[BREAKDOWN_COLORS[v] ?? BREAKDOWN_TOKENS.length - 1], alpha: 1 };
}

// kind: sum — суммируется (столбцы, доли); ratio — коэффициент (линии).
// better: up — рост хорош, down — рост плох, neutral — без оценки.
export const METRICS = {
  spend: { label: 'Spend', kind: 'sum', better: 'neutral', format: fmt.money },
  revenue: { label: 'Revenue', kind: 'sum', better: 'up', format: fmt.money },
  roas: { label: 'ROAS', kind: 'ratio', better: 'up', format: fmt.ratio, calc: (s) => div(s.revenue, s.spend) },
  conversions: { label: 'Conversions', kind: 'sum', better: 'up', format: fmt.num },
  cpa: { label: 'CPA', kind: 'ratio', better: 'down', format: fmt.money2, calc: (s) => div(s.spend, s.conversions) },
  impressions: { label: 'Impressions', kind: 'sum', better: 'up', format: fmt.int },
  clicks: { label: 'Clicks', kind: 'sum', better: 'up', format: fmt.int },
  ctr: { label: 'CTR', kind: 'ratio', better: 'up', format: fmt.pct, calc: (s) => div(s.clicks, s.impressions) },
  cpc: { label: 'CPC', kind: 'ratio', better: 'down', format: fmt.money2, calc: (s) => div(s.spend, s.clicks) },
  cpm: { label: 'CPM', kind: 'ratio', better: 'down', format: fmt.money2, calc: (s) => div(s.spend * 1000, s.impressions) },
};

// Shopify (вкладка Shopify): из сумм /api/shopify. Скидки и возвраты — положительными числами, как в
// Looker (в Shopify они со знаком минус). MER — продажи магазина на 1 MDL рекламы, CPO — реклама на заказ.
const abs = (v) => (typeof v === 'number' ? Math.abs(v) : v);
export const SHOPIFY_METRICS = {
  shop_sales: { label: 'Total sales', better: 'up', format: fmt.money, calc: (s) => s.total_sales },
  shop_orders: { label: 'Orders', better: 'up', format: fmt.int, calc: (s) => s.orders },
  shop_aov: { label: 'Avg. order value', better: 'up', format: fmt.money2, calc: (s) => div(s.gross_sales + s.discounts, s.orders) },
  shop_qty: { label: 'Ordered quantity', better: 'up', format: fmt.int, calc: (s) => s.quantity_ordered },
  shop_discounts: { label: 'Discounts', better: 'neutral', format: fmt.money, calc: (s) => abs(s.discounts) },
  shop_customers: { label: 'Customers', better: 'up', format: fmt.int, calc: (s) => s.customers ?? null },
  shop_returns: { label: 'Returns', better: 'down', format: fmt.money, calc: (s) => abs(s.returns) },
  shop_qty_returned: { label: 'Returned quantity', better: 'down', format: fmt.int, calc: (s) => abs(s.quantity_returned) },
  shop_new_customers: { label: 'New customers', better: 'up', format: fmt.int, calc: (s) => s.new_customers },
  shop_sessions: { label: 'Sessions', better: 'up', format: fmt.int, calc: (s) => s.sessions },
  shop_cr: { label: 'Conversion rate', better: 'up', format: fmt.pct, calc: (s) => div(s.sessions_that_completed_checkout, s.sessions) },
  shop_ad_spend: { label: 'Ad spend', better: 'neutral', format: fmt.money, calc: (s) => s.ad_spend },
  shop_mer: { label: 'MER', better: 'up', format: fmt.ratio, calc: (s) => div(s.total_sales, s.ad_spend) },
  shop_cpo: { label: 'Ad cost per order', better: 'down', format: fmt.money2, calc: (s) => div(s.ad_spend, s.orders) },
};

// Omnisend (вкладка Omnisend, push-кампании): из сумм /api/omnisend. Доли — от отправок, как в Looker;
// CTOR — клики от открытий; выручка и заказы — приписанные кампаниям Omnisend.
export const OMNISEND_METRICS = {
  om_campaigns: { label: 'Number of campaigns', better: 'neutral', format: fmt.int, calc: (s) => s.campaigns },
  om_sent: { label: 'Sends', better: 'up', format: fmt.int, calc: (s) => s.sent },
  om_opened: { label: 'Opens', better: 'up', format: fmt.int, calc: (s) => s.opened },
  om_open_rate: { label: 'Open rate', better: 'up', format: fmt.pct, calc: (s) => div(s.opened, s.sent) },
  om_clicked: { label: 'Clicks', better: 'up', format: fmt.int, calc: (s) => s.clicked },
  om_click_rate: { label: 'Click rate', better: 'up', format: fmt.pct, calc: (s) => div(s.clicked, s.sent) },
  om_ctor: { label: 'Click-to-open rate', better: 'up', format: fmt.pct, calc: (s) => div(s.clicked, s.opened) },
  om_unsubscribed: { label: 'Unsubscribes', better: 'down', format: fmt.int, calc: (s) => s.unsubscribed },
  om_unsub_rate: { label: 'Unsubscribe rate', better: 'down', format: fmt.pct, calc: (s) => div(s.unsubscribed, s.sent) },
  om_bounces: { label: 'Bounces', better: 'down', format: fmt.int, calc: (s) => s.failed },
  om_bounce_rate: { label: 'Bounce rate', better: 'down', format: fmt.pct, calc: (s) => div(s.failed, s.sent) },
  om_complaint_rate: { label: 'Complaint rate', better: 'down', format: fmt.pct, calc: (s) => div(s.spam, s.sent) },
  om_orders: { label: 'Orders', better: 'up', format: fmt.int, calc: (s) => s.orders },
  om_revenue: { label: 'Revenue', better: 'up', format: fmt.money, calc: (s) => s.revenue },
  om_rps: { label: 'Revenue per 1,000 sends', better: 'up', format: fmt.money2, calc: (s) => div(s.revenue * 1000, s.sent) },
};

// GA4 (вкладка Blended Data): сессии и покупки сайта; стоимость покупки — расход рекламы
// (Google Ads, Meta, Admixer) на покупку по данным GA4.
export const GA4_METRICS = {
  ga_sessions: { label: 'Sessions', better: 'up', format: fmt.int, calc: (s) => s.sessions },
  ga_purchases: { label: 'Purchases', better: 'up', format: fmt.int, calc: (s) => s.purchases },
  ga_cr: { label: 'Conversion rate', better: 'up', format: fmt.pct, calc: (s) => div(s.purchases, s.sessions) },
  ga_revenue: { label: 'Purchase revenue', better: 'up', format: fmt.money, calc: (s) => s.revenue },
  ga_aov: { label: 'Avg. purchase value', better: 'up', format: fmt.money2, calc: (s) => div(s.revenue, s.purchases) },
  ga_cpp: { label: 'Ad cost per purchase', better: 'down', format: fmt.money2, calc: (s) => div(s.ad_spend, s.purchases) },
};

// Search Console (вкладка SEO): из сумм /api/gsc; средняя позиция — взвешенная по показам (pos — позиция × показы),
// меньше — лучше. Запросы — среднее число уникальных запросов за месяц.
const position = (v) => (Number.isFinite(v) ? fmt.num(Math.round(v * 10) / 10) : fmt.DASH);
export const GSC_METRICS = {
  gsc_clicks: { label: 'Clicks', better: 'up', format: fmt.int, calc: (s) => s.clicks },
  gsc_impressions: { label: 'Impressions', better: 'up', format: fmt.int, calc: (s) => s.impressions },
  gsc_ctr: { label: 'CTR', better: 'up', format: fmt.pct, calc: (s) => div(s.clicks, s.impressions) },
  gsc_position: { label: 'Average position', better: 'down', format: position, calc: (s) => div(s.pos, s.impressions) },
  gsc_queries: { label: 'Queries / month', better: 'up', format: fmt.int, calc: (s) => s.queries ?? null },
};

// Data Edge (вкладка SMS / Viber): из сумм /api/dataedge. Доставка — от отправленных, прочтение (только Viber) —
// от доставленных; CTR — переходы ÷ отправлено (только рассылки с данными о переходах — кампании из таблицы); стоимость — в MDL по курсу НБМ (у Viber — оценка: цена сообщения × отправлено).
export const DATAEDGE_METRICS = {
  de_mailings: { label: 'Mailings', better: 'neutral', format: fmt.int, calc: (s) => s.mailings },
  de_sent: { label: 'Sent', better: 'up', format: fmt.int, calc: (s) => s.sent },
  de_delivered: { label: 'Delivered', better: 'up', format: fmt.int, calc: (s) => s.delivered },
  de_delivery_rate: { label: 'Delivery rate', better: 'up', format: fmt.pct, calc: (s) => div(s.delivered, s.sent) },
  de_read: { label: 'Read (Viber)', better: 'up', format: fmt.int, calc: (s) => s.read },
  de_read_rate: { label: 'Read rate (Viber)', better: 'up', format: fmt.pct, calc: (s) => div(s.read, s.viberDelivered ?? s.delivered) },
  de_clicks: { label: 'Clicks', better: 'up', format: fmt.int, calc: (s) => (s.clickSent ? s.clicks : null) },
  de_ctr: { label: 'CTR', better: 'up', format: fmt.pct, calc: (s) => (s.clickSent ? div(s.clicks, s.clickSent) : null) },
  de_cost: { label: 'Cost', better: 'neutral', format: fmt.money, calc: (s) => s.cost },
  de_cpc: { label: 'Cost per click', better: 'down', format: fmt.money2, calc: (s) => (s.clicks ? div(s.cost, s.clicks) : null) },
  de_cpd: { label: 'Cost per delivered', better: 'down', format: fmt.money2, calc: (s) => div(s.cost, s.delivered) },
};

// OneSignal (вкладка App push): отправлено — принято серверами Apple / Google; получено — подтверждённые доставки
// (их считает приложение); клики — открытия пуша; CTR — клики ÷ отправлено.
export const ONESIGNAL_METRICS = {
  os_messages: { label: 'Messages', better: 'neutral', format: fmt.int, calc: (s) => s.messages },
  os_sent: { label: 'Sent', better: 'up', format: fmt.int, calc: (s) => s.sent },
  os_received: { label: 'Confirmed delivered', better: 'up', format: fmt.int, calc: (s) => s.received },
  os_receive_rate: { label: 'Confirmed delivery rate', better: 'up', format: fmt.pct, calc: (s) => div(s.received, s.sent) },
  os_clicks: { label: 'Clicks', better: 'up', format: fmt.int, calc: (s) => s.clicks },
  os_ctr: { label: 'CTR', better: 'up', format: fmt.pct, calc: (s) => div(s.clicks, s.sent) },
  os_fail_rate: { label: 'Not delivered', better: 'down', format: fmt.pct, calc: (s) => div(s.undelivered, s.sent + s.undelivered) },
  os_ios_ctr: { label: 'iOS CTR', better: 'up', format: fmt.pct, calc: (s) => div(s.iosClicks, s.iosSent) },
  os_android_ctr: { label: 'Android CTR', better: 'up', format: fmt.pct, calc: (s) => div(s.androidClicks, s.androidSent) },
};

// Google Карты (вкладка Google Maps): показы — уникальные пользователи за день (Карты и Поиск, телефон и компьютер);
// действия — переходы на сайт, нажатия «Позвонить», маршруты, сообщения; рейтинг — снимок на конец периода.
const stars = (v) => (Number.isFinite(v) ? `${fmt.num(Math.round(v * 100) / 100)} ★` : fmt.DASH);
export const MAPS_METRICS = {
  gbp_impressions: { label: 'Views on Google', better: 'up', format: fmt.int, calc: (s) => s.impressions },
  gbp_maps: { label: 'Views on Maps', better: 'up', format: fmt.int, calc: (s) => s.maps },
  gbp_search: { label: 'Views in Search', better: 'up', format: fmt.int, calc: (s) => s.search },
  gbp_website: { label: 'Website clicks', better: 'up', format: fmt.int, calc: (s) => s.website },
  gbp_calls: { label: 'Call clicks', better: 'up', format: fmt.int, calc: (s) => s.calls },
  gbp_directions: { label: 'Direction requests', better: 'up', format: fmt.int, calc: (s) => s.directions },
  gbp_actions: { label: 'Actions', better: 'up', format: fmt.int, calc: (s) => s.actions },
  gbp_action_rate: { label: 'Action rate', better: 'up', format: fmt.pct, calc: (s) => div(s.actions, s.impressions) },
  gbp_locations: { label: 'Open pharmacies', better: 'neutral', format: fmt.int, calc: (s) => s.locations ?? null },
  gbp_rating: { label: 'Average rating', better: 'up', format: stars, calc: (s) => s.rating ?? null },
  gbp_reviews_total: { label: 'Reviews, total', better: 'up', format: fmt.int, calc: (s) => s.reviewsTotal ?? null },
  gbp_new_reviews: { label: 'New reviews', better: 'up', format: fmt.int, calc: (s) => s.newReviews },
  gbp_new_stars: { label: 'New reviews rating', better: 'up', format: stars, calc: (s) => div(s.starsSum, s.newReviews) },
  gbp_reply_rate: { label: 'Reply rate', better: 'up', format: fmt.pct, calc: (s) => div(s.replied, s.newReviews) },
  gbp_posts: { label: 'Posts', better: 'neutral', format: fmt.int, calc: (s) => s.posts },
};

// Ahrefs (вкладка SEO): позиции Rank Tracker (средняя — меньше лучше), доля видимости (в процентах), сила сайта —
// оценки Ahrefs по месяцам.
const plainPct = (v) => (Number.isFinite(v) ? `${fmt.num(Math.round(v * 10) / 10)}%` : fmt.DASH);
export const AHREFS_METRICS = {
  ah_avg_pos: { label: 'Avg. position', better: 'down', format: position, calc: (s) => s.avgPos ?? null },
  ah_top3: { label: 'Top 3', better: 'up', format: fmt.int, calc: (s) => s.top3 },
  ah_top10: { label: 'Top 10', better: 'up', format: fmt.int, calc: (s) => s.top3 + s.top4_10 },
  ah_sov: { label: 'Share of voice', better: 'up', format: plainPct, calc: (s) => s.sov ?? null },
  ah_ai: { label: 'In AI Overviews', better: 'up', format: fmt.int, calc: (s) => s.aiOverview },
  ah_dr: { label: 'Domain Rating', better: 'up', format: fmt.num, calc: (s) => s.dr },
  ah_refdomains: { label: 'Referring domains', better: 'up', format: fmt.int, calc: (s) => s.refdomains },
  ah_traffic: { label: 'Organic traffic (est.)', better: 'up', format: fmt.int, calc: (s) => s.traffic },
  ah_keywords: { label: 'Ranking keywords', better: 'up', format: fmt.int, calc: (s) => (s.top3 ?? 0) + (s.top4_10 ?? 0) + (s.top11 ?? 0) },
};

// Показатель вкладок Shopify, Omnisend, SEO, SMS / Viber и раздела GA4 по ключу.
export const extraMetric = (key) => SHOPIFY_METRICS[key] ?? OMNISEND_METRICS[key] ?? GA4_METRICS[key] ?? GSC_METRICS[key] ?? DATAEDGE_METRICS[key] ?? AHREFS_METRICS[key] ?? MAPS_METRICS[key] ?? ONESIGNAL_METRICS[key];
export const shopifyValue = (key, sums) => (sums ? extraMetric(key).calc(sums) ?? null : null);

export const KPI_ORDER = ['spend', 'revenue', 'roas', 'conversions', 'cpa', 'impressions', 'clicks', 'ctr', 'cpc', 'cpm'];
export const SUM_METRICS = KPI_ORDER.filter((k) => METRICS[k].kind === 'sum');
export const BUBBLE_METRICS = ['cpa', 'roas', 'ctr', 'cpc', 'cpm'];

export function value(key, sums) {
  if (!sums) return null;
  const m = METRICS[key];
  return m.calc ? m.calc(sums) : sums[key];
}

export function format(key, v) {
  return METRICS[key].format(v);
}

// Изменение к прошлому периоду (доля): null, если сравнивать не с чем.
export function delta(cur, prev) {
  if (typeof cur !== 'number' || typeof prev !== 'number' || !Number.isFinite(cur) || !Number.isFinite(prev)) return null;
  if (prev === 0) return null;
  return (cur - prev) / Math.abs(prev);
}

export function tone(key, d) {
  if (d === null || d === 0 || Math.abs(d) < 0.0005) return 'neutral';
  const better = (METRICS[key] ?? extraMetric(key)).better;
  if (better === 'neutral') return 'neutral';
  return (d > 0) === (better === 'up') ? 'good' : 'bad';
}

// Ошибки источников в шапке: один чип на платформу. У Meta до 13 разбивок, и при сбое на стороне Meta падают
// все сразу — раньше это было 9–10 одинаковых чипов. Данные моложе SOURCE_DELAY_HOURS — «delayed» (жёлтый:
// разовый сбой платформы, сборщик повторит сам в следующем запуске), старше или без удачной загрузки — «error»
// (красный). Возраст группы — по самому старому «as of» среди её упавших источников (решение владельца 14.12).
export const SOURCE_DELAY_HOURS = 3;
const SOURCE_GROUPS = { meta: 'Meta', google: 'Google Ads', admixer: 'Admixer', shopify: 'Shopify', dataedge: 'Data Edge', ga4: 'GA4' };

export function sourceAlerts(sources, now = Date.now()) {
  const groups = new Map();
  for (const s of sources ?? []) {
    const prefix = String(s.source).split('_')[0];
    const key = SOURCE_GROUPS[prefix] ? prefix : s.source;
    if (!groups.has(key)) groups.set(key, { key, label: SOURCE_GROUPS[prefix] ?? s.label, total: 0, failed: [] });
    const g = groups.get(key);
    g.total += 1;
    if (s.state === 'error') g.failed.push({ label: s.label, lastOkAt: s.lastOkAt ?? null });
  }
  const alerts = [];
  for (const g of groups.values()) {
    if (!g.failed.length) continue;
    const times = g.failed.map((s) => (s.lastOkAt ? Date.parse(s.lastOkAt) : NaN));
    const asOf = times.some(Number.isNaN) ? null : Math.min(...times);
    const level = asOf !== null && now - asOf < SOURCE_DELAY_HOURS * 3_600_000 ? 'delayed' : 'error';
    alerts.push({ key: g.key, label: g.label, level, asOf: asOf === null ? null : new Date(asOf).toISOString(), total: g.total, failed: g.failed });
  }
  // Красные — первыми.
  return alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
}
