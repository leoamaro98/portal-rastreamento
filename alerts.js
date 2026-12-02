'use strict';
// Deviation alerts: where a salesperson spent business hours, and signs that the phone
// stopped telling where it was. Rules agreed with the client on 03/12/2026. Pure and
// DOM-free (window.Alerts in the browser, require() in the Node tests).
(function (root) {
  const Stops = root.Stops || (typeof require === 'function' ? require('./stops.js') : null);
  const { distanceM } = Stops;

  const RULES = {
    // Monday–Friday, 08:00–18:00 without the 12:00–13:30 lunch break.
    workdays: [1, 2, 3, 4, 5],
    // National holidays (and Carnival / Corpus Christi, usually off) are not business
    // days; Curitiba's 08/09 too. Extend the list every year.
    holidays: [
      '2026-01-01', '2026-02-16', '2026-02-17', '2026-04-03', '2026-04-21', '2026-05-01',
      '2026-06-04', '2026-09-07', '2026-09-08', '2026-10-12', '2026-11-02', '2026-11-15',
      '2026-11-20', '2026-12-25',
      '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-26', '2027-04-21', '2027-05-01',
      '2027-05-27', '2027-09-07', '2027-09-08', '2027-10-12', '2027-11-02', '2027-11-15',
      '2027-11-20', '2027-12-25',
    ],
    windows: [['08:00', '12:00'], ['13:30', '18:00']],
    // Home = where the phone spends most nights; a night is 22:00–06:00.
    nightFromHour: 22,
    nightToHour: 6,
    homeMinNights: 3,
    homeRadiusM: 250,
    // A night spot this far from home counts as sleeping away (hotel, trip).
    awayFromHomeM: 2000,
    customerRadiusM: 300,
    hotelRadiusM: 300,
    minHomeMin: 60,
    minOtherMin: 45,
    minHotelMin: 60,
    // Fixes arrive every ~15 min (median) but gaps of 1 h are common (1.4 per phone per
    // business day in Nov/2026); 2 h keeps the alert meaningful.
    gapMin: 120,
    // Back within this distance after a silence = probably stayed put (indoor jitter at
    // the head office reached 300 m).
    samePlaceM: 500,
    // Identical coordinates from GPS fixes: a real receiver always jitters a little.
    // Passive fixes repeat a cached position by design and are left out.
    frozenMinFixes: 4,
    frozenMinMin: 60,
    // Without a fix, presence at a stop is assumed this long after its last fix.
    tailMin: 15,
    // Fixes closer than this to the next stop are treated as continuous presence.
    joinGapMin: 30,
  };

  // Customer positions precise enough to confirm a visit; city centres are not.
  const VISIT_LEVELS = ['numero', 'rua', 'cep'];

  const KINDS = {
    casa: { label: 'Em casa no horário comercial', short: 'Em casa', severity: 'alta' },
    local: { label: 'Parado em local que não é cliente', short: 'Fora de cliente', severity: 'media' },
    hotel: { label: 'No hotel no horário comercial', short: 'Hotel', severity: 'media' },
    // Low: the customer list has only active companies, so visits to prospects, works and
    // architects also end up here (only 20% of field stops in Nov/2026 were at a listed
    // customer).
    'sem-cliente': { label: 'Dia sem visita a cliente', short: 'Dia sem cliente', severity: 'baixa' },
    'sem-posicao': { label: 'Sem posição no horário comercial', short: 'Sem posição', severity: 'media' },
    congelada: { label: 'Posição congelada', short: 'Congelada', severity: 'alta' },
    pernoite: { label: 'Pernoite fora de casa', short: 'Pernoite', severity: 'info' },
  };

  // Brasília has had a fixed -03:00 offset since 2019.
  const OFFSET_MS = 3 * 3600e3;
  const MIN = 60e3;
  const ms = (iso) => new Date(iso).getTime();
  const localDate = (t) => new Date(t - OFFSET_MS);
  const localDay = (t) => localDate(t).toISOString().slice(0, 10);
  const localHour = (t) => localDate(t).getUTCHours();
  const dayStart = (day) => Date.parse(`${day}T00:00:00Z`) + OFFSET_MS;
  const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const hhmm = (t) => localDate(t).toISOString().slice(11, 16);
  const iso = (t) => new Date(t).toISOString();

  function minutesLabel(min) {
    const m = Math.round(min);
    if (m < 60) return `${m} min`;
    return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
  }

  function isWorkday(day, rules) {
    return rules.workdays.includes(new Date(`${day}T12:00:00Z`).getUTCDay())
      && !(rules.holidays || []).includes(day);
  }

  // The part of [a, b) inside business hours, for the text: a stop from 00:19 to 09:24
  // reads "das 08:00 às 09:24".
  function businessSpan(a, b, rules) {
    let first = null;
    let last = null;
    for (let day = localDay(a); dayStart(day) < b; day = addDays(day, 1)) {
      for (const [ws, we] of businessWindows(day, rules)) {
        const s = Math.max(a, ws);
        const e = Math.min(b, we);
        if (e > s) {
          if (first === null) first = s;
          last = e;
        }
      }
    }
    return first === null ? null : [first, last];
  }

  // Business windows of one day as [start, end] instants.
  function businessWindows(day, rules) {
    if (!isWorkday(day, rules)) return [];
    const base = dayStart(day);
    const at = (hm) => base + (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3))) * MIN;
    return rules.windows.map(([a, b]) => [at(a), at(b)]);
  }

  // Minutes of [a, b) that fall inside business hours, across days.
  function businessMinutes(a, b, rules) {
    let total = 0;
    for (let day = localDay(a); dayStart(day) < b; day = addDays(day, 1)) {
      for (const [ws, we] of businessWindows(day, rules)) {
        total += Math.max(0, Math.min(b, we) - Math.max(a, ws)) / MIN;
      }
    }
    return total;
  }

  // The night a fix belongs to: 22:00 of day D to 06:00 of D+1 is night "D".
  function nightOf(t, rules) {
    const h = localHour(t);
    if (h >= rules.nightFromHour) return localDay(t);
    if (h < rules.nightToHour) return localDay(t - 24 * 3600e3);
    return null;
  }

  // The point with most neighbours within radius: robust to the odd misreading.
  function medoid(points, radius) {
    let best = null;
    let bestCount = -1;
    for (const p of points) {
      const n = points.filter((q) => distanceM(p, q) <= radius).length;
      if (n > bestCount) { best = p; bestCount = n; }
    }
    return best ? { latitude: best.latitude, longitude: best.longitude, count: bestCount } : null;
  }

  // One representative spot per night: { night, latitude, longitude, fixes }.
  function nightSpots(positions, rules = RULES) {
    const byNight = new Map();
    for (const p of positions) {
      const night = nightOf(ms(p.fix_time), rules);
      if (night) (byNight.get(night) || byNight.set(night, []).get(night)).push(p);
    }
    return [...byNight].map(([night, list]) => {
      const m = medoid(list, rules.homeRadiusM);
      return { night, latitude: m.latitude, longitude: m.longitude, fixes: list.length };
    }).sort((a, b) => (a.night < b.night ? -1 : 1));
  }

  // Home = the night spot shared by most nights (at least homeMinNights).
  function inferHome(spots, rules = RULES) {
    let best = null;
    for (const s of spots) {
      const near = spots.filter((o) => distanceM(s, o) <= rules.homeRadiusM);
      if (!best || near.length > best.length) best = near;
    }
    if (!best || best.length < rules.homeMinNights) return null;
    const avg = (k) => best.reduce((sum, s) => sum + s[k], 0) / best.length;
    return { latitude: avg('latitude'), longitude: avg('longitude'), nights: best.length };
  }

  function nearestCustomer(p, customers, radius) {
    const dLat = radius / 111000;
    let best = null;
    let bestD = Infinity;
    for (const c of customers) {
      if (Math.abs(c.latitude - p.latitude) > dLat || !VISIT_LEVELS.includes(c.geocode_level)) continue;
      const d = distanceM(p, c);
      if (d <= radius && d < bestD) { best = c; bestD = d; }
    }
    return best;
  }

  // What a stop was: home, an allowed place (head office), a customer, the hotel the
  // person slept at, or somewhere else.
  function classify(stop, ctx) {
    const { rules } = ctx;
    const place = ctx.places.find((pl) => distanceM(stop, pl) <= (pl.radius_m || rules.customerRadiusM));
    if (place) return { type: 'permitido', place };
    if (ctx.home && distanceM(stop, ctx.home) <= rules.homeRadiusM) return { type: 'casa' };
    const customer = nearestCustomer(stop, ctx.customers, rules.customerRadiusM);
    if (customer) return { type: 'cliente', customer };
    const day = localDay(ms(stop.from));
    const hotel = [ctx.awayNights.get(addDays(day, -1)), ctx.awayNights.get(day)]
      .find((s) => s && distanceM(stop, s) <= rules.hotelRadiusM);
    if (hotel) return { type: 'hotel' };
    return { type: 'outro' };
  }

  function makeAlert(kind, deviceId, startT, endT, extra) {
    return {
      key: `${deviceId}|${kind}|${iso(startT)}`,
      kind,
      label: KINDS[kind].label,
      severity: extra.severity || KINDS[kind].severity,
      deviceId,
      day: localDay(startT),
      from: iso(startT),
      to: iso(endT),
      ...extra,
    };
  }

  // positions: one phone's fixes, ordered, covering the range plus a lookback (for home).
  // Returns { home, alerts }. Days run from..to (yyyy-mm-dd, Brasília); now caps today.
  function computeAlerts({ deviceId, positions, customers = [], places = [], from, to, now = Date.now(), rules = RULES }) {
    const alerts = [];
    const rangeStart = dayStart(from);
    const rangeEnd = Math.min(dayStart(addDays(to, 1)), now);
    const { kept } = Stops.splitOutliers(positions);

    // Nights at an allowed place (some phones sleep at the head office, or keep repeating
    // its position) say nothing about where the person lives.
    const atPlace = (p) => places.some((pl) => distanceM(p, pl) <= (pl.radius_m || rules.customerRadiusM));
    const spots = nightSpots(kept, rules).filter((s) => !atPlace(s));
    const home = inferHome(spots, rules);
    const awayNights = new Map(home
      ? spots.filter((s) => distanceM(s, home) > rules.awayFromHomeM).map((s) => [s.night, s])
      : []);
    const ctx = { rules, home, places, customers, awayNights };

    // Stops per day, with how long the person was there.
    const byDay = new Map();
    for (const p of kept) {
      const day = localDay(ms(p.fix_time));
      if (day >= from && day <= to) (byDay.get(day) || byDay.set(day, []).get(day)).push(p);
    }
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const dayEnd = Math.min(dayStart(addDays(day, 1)), now);
      const stops = Stops.buildStops(byDay.get(day) || []);
      let customerMin = 0;
      let allowedMin = 0;
      let businessFixes = 0;
      stops.forEach((stop, i) => {
        const next = stops[i + 1];
        const start = ms(stop.from);
        const last = ms(stop.to);
        const end = next && ms(next.from) - last <= rules.joinGapMin * MIN
          ? ms(next.from)
          : Math.min(last + rules.tailMin * MIN, dayEnd);
        const minutes = businessMinutes(start, end, rules);
        if (minutes > 0) businessFixes += stop.count;
        if (minutes <= 0) return;
        const what = classify(stop, ctx);
        const where = { latitude: stop.latitude, longitude: stop.longitude, minutes };
        const [bs, be] = businessSpan(start, end, rules);
        const span = `das ${hhmm(bs)} às ${hhmm(be)} (${minutesLabel(minutes)} no horário comercial)`;
        if (what.type === 'cliente') customerMin += minutes;
        if (what.type === 'permitido') allowedMin += minutes;
        if (what.type === 'casa' && minutes >= rules.minHomeMin) {
          alerts.push(makeAlert('casa', deviceId, bs, be, { ...where, detail: `Em casa ${span}.` }));
        } else if (what.type === 'hotel' && minutes >= rules.minHotelMin) {
          alerts.push(makeAlert('hotel', deviceId, bs, be, { ...where, detail: `No local onde dormiu, longe de casa, ${span}.` }));
        } else if (what.type === 'outro' && minutes >= rules.minOtherMin) {
          alerts.push(makeAlert('local', deviceId, bs, be, { ...where, detail: `Parado ${span}, a mais de ${rules.customerRadiusM} m de qualquer cliente.` }));
        }
      });
      // A whole business day without a customer stop; today only once it is over.
      const windows = businessWindows(day, rules);
      const dayOver = windows.length && now >= windows[windows.length - 1][1];
      if (dayOver && businessFixes > 0 && customerMin === 0) {
        const note = allowedMin >= 60 ? ` ${minutesLabel(allowedMin)} em local permitido (sede).` : '';
        alerts.push(makeAlert('sem-cliente', deviceId, windows[0][0], windows[windows.length - 1][1], {
          detail: `Nenhuma parada a até ${rules.customerRadiusM} m de um cliente no horário comercial.${note}`,
        }));
      }
    }

    // Long silences: between two fixes, or from the last fix until now / end of range.
    const silences = kept.map((p, i) => [p, kept[i + 1] || null]);
    for (const [a, b] of silences) {
      const start = Math.max(ms(a.fix_time), rangeStart);
      const end = Math.min(b ? ms(b.fix_time) : rangeEnd, rangeEnd);
      if (end <= start) continue;
      const minutes = businessMinutes(start, end, rules);
      if (minutes < rules.gapMin) continue;
      let detail;
      let severity;
      if (!b) {
        detail = `Nenhuma posição desde ${localDay(ms(a.fix_time)).split('-').reverse().slice(0, 2).join('/')} ${hhmm(ms(a.fix_time))} (${minutesLabel(minutes)} no horário comercial).`;
      } else {
        const moved = distanceM(a, b);
        severity = moved > rules.samePlaceM ? 'alta' : 'baixa';
        detail = moved > rules.samePlaceM
          ? `${minutesLabel(minutes)} sem posição no horário comercial; reapareceu a ${(moved / 1000).toFixed(1).replace('.', ',')} km de onde estava.`
          : `${minutesLabel(minutes)} sem posição no horário comercial; reapareceu no mesmo local (provavelmente parado).`;
      }
      alerts.push(makeAlert('sem-posicao', deviceId, ms(a.fix_time), b ? ms(b.fix_time) : rangeEnd, {
        latitude: a.latitude, longitude: a.longitude, minutes, severity, detail,
      }));
    }

    // Frozen coordinates (all GPS fixes, identical, for an hour or more).
    let run = [];
    const flush = () => {
      if (run.length >= rules.frozenMinFixes) {
        const start = ms(run[0].fix_time);
        const end = ms(run[run.length - 1].fix_time);
        const within = end >= rangeStart && start < rangeEnd;
        if (within && (end - start) / MIN >= rules.frozenMinMin && businessMinutes(start, end, rules) > 0) {
          alerts.push(makeAlert('congelada', deviceId, start, end, {
            latitude: run[0].latitude, longitude: run[0].longitude, minutes: (end - start) / MIN,
            detail: `${run.length} posições de GPS com a mesma coordenada exata das ${hhmm(start)} às ${hhmm(end)}; um GPS real sempre oscila alguns metros.`,
          }));
        }
      }
      run = [];
    };
    for (const p of positions) {
      const same = run.length && p.latitude === run[0].latitude && p.longitude === run[0].longitude;
      if (p.provider !== 'GPS') { flush(); continue; }
      if (!same) flush();
      run.push(p);
    }
    flush();

    // Nights away from home, for context (trips).
    for (const s of awayNights.values()) {
      if (s.night < addDays(from, -1) || s.night > to) continue;
      const start = dayStart(s.night) + rules.nightFromHour * 60 * MIN;
      const km = (distanceM(s, home) / 1000).toFixed(0);
      alerts.push(makeAlert('pernoite', deviceId, start, start + 8 * 60 * MIN, {
        latitude: s.latitude, longitude: s.longitude,
        detail: `Passou a noite a ${km} km de casa.`,
      }));
    }

    alerts.sort((a, b) => (a.from < b.from ? -1 : 1));
    return { home, alerts };
  }

  const api = { RULES, KINDS, computeAlerts, nightSpots, inferHome, businessMinutes, classify };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Alerts = api;
})(typeof window !== 'undefined' ? window : globalThis);
