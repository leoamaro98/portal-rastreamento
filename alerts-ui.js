'use strict';
// Alerts screen: deviations computed by alerts.js over every phone's positions, with a
// per-salesperson summary and a justification per alert. Shares db, $, el, state and the
// helpers of app.js (loaded before it).

const ALERTS_MAX_DAYS = 31;
// Home is inferred from the nights before the period too.
const ALERTS_LOOKBACK_DAYS = 30;
const ALERTS_RENDER_LIMIT = 300;
const SEVERITY_LABEL = { alta: 'Alta', media: 'Média', baixa: 'Baixa', info: 'Informativo' };
const SEVERITY_ORDER = { alta: 0, media: 1, baixa: 2, info: 3 };
// Places that make a "stopped somewhere else" worth a second look at once.
const LODGING = ['hotel', 'pousada', 'motel', 'hostel', 'apart-hotel'];

const alertsState = {
  loadedFor: null,   // "from|to" of the computed result
  results: [],       // [{ device, home, alerts }]
  reviews: new Map(),
  customers: null,
  places: null,
  justifying: null,  // key of the alert whose form is open
};

const alertKey = (deviceId, kind, startsAt) => `${deviceId}|${kind}|${new Date(startsAt).toISOString()}`;

function alertsStatus(text, isError = false) {
  $('alerts-status').textContent = text;
  $('alerts-status').classList.toggle('error', isError);
}

function openAlerts(open) {
  if (open && !$('admin').hidden) openAdmin(false);
  if (open && !$('visits').hidden) openVisits(false);
  $('app').classList.toggle('alerts-open', open);
  $('alerts').hidden = !open;
  $('alerts-toggle').setAttribute('aria-pressed', String(open));
  $('alerts-toggle').textContent = open ? 'Voltar ao mapa' : 'Alertas';
  if (open) {
    if (!$('alerts-to').value) {
      $('alerts-to').value = today();
      $('alerts-from').value = addDays(today(), -6);
    }
    fillAlertFilters();
    loadAlerts();
  } else {
    setTimeout(() => state.map && state.map.invalidateSize(), 0);
  }
}

function readAlertsRange() {
  const now = today();
  let from = $('alerts-from').value || addDays(now, -6);
  let to = $('alerts-to').value || now;
  if (to > now) to = now;
  if (from > to) [from, to] = [to, from];
  if (daysBetween(from, to) > ALERTS_MAX_DAYS) from = addDays(to, -(ALERTS_MAX_DAYS - 1));
  $('alerts-from').value = from;
  $('alerts-to').value = to;
  $('alerts-from').max = now;
  $('alerts-to').max = now;
  return { from, to };
}

function fillAlertFilters() {
  const device = $('alerts-device');
  if (device.options.length <= 1) {
    for (const d of [...state.devices].sort((a, b) => deviceName(a).localeCompare(deviceName(b), 'pt-BR'))) {
      device.append(el('option', { value: String(d.id) }, deviceName(d)));
    }
  }
  const kind = $('alerts-kind');
  if (kind.options.length <= 1) {
    for (const [value, { label }] of Object.entries(window.Alerts.KINDS)) kind.append(el('option', { value }, label));
  }
}

async function loadAlerts() {
  const { from, to } = readAlertsRange();
  const id = `${from}|${to}`;
  alertsStatus('Calculando alertas…');
  try {
    if (!alertsState.customers) alertsState.customers = await loadCustomers();
    if (!alertsState.places) {
      const { data, error } = await db.from('allowed_places').select('name, latitude, longitude, radius_m');
      if (error) throw error;
      alertsState.places = data;
    }
    const lookbackFrom = addDays(from, -ALERTS_LOOKBACK_DAYS);
    const [results] = await Promise.all([
      Promise.all(state.devices.map(async (device) => {
        const positions = await loadRange(device.id, lookbackFrom, to);
        const { home, alerts } = window.Alerts.computeAlerts({
          deviceId: device.id, positions, customers: alertsState.customers,
          places: alertsState.places, from, to,
        });
        return { device, home, alerts };
      })),
      loadReviews(from, to),
    ]);
    alertsState.results = results;
    alertsState.loadedFor = id;
    alertsStatus('');
    renderAlerts();
  } catch (err) {
    console.error(err);
    alertsStatus('Não foi possível calcular os alertas. Tente de novo em instantes.', true);
  }
}

async function loadReviews(from, to) {
  const start = new Date(`${addDays(from, -1)}T00:00:00${BRASILIA_OFFSET}`).toISOString();
  const end = new Date(`${addDays(to, 1)}T00:00:00${BRASILIA_OFFSET}`).toISOString();
  const { data, error } = await db.from('alert_reviews').select('*').gte('starts_at', start).lt('starts_at', end);
  if (error) throw error;
  alertsState.reviews = new Map(data.map((r) => [alertKey(r.device_id, r.kind, r.starts_at), r]));
}

function filteredAlerts() {
  const device = $('alerts-device').value;
  const kind = $('alerts-kind').value;
  const severities = $('alerts-severity').value ? $('alerts-severity').value.split(',') : null;
  const showJustified = $('alerts-justified').checked;
  return alertsState.results
    .filter((r) => !device || String(r.device.id) === device)
    .flatMap((r) => r.alerts.map((a) => ({ ...a, device: r.device, review: alertsState.reviews.get(a.key) || null })))
    .filter((a) => !kind || a.kind === kind)
    .filter((a) => !severities || severities.includes(a.severity))
    .filter((a) => showJustified || !a.review)
    .sort((a, b) => (a.from < b.from ? 1 : a.from > b.from ? -1 : SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]));
}

function renderAlerts() {
  renderAlertSummary();
  renderAlertList();
}

// One row per salesperson: pending alerts per kind (justified ones do not count).
function renderAlertSummary() {
  const kinds = Object.entries(window.Alerts.KINDS);
  $('alerts-summary-head').replaceChildren(el('tr', {},
    el('th', {}, 'Vendedor'),
    el('th', {}, 'Casa identificada'),
    ...kinds.map(([, k]) => el('th', { className: 'num', title: k.label }, k.short))));
  const body = $('alerts-summary-body');
  body.replaceChildren();
  const rows = [...alertsState.results].sort((a, b) => deviceName(a.device).localeCompare(deviceName(b.device), 'pt-BR'));
  for (const r of rows) {
    const pending = r.alerts.filter((a) => !alertsState.reviews.has(a.key));
    const name = el('button', { type: 'button', className: 'link-button' }, deviceName(r.device));
    name.addEventListener('click', () => {
      $('alerts-device').value = String(r.device.id);
      renderAlertList();
    });
    const home = r.home
      ? el('span', { title: `Definida por ${r.home.nights} noites no mesmo lugar` }, `sim · ${r.home.nights} noites`)
      : el('span', { className: 'muted', title: 'Poucas noites no mesmo lugar (ou o celular dorme na sede): alertas de casa desligados' }, 'não');
    body.append(el('tr', {},
      el('td', {}, name),
      el('td', {}, home),
      ...kinds.map(([kind]) => {
        const n = pending.filter((a) => a.kind === kind).length;
        return el('td', { className: `num${n ? '' : ' muted'}` }, String(n));
      })));
  }
}

function renderAlertList() {
  const list = $('alerts-list');
  list.replaceChildren();
  const alerts = filteredAlerts();
  if (!alerts.length) {
    list.append(el('li', { className: 'muted alerts-empty' }, 'Nenhum alerta com esses filtros no período.'));
    return;
  }
  let lastDay = null;
  for (const a of alerts.slice(0, ALERTS_RENDER_LIMIT)) {
    if (a.day !== lastDay) {
      lastDay = a.day;
      list.append(el('li', { className: 'alerts-day' }, dayLabel(a.day)));
    }
    list.append(renderAlertItem(a));
  }
  if (alerts.length > ALERTS_RENDER_LIMIT) {
    list.append(el('li', { className: 'muted alerts-empty' },
      `Mostrando ${ALERTS_RENDER_LIMIT} de ${alerts.length}. Filtre por vendedor ou tipo para ver os demais.`));
  }
}

function renderAlertItem(a) {
  const where = el('span', { className: 'alert-where' });
  if (a.latitude !== undefined && a.kind !== 'casa') {
    where.textContent = 'Buscando local…';
    fillAlertPlace(where, a);
  }
  const map = el('button', { type: 'button', className: 'link-button' }, 'Ver no mapa');
  map.addEventListener('click', () => showAlertOnMap(a));
  const actions = el('div', { className: 'row-actions' }, map);
  if (!a.review) {
    const justify = el('button', { type: 'button', className: 'link-button' }, 'Justificar');
    justify.addEventListener('click', () => openJustify(a, item));
    actions.append(justify);
  }
  const item = el('li', { className: `alert-item sev-${a.severity}${a.review ? ' justified' : ''}` },
    el('div', { className: 'alert-head' },
      el('span', { className: `pill sev-${a.severity}` }, SEVERITY_LABEL[a.severity]),
      el('strong', {}, a.label),
      el('span', { className: 'muted' }, `${deviceName(a.device)} · ${timeFmt.format(new Date(a.from))}`)),
    el('p', { className: 'alert-detail' }, a.detail),
    where,
    a.review ? renderReview(a) : null,
    actions);
  return item;
}

async function fillAlertPlace(span, a) {
  try {
    const place = await lookupPlace(a.latitude, a.longitude);
    if (!span.isConnected) return;
    span.replaceChildren();
    if (place.kind) {
      span.append(el('span', { className: `place-kind${LODGING.includes(place.kind) ? ' lodging' : ''}` }, place.kind));
    }
    // The name is often just the street ("Rua Rio Iguaçu"), already in the address.
    const name = place.name && !place.text.startsWith(place.name) ? place.name : null;
    span.append(` ${[name, place.text].filter(Boolean).join(' · ') || 'Endereço indisponível'}`);
  } catch {
    if (span.isConnected) span.textContent = 'Endereço indisponível';
  }
}

function renderReview(a) {
  const r = a.review;
  const who = r.reviewed_by === state.userEmail ? 'você' : r.reviewed_by;
  const remove = el('button', { type: 'button', className: 'link-button' }, 'Remover justificativa');
  remove.addEventListener('click', () => removeReview(a));
  return el('div', { className: 'alert-review' },
    el('span', {}, `Justificado por ${who} em ${dateTimeFmt.format(new Date(r.reviewed_at)).slice(0, 12)}: `),
    el('q', {}, r.note),
    ' ',
    remove);
}

function openJustify(a, item) {
  if (item.querySelector('.justify-form')) return;
  const note = el('textarea', { rows: 2, maxLength: 500, placeholder: 'Ex.: visita a prospect, reunião com cliente no hotel, médico' });
  const error = el('p', { className: 'error', hidden: true });
  const save = el('button', { type: 'submit' }, 'Salvar');
  const cancel = el('button', { type: 'button', className: 'secondary' }, 'Cancelar');
  const form = el('form', { className: 'justify-form' },
    el('label', {}, 'Justificativa', note), error, el('div', { className: 'form-actions' }, save, cancel));
  cancel.addEventListener('click', () => form.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = note.value.trim();
    if (text.length < 3) {
      error.textContent = 'Escreva a justificativa (pelo menos 3 letras).';
      error.hidden = false;
      return;
    }
    save.disabled = true;
    const { error: dbError } = await db.from('alert_reviews').upsert({
      device_id: a.deviceId, kind: a.kind, starts_at: a.from, note: text,
      reviewed_by: state.userEmail, reviewed_at: new Date().toISOString(),
    }, { onConflict: 'device_id,kind,starts_at' });
    save.disabled = false;
    if (dbError) {
      console.error(dbError);
      error.textContent = 'Não foi possível salvar a justificativa. Tente de novo em instantes.';
      error.hidden = false;
      return;
    }
    await refreshReviews();
  });
  item.append(form);
  note.focus();
}

async function removeReview(a) {
  const { error } = await db.from('alert_reviews').delete()
    .eq('device_id', a.deviceId).eq('kind', a.kind).eq('starts_at', a.from);
  if (error) {
    console.error(error);
    alertsStatus('Não foi possível remover a justificativa.', true);
    return;
  }
  await refreshReviews();
}

async function refreshReviews() {
  const { from, to } = readAlertsRange();
  try {
    await loadReviews(from, to);
  } catch (err) {
    console.error(err);
  }
  renderAlerts();
}

// Opens the person's day on the map with the alert's stop highlighted.
async function showAlertOnMap(a) {
  openAlerts(false);
  $('day').value = a.day;
  $('day-to').value = a.day;
  state.focusAt = a.from;
  await selectDevice(a.deviceId);
}

$('alerts-toggle').addEventListener('click', () => openAlerts($('alerts').hidden));
$('alerts-period').addEventListener('submit', (e) => {
  e.preventDefault();
  loadAlerts();
});
for (const id of ['alerts-device', 'alerts-kind', 'alerts-severity', 'alerts-justified']) {
  $(id).addEventListener('change', renderAlertList);
}
