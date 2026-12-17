/*
  applehugger.com admin: Event log tab (read-only).

  Shows what happened on the home servers, newest first, as a compact table: power cuts, UPS shutdowns,
  machines turning off and on, backups, rebuilds, monitors going down and up. Related events (one power
  cut, one disk swap) are folded into an "incident" row that opens to a timeline and its events.
  A date picker (calendar or typed) narrows the list to one day.

  Live: GET {statusUrl}/events?since=<ISO>&until=<ISO> with the same GitHub sign-in token as /status.
        Until the relay serves /events, the tab says it isn't switched on yet.
  Test mode (admin/?dev=1&view=events): reads admin/mock/events.json (git-ignored). "Now" is the
        file's generated_at, so the sample always reads as it did when it was written.

  An event: { id, time (ISO), source: achilles|woodlawn|pi|ups|all, kind, severity: ok|info|warning|problem,
              title, detail?, routine?, via?, incident? }
  An incident: { id, kind, title, started, ended|null }
*/
(() => {
  'use strict';

  const NAMES = { achilles: 'Achilles', woodlawn: 'Woodlawn', pi: 'Raspberry Pi' };
  const ORDER = ['achilles', 'woodlawn', 'pi'];
  // Sources that aren't one of the three machines: how they're labelled, and which filter shows them.
  // The UPS hangs off the Pi (as on Server status); "all" is something about every server at once.
  const EXTRA = { ups: ['UPS', 'pi'], all: ['All servers', '*'] };
  const sourceName = (s) => NAMES[s] || EXTRA[s]?.[0] || s;
  const inFilter = (s, m) => m === 'all' || s === m || EXTRA[s]?.[1] === m || EXTRA[s]?.[1] === '*';

  const ICON = { ok: '✓', info: '•', unknown: '?', warning: '!', problem: '✕' };
  const LABEL = { ok: 'OK', info: 'Information', unknown: 'Unknown', warning: 'Warning', problem: 'Problem' };
  const RANK = { ok: 0, info: 0, unknown: 1, warning: 2, problem: 3 };
  // Where an event came from: [short label for the table, full wording for the tooltip].
  const VIA = {
    ups_log: ['UPS log', 'From the UPS log'],
    windows_log: ['Windows log', 'From the Windows event log'],
    system_log: ['System log', 'From the system log'],
    kuma: ['Uptime Kuma', 'From Uptime Kuma'],
    report: ['Status report', 'From the status report'],
    relay: ['Relay', 'Noticed by the relay on its next report, so the time is approximate'],
  };
  const FIRST_DAYS = 7;
  const MORE_DAYS = 14;
  const REFRESH_MS = 60000;
  const DAY = 86400e3;

  // Windows sends its computer name in capitals; show it the way the rest of the page does.
  const DISPLAY_NAMES = { ACHILLES: 'Achilles' };
  const tidyNames = (s) => s.replace(/\b[A-Z][A-Z0-9-]+\b/g, (w) => DISPLAY_NAMES[w] || w);
  const esc = (s) =>
    tidyNames(String(s ?? '')).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sev = (s) => (s in RANK ? s : 'unknown');
  const worst = (list) => list.map(sev).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

  // ---------- state ----------
  let cfg = null;
  let root = null;
  let data = null;          // { generated_at, events, incidents }
  let error = null;
  let loading = false;
  let shown = false;
  let timer = null;
  let days = FIRST_DAYS;
  let machine = 'all';
  let showRoutine = true;
  let date = '';            // 'YYYY-MM-DD' when one day is picked
  const openInc = new Set();
  let autoOpened = false;   // the newest incident starts open, once

  const now = () => (cfg?.mock && data?.generated_at ? Date.parse(data.generated_at) : Date.now());

  // ---------- time ----------
  function dur(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    if (sec < 60) return 'under a minute';
    const m = Math.round(sec / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(sec / 3600), mm = Math.round((sec % 3600) / 60);
    if (h < 24) return mm ? `${h} h ${mm} min` : `${h} h`;
    const d = Math.floor(h / 24), hh = h % 24;
    return hh ? `${d} d ${hh} h` : `${d} d`;
  }
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  const isoDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const dayStart = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
  const addDays = (iso, n) => { const d = new Date(dayStart(iso)); d.setDate(d.getDate() + n); return isoDay(d); };
  const validDay = (iso) => /^\d{4}-\d{2}-\d{2}$/.test(iso) && !isNaN(dayStart(iso));
  function dayLabel(t) {
    const d = new Date(t), n = new Date(now());
    const y = new Date(n); y.setDate(n.getDate() - 1);
    const long = d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric', ...(d.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {}) });
    if (d.toDateString() === n.toDateString()) return ['Today', long];
    if (d.toDateString() === y.toDateString()) return ['Yesterday', long];
    return [long, ''];
  }
  const longDay = (t) => { const [a, b] = dayLabel(t); return b || a; };
  // "Today 10:02 AM", "Yesterday 6:12 PM", "Dec 5, 6:20 PM"
  function when(t) {
    const [day] = dayLabel(t);
    if (day === 'Today' || day === 'Yesterday') return `${day} ${clock(t)}`;
    return new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  // ---------- one event = one table row ----------
  function row(e, showDay, extraCls = '') {
    const s = sev(e.severity);
    const t = Date.parse(e.time);
    const approx = e.via === 'relay';
    const via = VIA[e.via];
    return (
      `<tr class="ev st-${s}${e.routine ? ' routine' : ''}${extraCls}">` +
      `<td class="c-time"><time datetime="${esc(e.time)}" title="${esc(new Date(t).toLocaleString())}${approx ? ' (approximate)' : ''}">` +
      `${approx ? '<span class="approx" aria-label="about">≈</span>' : ''}${esc(showDay ? when(t) : clock(t))}</time></td>` +
      `<td class="c-ico"><span class="ico-sm" role="img" aria-label="${LABEL[s]}">${ICON[s]}</span></td>` +
      `<td class="c-machine">${esc(sourceName(e.source))}</td>` +
      `<td class="c-title">${esc(e.title)}${e.routine ? '<span class="sr-only"> (routine)</span>' : ''}</td>` +
      `<td class="c-detail">${esc(e.detail || '')}</td>` +
      `<td class="c-via"${via ? ` title="${esc(via[1])}"` : ''}>${via ? esc(via[0]) : ''}</td>` +
      `</tr>`
    );
  }

  // ---------- power-outage timeline ----------
  // Each lane is a list of [startTime, state]; events move lanes between states.
  const LANE_STATES = {
    on: ['st-ok', 'On'],
    out: ['st-problem', 'Out'],
    battery: ['st-warning', 'On battery'],
    stopping: ['st-warning', 'Shutting down'],
    off: ['st-unknown', 'Off'],
    quiet: ['st-quiet', 'No reports'], // stopped reporting, with no shutdown in its log
  };
  function lanesFor(inc, events) {
    const start = Date.parse(inc.started);
    const end = Date.parse(inc.ended) || now();
    const pad = Math.max((end - start) * 0.04, 60e3);
    const from = start - pad, to = end + pad;
    const lanes = { power: [[from, 'on']], ...Object.fromEntries(ORDER.map((id) => [id, [[from, 'on']]])) };
    const stateOf = (id) => lanes[id][lanes[id].length - 1][1];
    const set = (id, t, state) => { if (lanes[id] && stateOf(id) !== state) lanes[id].push([t, state]); };
    for (const e of [...events].sort((a, b) => Date.parse(a.time) - Date.parse(b.time))) {
      const t = Date.parse(e.time);
      if (e.kind === 'power.lost') { set('power', t, 'out'); for (const id of ORDER) if (stateOf(id) === 'on') set(id, t, 'battery'); }
      else if (e.kind === 'power.restored') { set('power', t, 'on'); for (const id of ORDER) if (stateOf(id) === 'battery') set(id, t, 'on'); }
      else if (e.kind === 'host.shutdown') set(e.source, t, 'stopping');
      else if (e.kind === 'host.off') set(e.source, t, 'off');
      else if (e.kind === 'host.boot') set(e.source, t, 'on');
      else if (e.kind === 'reporting.stopped' && ['on', 'battery'].includes(lanes[e.source] && stateOf(e.source))) set(e.source, t, 'quiet');
      else if (e.kind === 'reporting.resumed' && lanes[e.source] && stateOf(e.source) !== 'on') set(e.source, t, 'on');
    }
    const used = new Set(Object.values(lanes).flatMap((l) => l.map(([, st]) => st)));
    const pct = (t) => ((t - from) / (to - from)) * 100;
    const ticks = [];
    const step = to - from > 8 * 3600e3 ? 3 * 3600e3 : to - from > 3 * 3600e3 ? 3600e3 : 30 * 60e3;
    for (let t = Math.ceil(from / step) * step; t < to; t += step) ticks.push(t);

    const laneHtml = (id, label) => {
      const segs = lanes[id].map(([t, state], i) => [t, lanes[id][i + 1]?.[0] ?? to, state]);
      const said = segs.map(([a, b, st]) => `${LANE_STATES[st][1]} ${clock(a)} to ${clock(b)}`).join(', ');
      return (
        `<div class="lane"><span class="lane-name">${esc(label)}</span>` +
        `<div class="lane-bar" role="img" aria-label="${esc(`${label}: ${said}`)}">` +
        segs.map(([a, b, st]) => {
          const [cls, word] = LANE_STATES[st];
          const w = pct(b) - pct(a);
          return `<span class="seg ${cls}" data-l="${pct(a).toFixed(2)}" data-w="${w.toFixed(2)}" title="${esc(`${word} · ${clock(a)} – ${clock(b)} (${dur(b - a)})`)}">` +
            (w > 14 ? `<span class="seg-txt">${esc(word)}${w > 22 ? ` · ${esc(dur(b - a))}` : ''}</span>` : '') + `</span>`;
        }).join('') +
        `</div></div>`
      );
    };
    return (
      `<div class="lanes" aria-label="Timeline">` +
      laneHtml('power', 'Wall power') +
      ORDER.map((id) => laneHtml(id, NAMES[id])).join('') +
      `<div class="lane lane-axis" aria-hidden="true"><span class="lane-name"></span><div class="axis">` +
      ticks.map((t) => `<span data-l="${pct(t).toFixed(2)}">${esc(clock(t).replace(':00', ''))}</span>`).join('') +
      `</div></div>` +
      `<p class="lane-key muted small" aria-hidden="true">` +
      ['on', 'battery', 'off', 'quiet', 'out'].filter((k) => k !== 'quiet' || used.has(k)).map((k) => `<span class="key ${LANE_STATES[k][0]}"><i></i>${k === 'out' ? 'Power out' : LANE_STATES[k][1]}</span>`).join('') +
      `</p></div>`
    );
  }

  function summaryFor(inc, events) {
    if (inc.kind !== 'power_outage') return '';
    const has = (id, ...kinds) => events.some((e) => e.source === id && kinds.includes(e.kind));
    const off = ORDER.filter((id) => has(id, 'host.off'));                                  // logged a clean shutdown
    const quiet = ORDER.filter((id) => !off.includes(id) && has(id, 'reporting.stopped'));   // just went silent
    const isBack = (id) => has(id, 'host.boot', 'reporting.resumed');
    const lost = events.find((e) => e.kind === 'power.lost');
    const restored = events.find((e) => e.kind === 'power.restored');
    const list = (ids) => (ids.length === 3 ? 'All 3 servers' : ids.map((id) => NAMES[id]).join(' and '));
    const parts = [];
    if (lost && restored) parts.push(`Power was out for ${dur(Date.parse(restored.time) - Date.parse(lost.time))}.`);
    if (off.length) parts.push(`${list(off)} shut down cleanly.`);
    if (quiet.length) parts.push(`${list(quiet)} stopped reporting${off.length ? ' (no shutdown was logged)' : ''}.`);
    const down = [...off, ...quiet];
    if (down.length) {
      const missing = down.filter((id) => !isBack(id));
      parts.push(missing.length ? `Not back yet: ${missing.map((id) => NAMES[id]).join(', ')}.` : `${down.length > 1 ? 'All' : 'It'} came back.`);
    }
    return parts.join(' ');
  }

  // An incident is its own <tbody>: a summary row that opens and closes, then the timeline and its events.
  function incidentHtml(inc, events, visible) {
    const start = Date.parse(inc.started);
    const end = Date.parse(inc.ended);
    const ongoing = isNaN(end);
    const s = worst(events.map((e) => e.severity));
    const shownSev = ongoing ? s : s === 'problem' ? 'warning' : s; // a finished incident is history, not an alarm
    const open = openInc.has(inc.id);
    const range = `${when(start)} – ${ongoing ? 'ongoing' : dayKey(start) === dayKey(end) ? clock(end) : when(end)}`;
    const summary = summaryFor(inc, events);
    const multiDay = !ongoing && dayKey(start) !== dayKey(end);
    const hidden = open ? '' : ' hidden';
    return (
      `<tbody class="inc st-${shownSev}${open ? ' open' : ''}">` +
      `<tr class="inc-head"><td colspan="6">` +
      `<button type="button" class="inc-toggle" data-ev-inc="${esc(inc.id)}" aria-expanded="${open}">` +
      `<span class="ico-sm" aria-hidden="true">${ICON[shownSev]}</span>` +
      `<span class="inc-title">${esc(inc.title)}</span>` +
      `<span class="inc-range">${esc(range)}</span>` +
      `<span class="inc-dur">${ongoing ? 'Ongoing' : esc(dur(end - start))}</span>` +
      (summary ? `<span class="inc-sum">${esc(summary)}</span>` : '') +
      `<span class="inc-count">${visible.length === events.length ? events.length : `${visible.length} of ${events.length}`} events</span>` +
      `<span class="inc-chev" aria-hidden="true">▸</span></button></td></tr>` +
      (inc.kind === 'power_outage' ? `<tr class="inc-lanes"${hidden}><td colspan="6">${lanesFor(inc, events)}</td></tr>` : '') +
      visible.map((e) => row(e, multiDay, ' inc-ev').replace('<tr ', `<tr${hidden} `)).join('') +
      `</tbody>`
    );
  }

  // ---------- draw ----------
  const COLS =
    `<colgroup><col class="w-time"><col class="w-ico"><col class="w-machine"><col class="w-title"><col class="w-detail"><col class="w-via"></colgroup>` +
    `<thead class="sr-only"><tr><th>Time</th><th>Status</th><th>Machine</th><th>Event</th><th>Details</th><th>Source</th></tr></thead>`;

  function toolbar() {
    const chips = [['all', 'All machines'], ...ORDER.map((id) => [id, NAMES[id]])]
      .map(([id, label]) => `<button type="button" data-ev-machine="${id}" aria-pressed="${machine === id}">${esc(label)}</button>`).join('');
    const today = isoDay(now());
    return (
      `<div class="ev-bar">` +
      `<div class="chips" role="group" aria-label="Machine">${chips}</div>` +
      `<div class="ev-date" role="group" aria-label="Date">` +
      `<button type="button" class="icon-btn" data-ev-day="-1" aria-label="Previous day"${date ? '' : ' disabled'}>‹</button>` +
      `<label><span class="sr-only">Show one day</span><input type="date" data-ev-date value="${esc(date)}" min="2020-01-01" max="${today}"></label>` +
      `<button type="button" class="icon-btn" data-ev-day="1" aria-label="Next day"${date && date < today ? '' : ' disabled'}>›</button>` +
      (date ? `<button type="button" class="btn-ghost small" data-ev-clear>All dates</button>` : '') +
      `</div>` +
      `<label class="ev-check"><input type="checkbox" data-ev-routine${showRoutine ? ' checked' : ''}> Routine events <span class="muted small">(backups, snapshots, checks)</span></label>` +
      `<span class="ev-updated muted small">${cfg.mock ? 'Sample data' : `Updated ${esc(clock(Date.now()))}`} · <button type="button" class="btn-ghost small" data-ev-refresh>Refresh</button></span>` +
      `</div>`
    );
  }

  function render() {
    if (!root) return;
    const body = root.querySelector('#events-main');
    if (!data) {
      body.innerHTML = error
        ? `<div class="dash-banner glass st-lost" role="status"><p class="headline">${esc(error)}</p>` +
          `<p class="banner-sub"><button type="button" class="btn-ghost small" data-ev-refresh>Try again</button></p></div>`
        : `<div class="dash-banner glass"><p class="headline">Loading the event log…</p></div>`;
      return;
    }

    // Which stretch of time: one picked day, or the last N days.
    const from = date ? dayStart(date) : now() - days * DAY;
    const to = date ? dayStart(addDays(date, 1)) : Infinity;
    const inWindow = (e) => { const t = Date.parse(e.time); return t >= from && t < to; };

    const all = (data.events || []).filter((e) => !isNaN(Date.parse(e.time)))
      .sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
    const incidents = Object.fromEntries((data.incidents || []).map((i) => [i.id, i]));
    const matches = (e) => inFilter(e.source, machine) && (showRoutine || !e.routine);
    const inRange = all.filter(inWindow);
    // Live, the relay says whether it keeps anything older than what it sent.
    const older = all.filter((e) => Date.parse(e.time) < from).length + (data.has_older ? 1 : 0);

    if (!autoOpened && !date) {
      const newest = inRange.find((e) => e.incident && incidents[e.incident]);
      if (newest) openInc.add(newest.incident);
      autoOpened = true;
    }

    // Walk newest first. Plain events gather into runs; an incident appears once, where its newest
    // event in view is, holding its events in view (on a picked day, only that day's).
    const groups = [];       // [{ key, t, parts: [html tbody] }]
    const placed = new Set();
    let run = [];
    let count = 0;
    const group = (t) => {
      const key = dayKey(t);
      if (!groups.length || groups[groups.length - 1].key !== key) { flush(); groups.push({ key, t, parts: [] }); }
      return groups[groups.length - 1];
    };
    const flush = () => { if (run.length && groups.length) groups[groups.length - 1].parts.push(`<tbody>${run.join('')}</tbody>`); run = []; };
    for (const e of inRange) {
      const t = Date.parse(e.time);
      const inc = e.incident && incidents[e.incident];
      if (inc) {
        if (placed.has(inc.id)) continue;
        placed.add(inc.id);
        const evs = all.filter((x) => x.incident === inc.id);
        const visible = evs.filter((x) => matches(x) && (!date || inWindow(x)));
        if (!visible.length) continue;
        count += visible.length;
        const g = group(t);
        flush();
        g.parts.push(incidentHtml(inc, evs, visible));
      } else {
        if (!matches(e)) continue;
        count += 1;
        group(t);
        run.push(row(e, false));
      }
    }
    flush();

    const lost = error ? `<p class="banner warn-line" role="status">${esc(error)} Showing what loaded earlier.</p>` : '';
    const where = machine === 'all' ? '' : ` on ${NAMES[machine]}`;
    const routineNote = showRoutine ? '' : ', not counting routine events';
    const list = groups.length
      ? groups.map((g) => {
          const [a, b] = dayLabel(g.t);
          return `<section class="ev-day" aria-label="${esc(b ? `${a}, ${b}` : a)}"><h3 class="ev-day-h">${esc(a)}${b ? ` <span class="muted">${esc(b)}</span>` : ''}</h3>` +
            `<div class="ev-table-wrap"><table class="ev-table">${COLS}${g.parts.join('')}</table></div></section>`;
        }).join('')
      : `<div class="dcard glass empty-ev"><p class="muted">Nothing${esc(where)} ${date ? `on ${esc(longDay(dayStart(date)))}` : `in the last ${days} days`}${routineNote}.</p></div>`;

    const foot = date && !count ? ''
      : date
      ? `<p class="ev-foot muted small">Showing ${count} event${count === 1 ? '' : 's'}${esc(where)} on ${esc(longDay(dayStart(date)))}.</p>`
      : `<p class="ev-foot muted small">Showing ${count} event${count === 1 ? '' : 's'}${esc(where)} from the last ${days} days. ` +
        (older > 0 ? `<button type="button" class="btn-ghost small" data-ev-more>Show ${MORE_DAYS} more days</button>` : 'That’s everything kept so far.') + `</p>`;

    // Keep focus on the date box while someone is typing a date into it.
    const typing = document.activeElement?.matches?.('[data-ev-date]');
    body.innerHTML = toolbar() + lost + `<div class="ev-days">${list}</div>` + foot;
    if (typing) body.querySelector('[data-ev-date]')?.focus();
    // The page's security policy blocks style="" in HTML, so timeline positions are set here instead.
    body.querySelectorAll('[data-l]').forEach((el) => {
      el.style.left = `${el.dataset.l}%`;
      if (el.dataset.w) el.style.width = `${el.dataset.w}%`;
    });
  }

  // ---------- fetch ----------
  async function load() {
    if (loading || !cfg) return;
    loading = true;
    try {
      let res;
      if (cfg.mock) {
        res = await fetch('mock/events.json', { cache: 'no-store' });
        if (res.status === 404) throw new Error('admin/mock/events.json is missing.');
      } else {
        if (!cfg.url) throw new Error('The status relay isn’t connected yet.');
        const since = new Date(date ? dayStart(date) : Date.now() - (days + 1) * DAY).toISOString();
        const until = date ? `&until=${encodeURIComponent(new Date(dayStart(addDays(date, 1))).toISOString())}` : '';
        res = await fetch(`${cfg.url.replace(/\/$/, '')}/events?since=${encodeURIComponent(since)}${until}`, {
          headers: { Authorization: `Bearer ${cfg.getToken()}` },
          cache: 'no-store',
        });
        if (res.status === 404) throw new Error('The event log isn’t switched on yet: the status relay needs updating first.');
      }
      if (res.status === 401) { const cb = cfg.onSignedOut; stop(); cb('Your sign-in expired. Sign in again to see the event log.'); return; }
      if (res.status === 403) throw new Error('This GitHub account isn’t allowed to see the event log.');
      if (!res.ok) throw new Error(`The relay answered ${res.status}.`);
      data = await res.json();
      error = null;
    } catch (e) {
      error = e.message || 'Couldn’t load the event log.';
    } finally {
      loading = false;
      render();
    }
  }

  // Picking a day: the mock has everything already; live, the relay is asked for that day.
  function pickDate(iso) {
    date = iso && validDay(iso) ? (iso > isoDay(now()) ? isoDay(now()) : iso) : '';
    if (cfg.mock) render(); else load();
  }

  function onClick(e) {
    const m = e.target.closest('[data-ev-machine]');
    if (m) { machine = m.dataset.evMachine; return render(); }
    const inc = e.target.closest('[data-ev-inc]');
    if (inc) {
      const id = inc.dataset.evInc;
      if (openInc.has(id)) openInc.delete(id); else openInc.add(id);
      return render();
    }
    const step = e.target.closest('[data-ev-day]');
    if (step && date) return pickDate(addDays(date, Number(step.dataset.evDay)));
    if (e.target.closest('[data-ev-clear]')) return pickDate('');
    if (e.target.closest('[data-ev-more]')) { days += MORE_DAYS; return cfg.mock ? render() : load(); }
    if (e.target.closest('[data-ev-refresh]')) return load();
  }
  function onChange(e) {
    if (e.target.matches('[data-ev-routine]')) { showRoutine = e.target.checked; render(); }
    // "change" fires once a whole date is picked or typed. While the year is still being typed the
    // browser already reports years like 0002 or 0020, so wait until it's a real year.
    if (e.target.matches('[data-ev-date]')) {
      const v = e.target.value;
      if (v && Number(v.slice(0, 4)) < 2000) return;
      pickDate(v);
    }
  }

  // ---------- lifecycle (admin.js calls these) ----------
  function start(options) {
    stop();
    cfg = options;
    root = document.querySelector('#view-events');
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
  }
  function show() {
    if (!cfg || shown) return;
    shown = true;
    if (!data) render();
    load();
    timer = setInterval(() => {
      const typing = document.activeElement?.matches?.('[data-ev-date]');
      if (document.visibilityState === 'visible' && !typing) load();
    }, REFRESH_MS);
  }
  function hide() {
    shown = false;
    clearInterval(timer);
    timer = null;
  }
  function stop() {
    hide();
    if (root) {
      root.removeEventListener('click', onClick);
      root.removeEventListener('change', onChange);
      root.querySelector('#events-main').innerHTML = '';
    }
    root = null; cfg = null; data = null; error = null; days = FIRST_DAYS; date = '';
    openInc.clear(); autoOpened = false;
  }

  window.AdminEvents = { start, show, hide, stop };
})();
