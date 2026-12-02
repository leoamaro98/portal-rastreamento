'use strict';
// Visits screen: stops next to customers (visits.js) with the ERP orders that followed,
// a per-salesperson summary and the portfolio customers without a visit. Shares db, $,
// el, state and the helpers of app.js and alerts-ui.js (loaded before it).

const VISITS_MAX_DAYS = 31;
// Home (to ignore customers next door) is inferred from the nights before the period too.
const VISITS_LOOKBACK_DAYS = 30;
const VISITS_RENDER_LIMIT = 400;
const ORDER_KIND_LABEL = { pedido: 'Pedido', orcamento: 'Orçamento', amostra: 'Amostra/bonificação' };

const visitsState = {
  results: [],     // [{ device, repCodes, visits, summary }]
  customers: null,
  places: null,
  reps: null,      // Map device_id -> [rep_code]
  orders: [],
  from: null,
  to: null,
  tab: 'visitas',
};

function visitsStatus(text, isError = false) {
  $('visits-status').textContent = text;
  $('visits-status').classList.toggle('error', isError);
}

function openVisits(open) {
  if (open && !$('admin').hidden) openAdmin(false);
  if (open && !$('alerts').hidden) openAlerts(false);
  $('app').classList.toggle('visits-open', open);
  $('visits').hidden = !open;
  $('visits-toggle').setAttribute('aria-pressed', String(open));
  $('visits-toggle').textContent = open ? 'Voltar ao mapa' : 'Visitas';
  if (open) {
    if (!$('visits-to').value) {
      $('visits-to').value = today();
      $('visits-from').value = addDays(today(), -6);
    }
    fillVisitFilters();
    loadVisits();
  } else {
    setTimeout(() => state.map && state.map.invalidateSize(), 0);
  }
}

function readVisitsRange() {
  const now = today();
  let from = $('visits-from').value || addDays(now, -6);
  let to = $('visits-to').value || now;
  if (to > now) to = now;
  if (from > to) [from, to] = [to, from];
  if (daysBetween(from, to) > VISITS_MAX_DAYS) from = addDays(to, -(VISITS_MAX_DAYS - 1));
  $('visits-from').value = from;
  $('visits-to').value = to;
  $('visits-from').max = now;
  $('visits-to').max = now;
  return { from, to };
}

function fillVisitFilters() {
  const device = $('visits-device');
  if (device.options.length > 1) return;
  for (const d of [...state.devices].sort((a, b) => deviceName(a).localeCompare(deviceName(b), 'pt-BR'))) {
    device.append(el('option', { value: String(d.id) }, deviceName(d)));
  }
}

async function loadDeviceReps() {
  const { data, error } = await db.from('device_reps').select('device_id, rep_code');
  if (error) throw error;
  const reps = new Map();
  for (const r of data) (reps.get(r.device_id) || reps.set(r.device_id, []).get(r.device_id)).push(r.rep_code);
  return reps;
}

async function loadOrders(fromDay, toDay) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db
      .from('customer_orders')
      .select('order_no, customer_code, rep_code, rep_name, ordered_on, kind, status, total')
      .gte('ordered_on', fromDay)
      .lte('ordered_on', toDay)
      .order('erp_id')
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

async function loadVisits() {
  const { from, to } = readVisitsRange();
  visitsStatus('Calculando visitas…');
  try {
    if (!visitsState.customers) visitsState.customers = alertsState.customers || await loadCustomers();
    if (!visitsState.places) {
      const { data, error } = await db.from('allowed_places').select('name, latitude, longitude, radius_m');
      if (error) throw error;
      visitsState.places = data;
    }
    if (!visitsState.reps) visitsState.reps = await loadDeviceReps();
    // Orders up to the window after the last day of the period.
    const ordersTo = addDays(to, window.Visits.RULES.windowDays);
    const [orders, positionsByDevice] = await Promise.all([
      loadOrders(from, ordersTo),
      Promise.all(state.devices.map((d) => loadRange(d.id, addDays(from, -VISITS_LOOKBACK_DAYS), to))),
    ]);
    visitsState.orders = orders;
    visitsState.results = state.devices.map((device, i) => {
      const repCodes = visitsState.reps.get(device.id) || [];
      const { visits } = window.Visits.computeVisits({
        deviceId: device.id, positions: positionsByDevice[i], customers: visitsState.customers,
        places: visitsState.places, orders, repCodes, from, to,
      });
      const summary = window.Visits.summarize({ visits, customers: visitsState.customers, orders, repCodes, from, to });
      return { device, repCodes, visits, summary };
    });
    visitsState.from = from;
    visitsState.to = to;
    visitsStatus('');
    renderVisits();
  } catch (err) {
    console.error(err);
    visitsStatus('Não foi possível calcular as visitas. Tente de novo em instantes.', true);
  }
}

function renderVisits() {
  renderVisitSummary();
  for (const tab of document.querySelectorAll('#visits .tab')) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === visitsState.tab));
  }
  $('visits-list').hidden = visitsState.tab !== 'visitas';
  $('visits-portfolio').hidden = visitsState.tab !== 'carteira';
  $('visits-show-wrap').hidden = visitsState.tab !== 'visitas';
  if (visitsState.tab === 'visitas') renderVisitList();
  else renderPortfolio();
}

const pct = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : '—');

function renderVisitSummary() {
  const body = $('visits-summary-body');
  body.replaceChildren();
  // Most visits first, so the summary reads as a ranking; the bar is relative to the top.
  const total = (r) => r.summary.visits + r.summary.quick;
  const rows = [...visitsState.results].sort((a, b) => total(b) - total(a)
    || deviceName(a.device).localeCompare(deviceName(b.device), 'pt-BR'));
  const top = Math.max(1, ...rows.map(total));
  for (const r of rows) {
    const s = r.summary;
    const name = el('button', { type: 'button', className: 'link-button' }, deviceName(r.device));
    name.addEventListener('click', () => {
      $('visits-device').value = String(r.device.id);
      renderVisits();
    });
    const noRep = !r.repCodes.length;
    body.append(el('tr', {},
      el('td', {}, name, noRep ? el('span', { className: 'muted' }, ' · sem código no ERP') : null),
      el('td', { className: 'visit-count' }, visitBar(s, top)),
      el('td', { className: 'num' }, String(s.customers)),
      el('td', { className: 'num', title: `${s.portfolioVisited} de ${s.portfolio} clientes da carteira` },
        `${s.portfolioVisited} de ${s.portfolio} (${pct(s.portfolioVisited, s.portfolio)})`),
      el('td', { className: 'num' }, `${s.orders} · ${brl.format(s.ordersTotal)}`),
      el('td', { className: 'num', title: 'Pedidos do vendedor feitos no dia de uma visita ao cliente ou até 7 dias depois' },
        `${s.ordersAfterVisit} (${pct(s.ordersAfterVisit, s.orders)}) · ${brl.format(s.ordersAfterVisitTotal)}`)));
  }
  const sum = (k) => rows.reduce((n, r) => n + r.summary[k], 0);
  const all = {
    visits: sum('visits'), quick: sum('quick'), orders: sum('orders'), ordersTotal: sum('ordersTotal'),
    ordersAfterVisit: sum('ordersAfterVisit'), ordersAfterVisitTotal: sum('ordersAfterVisitTotal'),
  };
  body.append(el('tr', { className: 'total-row' },
    el('td', {}, 'Total'),
    el('td', { className: 'visit-count' }, el('span', { className: 'visit-count-text' },
      `${all.visits + all.quick} · ${all.visits} confirmadas, ${all.quick} rápidas`)),
    el('td', { className: 'num' }, String(new Set(rows.flatMap((r) => r.visits.map((v) => v.customer.erp_code))).size)),
    el('td', {}),
    el('td', { className: 'num' }, `${all.orders} · ${brl.format(all.ordersTotal)}`),
    el('td', { className: 'num' },
      `${all.ordersAfterVisit} (${pct(all.ordersAfterVisit, all.orders)}) · ${brl.format(all.ordersAfterVisitTotal)}`)));
}

// Total visits as a bar: solid for confirmed, light for quick ones.
function visitBar(s, top) {
  const n = s.visits + s.quick;
  return el('div', { className: 'visit-bar-cell', title: `${s.visits} confirmadas e ${s.quick} rápidas` },
    el('strong', { className: 'visit-count-n' }, String(n)),
    el('span', { className: 'visit-bar' },
      el('span', { className: 'confirmed', style: `width:${(100 * s.visits) / top}%` }),
      el('span', { className: 'quick', style: `width:${(100 * s.quick) / top}%` })),
    el('span', { className: 'visit-count-text' }, `${s.visits} conf. · ${s.quick} ráp.`));
}

function filteredVisits() {
  const device = $('visits-device').value;
  const show = $('visits-show').value;
  return visitsState.results
    .filter((r) => !device || String(r.device.id) === device)
    .flatMap((r) => r.visits.map((v) => ({ ...v, device: r.device })))
    .filter((v) => show !== 'confirmadas' || v.confirmed)
    .filter((v) => show !== 'outras' || !v.own)
    .filter((v) => show !== 'sem-pedido' || !v.orders.some((o) => o.kind === 'pedido'))
    .filter((v) => show !== 'com-pedido' || v.orders.some((o) => o.kind === 'pedido'))
    .sort((a, b) => (a.from < b.from ? 1 : -1));
}

function renderVisitList() {
  const list = $('visits-list');
  list.replaceChildren();
  const visits = filteredVisits();
  if (!visits.length) {
    list.append(el('li', { className: 'muted alerts-empty' }, 'Nenhuma visita com esses filtros no período.'));
    return;
  }
  let lastDay = null;
  for (const v of visits.slice(0, VISITS_RENDER_LIMIT)) {
    if (v.day !== lastDay) {
      lastDay = v.day;
      list.append(el('li', { className: 'alerts-day' }, dayLabel(v.day)));
    }
    list.append(renderVisitItem(v));
  }
  if (visits.length > VISITS_RENDER_LIMIT) {
    list.append(el('li', { className: 'muted alerts-empty' },
      `Mostrando ${VISITS_RENDER_LIMIT} de ${visits.length}. Filtre por vendedor para ver as demais.`));
  }
}

function visitOutcome(v) {
  const sales = v.orders.filter((o) => o.kind === 'pedido');
  const until = dateBr(addDays(v.day, window.Visits.RULES.windowDays));
  if (sales.length) {
    const total = sales.reduce((s, o) => s + Number(o.total || 0), 0);
    const first = sales[0];
    const days = daysBetween(v.day, first.ordered_on) - 1;
    const when = days === 0 ? 'no mesmo dia' : `${days} dia${days > 1 ? 's' : ''} depois`;
    const who = first.rep_name ? ` · por ${first.rep_name}` : '';
    const text = sales.length === 1
      ? `Pedido nº ${first.order_no} ${when} · ${brl.format(total)}${who}`
      : `${sales.length} pedidos até ${until} · ${brl.format(total)} (o primeiro ${when}${who})`;
    return el('p', { className: 'visit-outcome ok' }, text);
  }
  const others = v.orders.map((o) => `${ORDER_KIND_LABEL[o.kind]} nº ${o.order_no}`);
  const none = v.windowOpen ? `Sem pedido até agora (prazo até ${until})` : `Sem pedido até ${until}`;
  return el('p', { className: 'visit-outcome' }, [none, ...others].join(' · '));
}

function renderVisitItem(v) {
  const c = v.customer;
  const map = el('button', { type: 'button', className: 'link-button' }, 'Ver no mapa');
  map.addEventListener('click', () => showVisitOnMap(v));
  const owner = v.own
    ? el('span', { className: 'pill own' }, 'Da carteira')
    : el('span', { className: 'pill other', title: 'Cliente atendido por outro vendedor no ERP' },
      `Carteira de ${c.sales_rep_name || 'outro vendedor'}`);
  const tags = [owner];
  if (!v.confirmed) {
    tags.push(el('span', { className: 'pill quick', title: 'Só uma posição no local: visita curta ou apenas passagem' }, 'Rápida'));
  }
  const place = [c.district, c.city].filter(Boolean).join(', ');
  const nearby = v.nearby > 1 ? ` · mais ${v.nearby - 1} cliente${v.nearby > 2 ? 's' : ''} a até ${window.Visits.RULES.customerRadiusM} m` : '';
  return el('li', { className: `alert-item visit-item${v.confirmed ? '' : ' quick'}` },
    el('div', { className: 'alert-head' },
      el('strong', {}, c.trade_name || c.legal_name || c.erp_code),
      ...tags,
      el('span', { className: 'muted' },
        `${deviceName(v.device)} · ${timeFmt.format(new Date(v.from))}–${timeFmt.format(new Date(v.to))} (${v.minutes} min)`)),
    el('p', { className: 'alert-detail muted' }, `${place}${nearby}`),
    visitOutcome(v),
    el('div', { className: 'row-actions' }, map));
}

// The salesperson's portfolio: who was visited in the period and who was not, biggest
// customers (12-month sales) first among the unvisited.
function renderPortfolio() {
  const wrap = $('visits-portfolio');
  const device = $('visits-device').value;
  const r = visitsState.results.find((x) => String(x.device.id) === device);
  if (!r) {
    wrap.replaceChildren(el('p', { className: 'muted alerts-empty' }, 'Escolha um vendedor para ver a carteira.'));
    return;
  }
  const reps = new Set(r.repCodes);
  const visitsBy = new Map();
  for (const v of r.visits) (visitsBy.get(v.customer.erp_code) || visitsBy.set(v.customer.erp_code, []).get(v.customer.erp_code)).push(v);
  const ordersBy = new Map();
  for (const o of visitsState.orders) {
    if (o.kind !== 'pedido' || o.ordered_on < visitsState.from || o.ordered_on > visitsState.to) continue;
    (ordersBy.get(o.customer_code) || ordersBy.set(o.customer_code, []).get(o.customer_code)).push(o);
  }
  const portfolio = visitsState.customers
    .filter((c) => reps.has(c.sales_rep_code))
    .map((c) => ({ c, visits: visitsBy.get(c.erp_code) || [], orders: ordersBy.get(c.erp_code) || [] }))
    .sort((a, b) => (a.visits.length > 0) - (b.visits.length > 0) || Number(b.c.sales_12m) - Number(a.c.sales_12m));
  if (!portfolio.length) {
    wrap.replaceChildren(el('p', { className: 'muted alerts-empty' },
      r.repCodes.length ? 'Nenhum cliente no mapa com este vendedor no ERP.' : 'Este celular não está ligado a um código de vendedor do ERP.'));
    return;
  }
  const unvisited = portfolio.filter((p) => !p.visits.length).length;
  const rows = portfolio.map(({ c, visits, orders }) => {
    const total = orders.reduce((s, o) => s + Number(o.total || 0), 0);
    const located = window.Visits.RULES.levels.includes(c.geocode_level);
    return el('tr', { className: visits.length ? '' : 'unvisited' },
      el('td', {}, c.trade_name || c.legal_name || c.erp_code),
      el('td', {}, [c.district, c.city].filter(Boolean).join(', ')),
      el('td', { className: 'num' }, brl.format(Number(c.sales_12m || 0))),
      el('td', { className: 'num' }, dateBr(c.last_sale_on)),
      el('td', { className: 'num' }, visits.length
        ? `${visits.length} (última ${dateBr(visits[visits.length - 1].day)})`
        : el('span', { title: located ? '' : 'Endereço localizado só pela cidade: a visita não pode ser reconhecida' },
          located ? 'Nenhuma' : 'Nenhuma · endereço aproximado')),
      el('td', { className: 'num' }, orders.length ? `${orders.length} · ${brl.format(total)}` : '—'));
  });
  wrap.replaceChildren(
    el('p', { className: 'muted' }, `${unvisited} de ${portfolio.length} clientes da carteira sem visita no período.`),
    el('div', { className: 'table-wrap' }, el('table', { className: 'admin-table visits-portfolio-table' },
      el('thead', {}, el('tr', {},
        el('th', {}, 'Cliente'), el('th', {}, 'Bairro, cidade'), el('th', { className: 'num' }, 'Vendas 12 meses'),
        el('th', { className: 'num' }, 'Última venda'), el('th', { className: 'num' }, 'Visitas no período'),
        el('th', { className: 'num' }, 'Pedidos no período'))),
      el('tbody', {}, ...rows))));
}

async function showVisitOnMap(v) {
  openVisits(false);
  $('day').value = v.day;
  $('day-to').value = v.day;
  state.focusAt = v.from;
  await selectDevice(v.deviceId);
}

$('visits-toggle').addEventListener('click', () => openVisits($('visits').hidden));
$('visits-period').addEventListener('submit', (e) => {
  e.preventDefault();
  loadVisits();
});
$('visits-device').addEventListener('change', renderVisits);
$('visits-show').addEventListener('change', renderVisitList);
for (const tab of document.querySelectorAll('#visits .tab')) {
  tab.addEventListener('click', () => {
    visitsState.tab = tab.dataset.tab;
    renderVisits();
  });
}
