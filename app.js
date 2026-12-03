'use strict';
// Portal: device list on the left, map on the right. Clicking a device shows where it
// is (latest fix) and the path it made on the chosen day.

const TZ = 'America/Sao_Paulo';
const REFRESH_MS = 5 * 60 * 1000;
// Collector cadence (pg_cron */15) and the silence after which it counts as late; same
// rule as the collector-health endpoint.
const COLLECT_EVERY_MIN = 15;
const COLLECT_LATE_MIN = 35;
// Brazil has had no daylight saving time since 2019, so a day in Brasília is a fixed
// -03:00 window.
const BRASILIA_OFFSET = '-03:00';

const { createClient } = window.supabase;
const db = createClient(window.APP_CONFIG.supabaseUrl, window.APP_CONFIG.supabaseKey);

const $ = (id) => document.getElementById(id);

const state = {
  devices: [],        // rows of devices merged with their latest position
  selectedId: null,
  map: null,
  layer: null,        // markers/paths currently drawn
  refreshTimer: null,
  // Bumped on every draw; a response belonging to an older draw is dropped, so clicking
  // quickly between people never paints one person's day under another's name.
  drawSeq: 0,
  stopMarkers: [],    // map markers, same order as the timeline
  activeStop: null,
  rangeClipped: false, // the chosen period was cut to MAX_RANGE_DAYS
  showOutliers: false, // draw the misreadings that splitOutliers hid
  focusAt: null,       // instant to highlight after the next day draw (from an alert)
  userEmail: null,
  customersLayer: null, // ERP customers; stays on the map while people are browsed
  customersButton: null,
};

// ---------- formatting ----------

const dateTimeFmt = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const timeFmt = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }); // yyyy-mm-dd
const dayLabelFmt = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TZ, weekday: 'long', day: '2-digit', month: '2-digit',
});

// "2026-10-20" -> "20/10, segunda-feira". Noon keeps the date safe from the offset.
function dayLabel(day) {
  const parts = dayLabelFmt.formatToParts(new Date(`${day}T12:00:00${BRASILIA_OFFSET}`));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('day')}/${get('month')}, ${get('weekday')}`;
}

function today() {
  return dayFmt.format(new Date());
}

function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `há ${h} h`;
  return `há ${Math.floor(h / 24)} dia(s)`;
}

const minutesSince = (iso) => (Date.now() - new Date(iso).getTime()) / 60000;

// "hoje, 15:28" / "ontem, 15:28" / "03/11, 15:28".
function sinceLabel(iso) {
  const day = dayFmt.format(new Date(iso));
  const time = timeFmt.format(new Date(iso));
  if (day === today()) return `hoje, ${time}`;
  if (day === addDays(today(), -1)) return `ontem, ${time}`;
  return `${dateTimeFmt.format(new Date(iso)).slice(0, 5)}, ${time}`;
}

// Connection and location are separate facts. A phone can be talking to the MDM and
// still have no new location (with the Passive provider it only gets one when another
// app uses GPS), which must not read as "the portal stopped updating".
// Thresholds set by the client (2026-11-04), checked in this order:
// old   = no contact with the MDM for more than 1 h (off, no signal, no internet)
// stale = in contact, but the last location is more than 3 h old
// fresh = in contact and located within the last 3 h
const CONTACT_OK_MIN = 60;
const LOCATION_FRESH_MIN = 3 * 60;

function deviceStatus(d) {
  const fix = d.latest?.fix_time;
  const contact = d.last_contact_at;
  if (!contact || minutesSince(contact) > CONTACT_OK_MIN) {
    return {
      kind: 'old',
      text: contact ? `Sem comunicação ${ago(contact)}` : 'Sem comunicação registrada',
      hint: 'O celular não fala com o MDM desde esse horário: pode estar desligado, sem sinal ou sem internet.',
    };
  }
  if (fix && minutesSince(fix) <= LOCATION_FRESH_MIN) {
    return { kind: 'fresh', text: `Localização atualizada · ${ago(fix)}` };
  }
  return {
    kind: 'stale',
    text: fix ? `Conectado · sem nova localização desde ${sinceLabel(fix)}` : 'Conectado · ainda sem localização',
    hint: 'O celular está se comunicando com o MDM, mas não registrou uma nova localização desde esse horário.',
  };
}

// collaborator is a manual override in the database; normally the name comes from the
// device's tag in the MDM.
// The MDM tags come as "Alex Silva - VENDAS", "Diego - vendas", "RICARDO MARCOS - VENDAS":
// every phone is a salesperson's, so the department suffix is dropped and all-caps names
// are shown in title case, for one consistent list.
function tidyName(name) {
  const base = name.replace(/\s*[-–]\s*vendas\s*$/i, '').trim() || name;
  if (base !== base.toUpperCase()) return base;
  return base.toLowerCase().replace(/(^|\s)(\p{L})/gu, (m, sp, ch) => sp + ch.toUpperCase());
}

function deviceName(d) {
  if (d.collaborator) return d.collaborator;
  return d.mdm_tags ? tidyName(d.mdm_tags) : d.model || `Aparelho ${d.id}`;
}

function initials(name) {
  const words = name.split(/\s+/).filter((w) => /\p{L}/u.test(w));
  return ((words[0]?.[0] || '') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase() || '?';
}

// Salespeople on the overview map: a round badge with initials, coloured by situation,
// so they never read as the (blue, square) customer pins.
function deviceIcon(d) {
  const kind = deviceStatus(d).kind;
  return L.divIcon({
    className: `device-pin ${kind}`,
    html: `<span>${initials(deviceName(d))}</span>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -16],
  });
}

// The top navigation: which screen is in front (the map when none of the others is).
function syncNav() {
  const open = ['visits', 'alerts', 'admin'].find((id) => !$(id).hidden) || 'map';
  for (const b of document.querySelectorAll('.nav-item')) {
    if (b.dataset.screen === open) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, attrs);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

// ---------- data ----------

async function loadDevices() {
  const [devices, latest, runs, okRuns] = await Promise.all([
    db.from('devices').select('id, model, imei, collaborator, mdm_tags, online_status, last_contact_at, battery_percent, battery_at'),
    db.from('latest_positions').select('device_id, fix_time, latitude, longitude, provider'),
    db.from('collector_runs').select('started_at, error').order('id', { ascending: false }).limit(1),
    db.from('collector_runs').select('finished_at')
      .is('error', null).not('finished_at', 'is', null)
      .order('finished_at', { ascending: false }).limit(1),
  ]);
  const failed = [devices, latest, runs, okRuns].find((r) => r.error);
  if (failed) throw failed.error;

  const byDevice = new Map(latest.data.map((p) => [p.device_id, p]));
  state.devices = devices.data
    .map((d) => ({ ...d, latest: byDevice.get(d.id) || null }))
    .sort((a, b) => deviceName(a).localeCompare(deviceName(b), 'pt-BR', { sensitivity: 'base' }));

  renderCollectorStatus(runs.data[0], okRuns.data[0]);
}

// Header line that tells the directors whether what they see is current: when the
// collector last ran, when it runs next, and loudly when it is late or failing.
function renderCollectorStatus(lastRun, lastOk) {
  const status = $('collector-status');
  status.className = 'collector-status';
  status.title = `O portal busca as posições no MDM a cada ${COLLECT_EVERY_MIN} minutos.`;
  if (!lastRun) {
    status.textContent = 'Nenhuma coleta registrada ainda';
    status.classList.add('late');
    return;
  }

  const lastOkAt = lastOk ? new Date(lastOk.finished_at) : null;
  const silentMin = lastOkAt ? (Date.now() - lastOkAt.getTime()) / 60000 : Infinity;
  if (silentMin > COLLECT_LATE_MIN) {
    status.textContent = lastOkAt
      ? `Coleta atrasada · última às ${timeFmt.format(lastOkAt)}`
      : 'Coleta sem sucesso até agora';
    status.classList.add('late');
    return;
  }

  const startedAt = new Date(lastRun.started_at);
  if (lastRun.error) {
    status.textContent = `Última coleta com erro · ${timeFmt.format(startedAt)}`;
    status.classList.add('failed');
    return;
  }

  const slot = COLLECT_EVERY_MIN * 60000;
  const next = new Date(Math.floor(startedAt.getTime() / slot) * slot + slot);
  status.textContent = `Coleta às ${timeFmt.format(startedAt)} · próxima ~${timeFmt.format(next)}`;
}

// The API returns at most 1000 rows per request; a month of one phone reporting every
// 15 min is ~3000, so the range is read page by page.
const PAGE_SIZE = 1000;

async function loadRange(deviceId, fromDay, toDay) {
  const from = new Date(`${fromDay}T00:00:00${BRASILIA_OFFSET}`);
  const to = new Date(new Date(`${toDay}T00:00:00${BRASILIA_OFFSET}`).getTime() + DAY_MS);
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db
      .from('positions')
      .select('fix_time, latitude, longitude, provider')
      .eq('device_id', deviceId)
      .gte('fix_time', from.toISOString())
      .lt('fix_time', to.toISOString())
      .order('fix_time')
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

// Active ERP customers with a geocoded address (filled by scripts/import-customers.js).
async function loadCustomers() {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db
      .from('customers')
      .select('erp_code, trade_name, legal_name, street, street_number, district, city, state, postal_code, sales_rep_code, sales_rep_name, last_order_on, latitude, longitude, geocode_level')
      .not('latitude', 'is', null)
      .order('erp_code')
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

// ---------- period (De / Até) ----------

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 31;

function addDays(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function daysBetween(fromDay, toDay) {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS) + 1;
}

function listDays(fromDay, toDay) {
  const days = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) days.push(day);
  return days;
}

// Reads the two fields and makes them coherent (order, no future, at most 31 days).
// Returns { from, to, clipped }.
function readRange() {
  const now = today();
  let from = $('day').value || now;
  let to = $('day-to').value || from;
  if (to > now) to = now;
  if (from > now) from = now;
  if (from > to) [from, to] = [to, from];
  // Remembered until the next draw reports it: the fields are fixed in place here, so a
  // second read would no longer see that the period was cut.
  if (daysBetween(from, to) > MAX_RANGE_DAYS) {
    from = addDays(to, -(MAX_RANGE_DAYS - 1));
    state.rangeClipped = true;
  }
  const clipped = state.rangeClipped;
  $('day').value = from;
  $('day-to').value = to;
  $('day-to').min = from;
  $('day-next').disabled = to >= now;
  $('day-today').disabled = from === now && to === now;
  return { from, to, clipped };
}

function rangeIncludesToday() {
  return $('day-to').value === today();
}

// ---------- rendering ----------

function renderList() {
  const list = $('device-list');
  list.replaceChildren();
  $('devices-status').hidden = state.devices.length > 0;
  $('devices-status').textContent = 'Nenhum aparelho coletado ainda.';

  for (const d of state.devices) {
    const status = deviceStatus(d);
    const contact = d.last_contact_at ? `Contato ${ago(d.last_contact_at)}` : 'Sem contato registrado';
    // The card stays short (who, situation, last contact); battery and hardware details
    // live in the selected salesperson's view.
    const btn = el('button', { type: 'button', className: `device${d.id === state.selectedId ? ' selected' : ''}` },
      el('span', { className: 'device-name' }, el('span', { className: `dot ${status.kind}` }), deviceName(d)),
      el('span', { className: `device-status ${status.kind}`, title: status.hint || '' }, status.text),
      el('span', { className: 'device-meta' }, contact),
    );
    btn.addEventListener('click', () => selectDevice(d.id));
    list.append(el('li', {}, btn));
  }
}

function popupContent(d, p, label) {
  return el('div', { className: 'popup' },
    el('strong', {}, deviceName(d)),
    el('div', {}, `${label}: ${dateTimeFmt.format(new Date(p.fix_time))}`),
    el('div', { className: 'muted' }, `Fonte: ${p.provider || '—'} · ${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`),
    el('a', {
      href: `https://www.google.com/maps?q=${p.latitude},${p.longitude}`,
      target: '_blank',
      rel: 'noopener',
    }, 'Abrir no Google Maps'),
  );
}

// ---------- customers ----------

// New key on 02/12/2026: the old one was saved as "on" by every page load, and the
// layer now starts off.
const CUSTOMERS_PREF = 'portal.customersOn';
// How close the pin is to the real address; OpenStreetMap rarely has building numbers in
// Brazil, so "rua" is the usual case and is drawn as precise.
const CUSTOMER_LEVEL = {
  numero: 'Posição no número do endereço',
  rua: 'Posição na rua (número não localizado)',
  cep: 'Posição aproximada pelo CEP',
  cidade: 'Endereço não localizado: posição no centro da cidade',
};

function customerAddress(c) {
  const street = [c.street, c.street_number].filter(Boolean).join(', ');
  return [street, c.district, `${c.city} - ${c.state}`, c.postal_code].filter(Boolean).join(' · ');
}

const dateBr = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');

// Billing figures (last sale, 12-month sales) are kept in the database but not shown in
// the portal (client's request, 04/12/2026).
function customerTooltip(c) {
  return el('div', { className: 'customer-tooltip' },
    el('strong', {}, c.trade_name || c.legal_name || c.erp_code),
    el('div', {}, [c.district, c.city].filter(Boolean).join(', ')),
  );
}

function customerPopup(c) {
  return el('div', { className: 'popup' },
    el('strong', {}, c.trade_name || c.legal_name || c.erp_code),
    c.legal_name && c.legal_name !== c.trade_name ? el('div', { className: 'muted' }, c.legal_name) : null,
    el('div', {}, customerAddress(c)),
    el('div', {}, `Vendedor: ${c.sales_rep_name || '—'} · Último pedido: ${dateBr(c.last_order_on)}`),
    el('div', { className: 'muted' }, `${CUSTOMER_LEVEL[c.geocode_level] || ''} · Código ${c.erp_code}`),
    el('a', {
      href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(customerAddress(c))}`,
      target: '_blank',
      rel: 'noopener',
    }, 'Abrir endereço no Google Maps'),
  );
}

// Off unless the person turned it on: a thousand pins crowd the map (client's request,
// 02/12/2026), so customers show only on demand.
function readCustomersPref() {
  try { return localStorage.getItem(CUSTOMERS_PREF) === 'on'; } catch { return false; }
}

function saveCustomersPref(show) {
  try { localStorage.setItem(CUSTOMERS_PREF, show ? 'on' : 'off'); } catch { /* private mode */ }
}

// Storefront glyph inside the customer pin (static markup, no ERP data).
const STORE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 4h16l1.5 5a3 3 0 0 1-5 2.2 3 3 0 0 1-5 0 3 3 0 0 1-5 0A3 3 0 0 1 2.5 9L4 4Zm1 9.4V20h5v-4h4v4h5v-6.6a5 5 0 0 1-3.5-.4 5 5 0 0 1-5 0 5 5 0 0 1-5 .4Z"/></svg>';

// One colour for every customer (the blue/orange split by invoiced sales was removed
// with the billing figures, 04/12/2026). Light and dashed = the position is only approximate.
const customerIcons = {};
for (const precise of [true, false]) {
  const className = ['customer-pin', precise ? '' : 'approx'].filter(Boolean).join(' ');
  customerIcons[precise] = L.divIcon({ className, html: STORE_SVG, iconSize: [26, 26], iconAnchor: [13, 13] });
}

// Nearby customers merge into a numbered bubble when zoomed out; from street level
// (zoom 14) every customer is its own pin.
function customerCluster(cluster) {
  const n = cluster.getChildCount();
  const size = n < 10 ? 34 : n < 100 ? 40 : 48;
  return L.divIcon({
    className: 'customer-cluster',
    html: `<span>${n}</span>`,
    iconSize: [size, size],
  });
}

function setupCustomersLayer() {
  // Own pane between paths (400) and the salespeople's markers (600): customers never
  // cover where a person was.
  state.map.createPane('customers').style.zIndex = 550;
  state.customersLayer = L.markerClusterGroup({
    clusterPane: 'customers',
    iconCreateFunction: customerCluster,
    disableClusteringAtZoom: 14,
    maxClusterRadius: 50,
    showCoverageOnHover: false,
    spiderfyOnMaxZoom: false,
    chunkedLoading: true,
  });
  // A single on/off button on the map instead of Leaflet's layers checkbox.
  const CustomersButton = L.Control.extend({
    options: { position: 'topright' },
    onAdd() {
      const btn = L.DomUtil.create('button', 'customers-toggle');
      btn.type = 'button';
      btn.hidden = true; // until the customers are loaded
      btn.setAttribute('aria-pressed', 'false');
      btn.innerHTML = `${STORE_SVG}<span class="customers-toggle-label">Clientes</span><span class="customers-toggle-count"></span>`;
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, 'click', () => setCustomersVisible(!state.map.hasLayer(state.customersLayer)));
      return btn;
    },
  });
  state.customersButton = new CustomersButton().addTo(state.map).getContainer();
}

// remember=false: shown for one look (a visit opened on the map), not as a preference.
function setCustomersVisible(show, remember = true) {
  if (show) state.customersLayer.addTo(state.map);
  else state.customersLayer.remove();
  const btn = state.customersButton;
  btn.setAttribute('aria-pressed', String(show));
  btn.title = show ? 'Esconder os clientes do mapa' : 'Mostrar os clientes ativos no mapa';
  if (remember) saveCustomersPref(show);
}

async function showCustomers() {
  let customers;
  try {
    customers = await loadCustomers();
  } catch (err) {
    console.error('clientes:', err);
    return; // the tracking itself keeps working without the customers layer
  }
  state.customersLayer.clearLayers();
  const markers = customers.map((c) => {
    const precise = c.geocode_level === 'numero' || c.geocode_level === 'rua';
    return L.marker([c.latitude, c.longitude], {
      pane: 'customers',
      icon: customerIcons[precise],
      title: c.trade_name || c.erp_code,
    })
      // An element, not a string: Leaflet puts strings in as HTML, and names come from the ERP.
      .bindTooltip(customerTooltip(c), { direction: 'top', offset: [0, -12] })
      .bindPopup(() => customerPopup(c));
  });
  state.customersLayer.addLayers(markers);
  const btn = state.customersButton;
  btn.hidden = !customers.length;
  if (!customers.length) return;
  btn.querySelector('.customers-toggle-count').textContent = customers.length;
  setCustomersVisible(readCustomersPref());
}

function clearMap() {
  if (state.layer) state.layer.remove();
  state.layer = L.featureGroup().addTo(state.map);
}

function fit(points) {
  if (points.length === 1) state.map.setView(points[0], 16);
  else if (points.length > 1) state.map.fitBounds(points, { padding: [56, 56], maxZoom: 17 });
}

function showNotice(title, text, action) {
  $('map-notice-title').textContent = title;
  $('map-notice-text').textContent = text;
  const button = $('map-notice-action');
  button.hidden = !action;
  if (action) {
    button.textContent = action.label;
    button.onclick = action.onClick;
  }
  $('map-notice').hidden = false;
  $('map').parentElement.classList.add('dimmed');
}

function hideNotice() {
  $('map-notice').hidden = true;
  $('map').parentElement.classList.remove('dimmed');
}

function showAll() {
  state.selectedId = null;
  state.drawSeq += 1; // a day still loading must not land on the overview
  $('toolbar').hidden = true;
  hideNotice();
  hideTimeline();
  renderList();
  clearMap();
  const points = [];
  for (const d of state.devices) {
    if (!d.latest) continue;
    const ll = [d.latest.latitude, d.latest.longitude];
    points.push(ll);
    L.marker(ll, { title: deviceName(d), icon: deviceIcon(d), riseOnHover: true })
      .bindPopup(() => popupContent(d, d.latest, 'Última posição'))
      .on('click', () => selectDevice(d.id))
      .addTo(state.layer);
  }
  fit(points);
}

function setSummary(text, isError = false) {
  const summary = $('day-summary');
  summary.textContent = text;
  summary.classList.toggle('error-text', isError);
}

async function selectDevice(id) {
  state.selectedId = id;
  renderList();
  const d = state.devices.find((x) => x.id === id);
  $('toolbar').hidden = false;
  $('selected-name').textContent = deviceName(d);
  renderDeviceDetails(d);
  await drawDayOrReport(d);
}

// Battery and hardware of the selected phone, kept out of the list cards.
function renderDeviceDetails(d) {
  const items = [];
  if (d.battery_percent !== null && d.battery_percent !== undefined) {
    // Android tends to throttle GPS on low battery, so a low level is worth flagging.
    const value = el('dd', { className: d.battery_percent <= 20 ? 'battery battery-low' : 'battery' },
      `${d.battery_percent}%`, d.battery_at ? el('span', { className: 'muted' }, ` · lida ${sinceLabel(d.battery_at)}`) : null);
    items.push(['Bateria', value]);
  }
  items.push(['Último contato', d.last_contact_at ? `${ago(d.last_contact_at)} (${sinceLabel(d.last_contact_at)})` : 'nenhum registrado']);
  if (d.model) items.push(['Modelo', d.model]);
  if (d.imei) items.push(['IMEI', d.imei]);
  items.push(['ID no MDM', String(d.id)]);

  const list = $('device-details');
  list.replaceChildren(...items.map(([label, value]) => el('div', {},
    el('dt', {}, label),
    value instanceof HTMLElement ? value : el('dd', {}, value))));
}

async function drawDayOrReport(d, options) {
  try {
    await drawDay(d, options);
  } catch (err) {
    console.error(err);
    setSummary('Não foi possível carregar o trajeto. Tente de novo em instantes.', true);
  }
}

// keepView: background refresh of the day on screen; redraw without moving the map or
// popping a popup over what the director is looking at.
async function drawDay(d, { keepView = false } = {}) {
  const seq = ++state.drawSeq;
  const { from, to, clipped } = readRange();
  state.rangeClipped = false;
  if (!keepView) setSummary('Carregando…');
  const positions = await loadRange(d.id, from, to);
  if (seq !== state.drawSeq) return;
  clearMap();
  hideNotice();

  if (positions.length === 0) {
    hideTimeline();
    drawEmptyDay(d, from, to);
    return;
  }

  // Indoor misreadings ("hotel → 16 km away → hotel") are left out of the timeline, the
  // stops and the km; they stay in the database and can be shown on request.
  // Daytime hops while parked are "doubtful": left out of the stops too, but always drawn
  // and noted at the stop they interrupted.
  const { kept, outliers, doubtful } = window.Stops.splitOutliers(positions);

  // Stops are built per day: a phone left in the same place overnight is two days at
  // that place, not one 20-hour stop.
  const byDay = new Map(listDays(from, to).map((day) => [day, []]));
  for (const p of kept) byDay.get(dayFmt.format(new Date(p.fix_time)))?.push(p);
  const days = [...byDay].map(([day, list]) => ({ day, stops: window.Stops.buildStops(list) }));
  const stops = days.flatMap((x) => x.stops);
  attachDoubtful(stops, doubtful);

  const keepActive = keepView && state.activeStop !== null && state.activeStop < stops.length - 1
    ? state.activeStop
    : stops.length - 1;
  renderTimeline(d, days);
  drawStopsOnMap(d, days);
  selectStop(keepActive, { pan: false });
  drawDoubtful(d, doubtful);
  if (state.showOutliers) drawOutliers(d, outliers);
  if (!keepView) fit(stops.map((s) => [s.latitude, s.longitude]));
  if (!keepView && state.focusAt) focusTime(stops, state.focusAt);
  state.focusAt = null;
  renderOutliersToggle(outliers.length);

  const km = Math.round(days.reduce((sum, x) => sum + window.Stops.totalDistanceM(x.stops), 0) / 1000);
  const note = clipped ? ` · período limitado a ${MAX_RANGE_DAYS} dias` : '';
  if (days.length === 1) {
    const first = timeFmt.format(new Date(stops[0].from));
    const lastTime = timeFmt.format(new Date(stops[stops.length - 1].to));
    setSummary(stops.length === 1
      ? `1 local · ${first === lastTime ? first : `${first} → ${lastTime}`}${note}`
      : `${stops.length} locais · ${first} → ${lastTime} · ~${km} km em linha reta${note}`);
  } else {
    const withData = days.filter((x) => x.stops.length).length;
    setSummary(`${withData} de ${days.length} dias com posições · ${stops.length} ${stops.length === 1 ? 'local' : 'locais'} · ~${km} km em linha reta${note}`);
  }
}

// Opened from an alert: highlight the stop that covers that instant (or the closest).
function focusTime(stops, isoTime) {
  if (!stops.length) return;
  const t = new Date(isoTime).getTime();
  let best = 0;
  let bestGap = Infinity;
  stops.forEach((s, i) => {
    const from = new Date(s.from).getTime();
    const to = new Date(s.to).getTime();
    const gap = t < from ? from - t : t > to ? t - to : 0;
    if (gap < bestGap) { best = i; bestGap = gap; }
  });
  selectStop(best, { pan: false, scroll: true });
  state.map.setView([stops[best].latitude, stops[best].longitude], 16);
}

// Hidden misreadings, drawn only on request: small hollow grey dots, outside the
// numbered sequence, so nobody takes them for a place the person went.
function drawOutliers(d, outliers) {
  for (const p of outliers) {
    L.circleMarker([p.latitude, p.longitude], {
      radius: 6, color: '#8a929b', weight: 2, fillColor: '#ffffff', fillOpacity: 1, dashArray: '3 2',
    })
      .bindTooltip(`Imprecisa · ${dateTimeFmt.format(new Date(p.fix_time)).slice(0, 12)}`, { direction: 'top' })
      .bindPopup(() => popupContent(d, p, 'Posição imprecisa (provável erro de leitura)'))
      .addTo(state.layer);
  }
}

// Each doubtful fix goes to the stop that covers its time (or the closest one).
function attachDoubtful(stops, doubtful) {
  for (const p of doubtful) {
    const t = new Date(p.fix_time).getTime();
    let best = null;
    let bestGap = Infinity;
    for (const s of stops) {
      const from = new Date(s.from).getTime();
      const to = new Date(s.to).getTime();
      const gap = t < from ? from - t : t > to ? t - to : 0;
      if (gap < bestGap) { best = s; bestGap = gap; }
    }
    if (best) (best.doubtful ||= []).push(p);
  }
}

// Doubtful fixes are always on the map, dashed amber, so nothing is hidden by day; they
// carry no number because they are not a place the timeline claims the person went.
function drawDoubtful(d, doubtful) {
  for (const p of doubtful) {
    L.circleMarker([p.latitude, p.longitude], {
      radius: 6, color: '#b7791f', weight: 2, fillColor: '#fff8e6', fillOpacity: 1, dashArray: '3 2',
    })
      .bindTooltip(`Duvidosa · ${timeFmt.format(new Date(p.fix_time))}`, { direction: 'top' })
      .bindPopup(() => popupContent(d, p, 'Posição duvidosa (provável erro de GPS)'))
      .addTo(state.layer);
  }
}

function doubtfulNote(stop) {
  const list = stop.doubtful || [];
  if (!list.length) return null;
  const parts = list.map((p) => `${kmLabel(window.Stops.distanceM(stop, p))} às ${timeFmt.format(new Date(p.fix_time))}`);
  const head = list.length === 1 ? '1 posição duvidosa' : `${list.length} posições duvidosas`;
  return el('span', {
    className: 'stop-doubt',
    title: 'Com o celular parado, uma única posição saltou para longe e voltou: provável erro de GPS. Não conta como passagem nem nos km.',
  }, `${head}: ${parts.join(', ')} · provável erro de GPS`);
}

function renderOutliersToggle(count) {
  const button = $('outliers-toggle');
  button.hidden = count === 0;
  if (!count) return;
  const noun = count === 1 ? 'posição imprecisa oculta' : 'posições imprecisas ocultas';
  button.textContent = state.showOutliers
    ? `Ocultar ${count} ${count === 1 ? 'posição imprecisa' : 'posições imprecisas'}`
    : `${count} ${noun} · mostrar`;
}

function toggleOutliers() {
  state.showOutliers = !state.showOutliers;
  const d = state.devices.find((x) => x.id === state.selectedId);
  if (d) drawDayOrReport(d, { keepView: true });
}

// ---------- timeline ----------

function durationLabel(fromIso, toIso) {
  const min = Math.round((new Date(toIso) - new Date(fromIso)) / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function kmLabel(meters) {
  return `${(meters / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} km`;
}

// What happened at a stop, in the directors' words.
function describeStop(stop, index) {
  const parked = stop.count > 1 && stop.to !== stop.from;
  const time = parked
    ? `${timeFmt.format(new Date(stop.from))} – ${timeFmt.format(new Date(stop.to))}`
    : timeFmt.format(new Date(stop.from));
  let what;
  if (parked) {
    what = `Parado ${durationLabel(stop.from, stop.to)} · ${stop.count} posições`;
    if (index === 0) what = `Início do dia · ${what.charAt(0).toLowerCase()}${what.slice(1)}`;
  } else {
    what = index === 0 ? 'Início do dia' : `Passagem · ${kmLabel(stop.fromPreviousM)} do anterior`;
  }
  return { time, what };
}

// days: [{ day, stops }] in order. Numbering runs across the whole period so each
// number on the map is unique; "Início do dia" restarts every day.
function renderTimeline(d, days) {
  const list = $('timeline');
  list.replaceChildren();
  const multiDay = days.length > 1;
  let n = 0;
  for (const { day, stops } of days) {
    if (multiDay) {
      const count = stops.length ? `${stops.length} ${stops.length === 1 ? 'local' : 'locais'}` : 'sem posições';
      list.append(el('li', { className: `timeline-day${stops.length ? '' : ' empty'}` },
        dayLabel(day), el('span', {}, count)));
    }
    stops.forEach((stop, i) => {
      const index = n++;
      const { time, what } = describeStop(stop, i);
      const where = el('span', { className: 'stop-where' }, 'Buscando endereço…');
      const button = el('button', { type: 'button', className: 'stop' },
        el('span', { className: 'stop-badge', ariaHidden: 'true' }, String(index + 1)),
        el('span', {},
          el('span', { className: 'stop-time' }, time),
          el('span', { className: 'stop-what' }, what),
          where,
          doubtfulNote(stop)),
      );
      button.addEventListener('click', () => selectStop(index, { pan: true }));
      list.append(el('li', {}, button));
      fillAddress(where, stop);
    });
  }
  if (!multiDay) {
    const stops = days[0].stops;
    const lastAt = timeFmt.format(new Date(stops[stops.length - 1].to));
    list.append(el('li', { className: 'timeline-end' }, `Sem posições depois de ${lastAt}`));
  }
  list.hidden = false;
  $('day-view').classList.add('with-timeline');
  setTimeout(() => state.map.invalidateSize(), 0);
}

function hideTimeline() {
  $('outliers-toggle').hidden = true;
  $('timeline').hidden = true;
  $('timeline').replaceChildren();
  $('day-view').classList.remove('with-timeline');
  state.stopMarkers = [];
  state.activeStop = null;
  setTimeout(() => state.map && state.map.invalidateSize(), 0);
}

// Straight dashed lines: with fixes minutes apart the real route is unknown, and a solid
// line would suggest one.
// One dashed line per day: nothing was recorded between one day's last fix and the
// next day's first, so they are not joined.
function drawStopsOnMap(d, days) {
  state.stopMarkers = [];
  let n = 0;
  for (const { stops } of days) {
    const points = stops.map((s) => [s.latitude, s.longitude]);
    if (points.length > 1) {
      L.polyline(points, { color: '#66727f', weight: 2, opacity: 0.8, dashArray: '6 6' }).addTo(state.layer);
    }
    stops.forEach((stop, i) => {
      const index = n++;
      const { time } = describeStop(stop, i);
      const label = days.length > 1 ? `${dateTimeFmt.format(new Date(stop.from)).slice(0, 5)} ${time}` : time;
      const marker = L.marker(points[i], {
        icon: L.divIcon({ className: 'stop-icon', html: `<span>${index + 1}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }),
        keyboard: false, // the timeline buttons are the keyboard path
        title: `${index + 1} · ${label}`,
      })
        .bindPopup(() => popupContent(d, { ...stop, fix_time: stop.to, provider: null }, label))
        .on('click', () => selectStop(index, { pan: false, scroll: true }))
        .addTo(state.layer);
      state.stopMarkers.push(marker);
    });
  }
}

function selectStop(index, { pan = false, scroll = false } = {}) {
  state.activeStop = index;
  const buttons = [...$('timeline').querySelectorAll('.stop')];
  buttons.forEach((b, i) => {
    b.classList.toggle('active', i === index);
    if (i === index) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  });
  state.stopMarkers.forEach((m, i) => {
    const icon = m.getElement();
    if (icon) icon.classList.toggle('active', i === index);
    m.setZIndexOffset(i === index ? 1000 : 0);
  });
  const marker = state.stopMarkers[index];
  if (pan && marker) state.map.panTo(marker.getLatLng());
  if (scroll && buttons[index]) buttons[index].scrollIntoView({ block: 'nearest' });
}

// ---------- approximate address (OpenStreetMap Nominatim) ----------
// Nominatim's free service allows at most one request per second and asks clients to
// cache, so lookups are queued and remembered per browser.

const GEOCODE_GAP_MS = 1100;
const addressMemory = new Map();
let geocodeQueue = Promise.resolve();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cachedAddress(key) {
  if (addressMemory.has(key)) return addressMemory.get(key);
  try {
    return localStorage.getItem(`addr:${key}`);
  } catch {
    return null;
  }
}

function rememberAddress(key, text) {
  addressMemory.set(key, text);
  try {
    localStorage.setItem(`addr:${key}`, text);
  } catch {
    // Private mode or full storage: the in-memory copy is enough for this visit.
  }
}

function formatAddress(a) {
  const street = [a.road || a.pedestrian || a.footway, a.house_number].filter(Boolean).join(', ');
  const area = [a.suburb || a.neighbourhood || a.quarter, a.city || a.town || a.village || a.municipality]
    .filter(Boolean).join(', ');
  return [street, area].filter(Boolean).join(' · ');
}

// What kind of place OpenStreetMap says a point is, in plain words; null for streets,
// houses and anything without a useful label.
const PLACE_KINDS = {
  'tourism/hotel': 'hotel', 'tourism/guest_house': 'pousada', 'tourism/motel': 'motel',
  'tourism/hostel': 'hostel', 'tourism/apartment': 'apart-hotel',
  'amenity/restaurant': 'restaurante', 'amenity/fast_food': 'lanchonete', 'amenity/cafe': 'café',
  'amenity/bar': 'bar', 'amenity/pub': 'bar', 'amenity/fuel': 'posto de combustível',
  'amenity/bank': 'banco', 'amenity/hospital': 'hospital', 'amenity/clinic': 'clínica',
  'amenity/doctors': 'consultório', 'amenity/dentist': 'dentista', 'amenity/parking': 'estacionamento',
  'amenity/place_of_worship': 'igreja', 'amenity/school': 'escola', 'amenity/university': 'faculdade',
  'shop/supermarket': 'supermercado', 'shop/mall': 'shopping', 'shop/bakery': 'padaria',
  'shop/hardware': 'loja de materiais', 'shop/doityourself': 'loja de materiais',
  'leisure/fitness_centre': 'academia', 'leisure/park': 'parque',
};

function placeKind(json) {
  const key = `${json.category}/${json.type}`;
  if (PLACE_KINDS[key]) return PLACE_KINDS[key];
  if (json.category === 'aeroway') return 'aeroporto';
  if (json.category === 'shop') return 'loja';
  return null;
}

// { text, name, kind } for a point; cached per browser and queued (1 request/s).
function lookupPlace(lat, lng) {
  const key = `place:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const parse = (raw) => (raw ? JSON.parse(raw) : null);
  const hit = parse(cachedAddress(key));
  if (hit) return Promise.resolve(hit);
  const job = geocodeQueue.then(async () => {
    const again = parse(cachedAddress(key));
    if (again) return again;
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&accept-language=pt-BR&lat=${lat}&lon=${lng}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const place = {
      text: formatAddress(json.address || {}) || json.display_name || '',
      name: json.name || null,
      kind: placeKind(json),
    };
    if (place.text) rememberAddress(key, JSON.stringify(place));
    return place;
  });
  geocodeQueue = job.then(() => sleep(GEOCODE_GAP_MS), () => sleep(GEOCODE_GAP_MS));
  return job;
}

function lookupAddress(lat, lng) {
  return lookupPlace(lat, lng).then((p) => p.text);
}

async function fillAddress(span, stop) {
  try {
    const text = await lookupAddress(stop.latitude, stop.longitude);
    if (span.isConnected) span.textContent = text ? `Aprox. ${text}` : 'Endereço indisponível';
  } catch {
    if (span.isConnected) span.textContent = 'Endereço indisponível';
  }
}

// ---------- day navigation ----------

// The arrows move the whole period by its own length: a week steps a week.
function shiftDay(direction) {
  const { from, to } = readRange();
  const span = daysBetween(from, to);
  const nextFrom = addDays(from, direction * span);
  if (nextFrom > today()) return;
  $('day').value = nextFrom;
  $('day-to').value = addDays(to, direction * span);
  onDayChanged();
}

function goToToday() {
  $('day').value = today();
  $('day-to').value = today();
  onDayChanged();
}

function onDayChanged() {
  readRange();
  const d = state.devices.find((x) => x.id === state.selectedId);
  if (d) drawDayOrReport(d);
}

// A day without positions must read as "no data for that day". Drawing the last known
// fix as a normal pin would answer "was he there that day?" with a position from another
// date, so it is only shown on request, hollow and labelled with its own date.
function drawEmptyDay(d, from, to) {
  const single = from === to;
  const isToday = single && from === today();
  let title;
  if (isToday) title = 'Nenhuma posição hoje até agora';
  else if (single) title = `Nenhuma posição em ${dayLabel(from)}`;
  else title = `Nenhuma posição de ${dayLabel(from)} a ${dayLabel(to)}`;
  setSummary(isToday ? title : single ? 'Nenhuma posição neste dia' : 'Nenhuma posição no período');

  if (!d.latest) {
    showNotice(title, 'Este vendedor ainda não enviou nenhuma posição.');
    return;
  }
  const latestAt = new Date(d.latest.fix_time);
  showNotice(
    title,
    `A última posição conhecida é de ${dateTimeFmt.format(latestAt)} (${ago(d.latest.fix_time)}).`,
    { label: 'Mostrar última posição conhecida', onClick: () => showLastKnown(d) },
  );
}

function showLastKnown(d) {
  hideNotice();
  const latestAt = new Date(d.latest.fix_time);
  const ll = [d.latest.latitude, d.latest.longitude];
  L.circleMarker(ll, {
    radius: 9, color: '#8a929b', weight: 3, fillColor: '#ffffff', fillOpacity: 1, dashArray: '4 3',
  })
    .bindTooltip(`Última conhecida · ${dateTimeFmt.format(latestAt)}`, {
      permanent: true, direction: 'top', offset: [0, -10], className: 'stale-label',
    })
    .bindPopup(() => popupContent(d, d.latest, 'Última posição conhecida'))
    .addTo(state.layer);
  fit([ll]);
  const where = $('day').value === $('day-to').value ? 'neste dia' : 'no período';
  setSummary(`Nenhuma posição ${where} · mostrando a última conhecida, de ${dateTimeFmt.format(latestAt)}`);
}

// ---------- session ----------

function showError(err) {
  console.error(err);
  $('devices-status').hidden = false;
  $('devices-status').textContent = `Erro ao carregar os dados: ${err.message || err}`;
}

// Every 5 min: list, collector status and, when today's path is open, the path too.
// Past days do not change, so they are left alone.
async function refresh() {
  try {
    await loadDevices();
    renderList();
  } catch (err) {
    showError(err);
    return;
  }
  const d = state.devices.find((x) => x.id === state.selectedId);
  if (d) renderDeviceDetails(d);
  if (d && rangeIncludesToday() && $('map-notice').hidden) {
    await drawDayOrReport(d, { keepView: true });
  }
}

async function startApp(session) {
  $('login').hidden = true;
  $('app').hidden = false;
  $('user-email').textContent = session.user.email;
  $('day').value = today();
  $('day-to').value = today();
  $('day').max = today(); // no positions exist in the future
  $('day-to').max = today();
  readRange();

  if (!state.map) {
    state.map = L.map('map').setView([-25.43, -49.27], 11);
    // OSM's tile policy requires the attribution and a Referer (origin is enough).
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      referrerPolicy: 'strict-origin-when-cross-origin',
    }).addTo(state.map);
    setupCustomersLayer();
  }
  // The map container was hidden until now; Leaflet needs to measure it again.
  setTimeout(() => state.map.invalidateSize(), 0);

  // Anyone in the company's tenant can sign in; only registered, active users get data.
  // register_access also records the visit (refused ones too) for the admins. Without
  // the explicit message someone not yet released would think the data is missing.
  const { data: access, error: accessError } = await db.rpc('register_access');
  if (accessError || !access?.allowed) {
    $('devices-status').hidden = false;
    $('devices-status').textContent = accessError
      ? `Erro ao verificar o acesso: ${accessError.message}`
      : `O usuário ${session.user.email} ainda não tem acesso. Peça a liberação a um administrador do portal.`;
    return;
  }
  state.userEmail = session.user.email.toLowerCase();
  $('alerts-toggle').hidden = false;
  $('visits-toggle').hidden = false;
  $('map-toggle').hidden = false;
  if (access.name) $('user-email').textContent = access.name;
  $('user-email').title = session.user.email;
  $('admin-toggle').hidden = !access.admin;

  try {
    await loadDevices();
    showAll();
  } catch (err) {
    showError(err);
  }
  showCustomers();
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(refresh, REFRESH_MS);
}

function showLogin() {
  clearInterval(state.refreshTimer);
  $('admin-toggle').hidden = true;
  $('alerts-toggle').hidden = true;
  $('visits-toggle').hidden = true;
  $('map-toggle').hidden = true;
  if (!$('admin').hidden) openAdmin(false);
  if (!$('alerts').hidden) openAlerts(false);
  if (!$('visits').hidden) openVisits(false);
  $('app').hidden = true;
  $('login').hidden = false;
}

function loginError(message) {
  $('login-error').textContent = message;
  $('login-error').hidden = false;
}

$('password-login').hidden = !window.APP_CONFIG.passwordLogin;

// A failed Microsoft login comes back to this page with the reason in the URL (query or
// hash). Without showing it, the person just lands on the login card again, puzzled.
function showReturnedLoginError() {
  const params = new URLSearchParams(window.location.search);
  new URLSearchParams(window.location.hash.slice(1)).forEach((v, k) => params.set(k, v));
  const description = params.get('error_description') || params.get('error');
  if (!description) return;
  loginError(`O login não foi concluído: ${description.replace(/\+/g, ' ')}`);
  history.replaceState(null, '', window.location.pathname);
}
showReturnedLoginError();

// Microsoft returns to this same page; supabase-js reads the session from the URL and
// onAuthStateChange takes it from there. The path matters: on GitHub Pages the portal
// lives under /<repo>/, not at the site root.
$('login-microsoft').addEventListener('click', async () => {
  $('login-error').hidden = true;
  const { error } = await db.auth.signInWithOAuth({
    provider: 'azure',
    options: { scopes: 'email', redirectTo: window.location.origin + window.location.pathname },
  });
  if (error) loginError('Não foi possível iniciar o login Microsoft.');
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').hidden = true;
  const { error } = await db.auth.signInWithPassword({
    email: $('login-email').value.trim(),
    password: $('login-password').value,
  });
  if (error) loginError('E-mail ou senha inválidos.');
});

$('logout').addEventListener('click', () => db.auth.signOut());
$('show-all').addEventListener('click', showAll);
$('day').addEventListener('change', onDayChanged);
$('day-to').addEventListener('change', onDayChanged);
$('day-prev').addEventListener('click', () => shiftDay(-1));
$('day-next').addEventListener('click', () => shiftDay(1));
$('day-today').addEventListener('click', goToToday);
$('outliers-toggle').addEventListener('click', toggleOutliers);
$('map-toggle').addEventListener('click', () => {
  if (!$('admin').hidden) openAdmin(false);
  if (!$('alerts').hidden) openAlerts(false);
  if (!$('visits').hidden) openVisits(false);
});

// Auth fires for the initial session, every token refresh and when the tab regains
// focus; the portal starts once per signed-in user, so a visit is logged once and the
// screen is not rebuilt under the director's hands.
let startedFor = null;
db.auth.onAuthStateChange((_event, session) => {
  if (!session) {
    startedFor = null;
    showLogin();
    return;
  }
  if (session.user.id === startedFor) return;
  startedFor = session.user.id;
  // Supabase recommends not awaiting other auth-client calls inside this callback.
  setTimeout(() => startApp(session), 0);
});
