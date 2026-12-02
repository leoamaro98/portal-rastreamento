'use strict';
// Customer visits: stops of a salesperson's phone next to a customer on the map, and the
// ERP orders of that customer in the days after. Pure and DOM-free (window.Visits in the
// browser, require() in the Node tests). Uses stops.js for stops and alerts.js for home.
(function (root) {
  const Stops = root.Stops || (typeof require === 'function' ? require('./stops.js') : null);
  const Alerts = root.Alerts || (typeof require === 'function' ? require('./alerts.js') : null);
  const { distanceM } = Stops;

  const RULES = {
    // Same radius as the alerts: an address geocoded at street level can be ~200 m off.
    customerRadiusM: 300,
    // Only addresses found down to the street count; a city centre says nothing.
    levels: ['numero', 'rua', 'cep'],
    // The company itself is a customer in the ERP (R. Arthur Martins Franco, 720, ~800 m
    // from the head office): going there is work, not a customer visit.
    ownCompany: /^RFN ACABAMENTOS\b/i,
    // Shops are open by day; a stop next to a customer at night is the hotel or home.
    dayFromHour: 7,
    dayToHour: 20,
    // With a fix every ~15 min, two fixes at the same place mean ≥ ~15 min there: a
    // visit. One fix is a short visit, or just driving by: shown as "rápida".
    confirmedFixes: 2,
    // How long the stop lasted: until the next fix when it came within 30 min, else
    // 15 min after the last fix (the same estimate as the alerts).
    joinGapMin: 30,
    tailMin: 15,
    // An order counts as following a visit when the customer ordered the same day or in
    // the 7 days after.
    windowDays: 7,
    homeRadiusM: 250,
  };

  const OFFSET_MS = 3 * 3600e3;
  const MIN = 60e3;
  const ms = (iso) => new Date(iso).getTime();
  const localDate = (t) => new Date(t - OFFSET_MS);
  const localDay = (t) => localDate(t).toISOString().slice(0, 10);
  const localHour = (t) => localDate(t).getUTCHours();
  const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const iso = (t) => new Date(t).toISOString();
  const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400e3);

  // The customer a stop was at: one of the salesperson's own customers when any is in
  // reach (shopping streets have several), else the nearest.
  function customerAt(stop, customers, repCodes, rules) {
    const dLat = rules.customerRadiusM / 111000;
    let best = null;
    let nearby = 0;
    for (const c of customers) {
      if (Math.abs(c.latitude - stop.latitude) > dLat || !rules.levels.includes(c.geocode_level)) continue;
      if (rules.ownCompany.test(c.legal_name || '')) continue;
      const d = distanceM(stop, c);
      if (d > rules.customerRadiusM) continue;
      nearby += 1;
      const own = repCodes.has(c.sales_rep_code);
      if (!best || (own && !best.own) || (own === best.own && d < best.distanceM)) best = { customer: c, own, distanceM: d };
    }
    return best && { ...best, nearby };
  }

  // orders: [{ customer_code, ordered_on, kind, total, order_no, rep_code, rep_name }]
  function indexOrders(orders) {
    const byCustomer = new Map();
    for (const o of orders) (byCustomer.get(o.customer_code) || byCustomer.set(o.customer_code, []).get(o.customer_code)).push(o);
    for (const list of byCustomer.values()) list.sort((a, b) => (a.ordered_on < b.ordered_on ? -1 : 1));
    return byCustomer;
  }

  // positions: one phone's fixes, ordered, covering the range plus a lookback (for home).
  // repCodes: the phone's ERP salesperson codes. Returns { home, visits }.
  function computeVisits({ deviceId, positions, customers = [], places = [], orders = [], repCodes = [],
    from, to, now = Date.now(), rules = RULES }) {
    const reps = new Set(repCodes);
    const { kept } = Stops.splitOutliers(positions);
    const atPlace = (p) => places.some((pl) => distanceM(p, pl) <= (pl.radius_m || rules.customerRadiusM));
    const home = Alerts.inferHome(Alerts.nightSpots(kept).filter((s) => !atPlace(s)));
    const ordersByCustomer = indexOrders(orders);
    const today = localDay(now);

    const byDay = new Map();
    for (const p of kept) {
      const day = localDay(ms(p.fix_time));
      if (day >= from && day <= to) (byDay.get(day) || byDay.set(day, []).get(day)).push(p);
    }

    const visits = [];
    for (const [day, fixes] of [...byDay.entries()].sort()) {
      const stops = Stops.buildStops(fixes);
      const dayEnd = Math.min(Date.parse(`${addDays(day, 1)}T00:00:00Z`) + OFFSET_MS, now);
      let previous = null;
      stops.forEach((stop, i) => {
        const start = ms(stop.from);
        const hour = localHour(start);
        if (hour < rules.dayFromHour || hour >= rules.dayToHour) return;
        if (atPlace(stop)) return;
        if (home && distanceM(stop, home) <= rules.homeRadiusM) return;
        const hit = customerAt(stop, customers, reps, rules);
        if (!hit) return;
        const next = stops[i + 1];
        const last = ms(stop.to);
        const end = next && ms(next.from) - last <= rules.joinGapMin * MIN
          ? ms(next.from)
          : Math.min(last + rules.tailMin * MIN, dayEnd);
        // The same customer again right after (a fix that wandered out and back) is one visit.
        if (previous && previous.customer.erp_code === hit.customer.erp_code
          && start - ms(previous.to) <= rules.joinGapMin * MIN) {
          previous.to = iso(end);
          previous.fixes += stop.count;
          previous.minutes = Math.round((end - ms(previous.from)) / MIN);
          previous.confirmed = previous.fixes >= rules.confirmedFixes;
          return;
        }
        const visit = {
          key: `${deviceId}|${hit.customer.erp_code}|${stop.from}`,
          deviceId,
          day,
          from: stop.from,
          to: iso(end),
          minutes: Math.round((end - start) / MIN),
          fixes: stop.count,
          confirmed: stop.count >= rules.confirmedFixes,
          latitude: stop.latitude,
          longitude: stop.longitude,
          customer: hit.customer,
          own: hit.own,
          nearby: hit.nearby,
        };
        visits.push(visit);
        previous = visit;
      });
    }

    // What the customer ordered from the visit day to windowDays after.
    for (const v of visits) {
      const until = addDays(v.day, rules.windowDays);
      v.orders = (ordersByCustomer.get(v.customer.erp_code) || [])
        .filter((o) => o.ordered_on >= v.day && o.ordered_on <= until);
      v.windowOpen = until > today;
    }
    return { home, visits };
  }

  // Per salesperson over from..to: visits, portfolio coverage, and how many of their
  // orders had a visit to that customer in the windowDays before.
  function summarize({ visits, customers = [], orders = [], repCodes = [], from, to, rules = RULES }) {
    const reps = new Set(repCodes);
    const confirmed = visits.filter((v) => v.confirmed);
    const visited = new Set(visits.map((v) => v.customer.erp_code));
    const portfolio = customers.filter((c) => reps.has(c.sales_rep_code));
    const portfolioVisited = portfolio.filter((c) => visited.has(c.erp_code)).length;
    const visitDays = new Map();
    for (const v of visits) {
      (visitDays.get(v.customer.erp_code) || visitDays.set(v.customer.erp_code, []).get(v.customer.erp_code)).push(v.day);
    }
    const repOrders = orders.filter((o) => o.kind === 'pedido' && reps.has(o.rep_code)
      && o.ordered_on >= from && o.ordered_on <= to);
    const afterVisit = repOrders.filter((o) => (visitDays.get(o.customer_code) || [])
      .some((d) => d <= o.ordered_on && daysBetween(d, o.ordered_on) <= rules.windowDays));
    const sum = (list) => list.reduce((s, o) => s + Number(o.total || 0), 0);
    const withOrder = visits.filter((v) => v.orders.some((o) => o.kind === 'pedido'));
    return {
      visits: confirmed.length,
      quick: visits.length - confirmed.length,
      customers: visited.size,
      portfolio: portfolio.length,
      portfolioVisited,
      visitsWithOrder: withOrder.length,
      orders: repOrders.length,
      ordersTotal: sum(repOrders),
      ordersAfterVisit: afterVisit.length,
      ordersAfterVisitTotal: sum(afterVisit),
    };
  }

  const api = { RULES, computeVisits, summarize, customerAt };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Visits = api;
})(typeof window !== 'undefined' ? window : globalThis);
