/*
  applehugger.com admin: home server status dashboard (read-only).

  Reads GET {statusUrl}/status from the status relay on Cloudflare, sending the GitHub sign-in token the
  admin page already has. The relay checks that token with GitHub on the server, so the data is only ever
  sent to the site owner. Nothing about the home network is stored in this file or in the repo.

  Test mode (admin/?dev=1): reads admin/mock/status.json instead (that folder is git-ignored).
    &age=<seconds>  pretend every source's data is that much older (to test stale / "No data")
    &fail=1         pretend the relay can't be reached (to test "Connection lost")
    &mock=<name>    read admin/mock/<name>.json instead of status.json
*/
(() => {
  'use strict';

  const RANK = { ok: 0, unknown: 1, warning: 2, problem: 3 };
  const LABEL = { ok: 'OK', unknown: 'Unknown', warning: 'Warning', problem: 'Problem' };
  const ICON = { ok: '✓', unknown: '?', warning: '!', problem: '✕' };
  // Seconds before a source's data counts as old (warning) and as gone (problem), by the relay's receive time.
  const STALE = { pi: [180, 600], achilles: [900, 1800], woodlawn: [900, 1800] };
  const SOURCE_ORDER = ['achilles', 'woodlawn', 'pi'];
  const REFRESH_MS = 30000;

  // Windows sends its computer name in capitals; show it in the case used everywhere else. Display only:
  // matching checks to machines (hcGroups, kumaGroups) still reads the names exactly as they arrive.
  const DISPLAY_NAMES = { ACHILLES: 'Achilles' };
  const tidyNames = (s) => s.replace(/\b[A-Z][A-Z0-9-]+\b/g, (w) => DISPLAY_NAMES[w] || w);
  const esc = (s) =>
    tidyNames(String(s ?? '')).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (s) => (s in RANK ? s : 'unknown');
  const worst = (list) => list.map(norm).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');
  const num = (v, digits = 0) => (typeof v === 'number' && isFinite(v) ? v.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—');

  // ---------- state ----------
  let cfg = null;        // { url, getToken, onSignedOut, mock, mockAge, mockFail }
  let root = null;
  let data = null;       // last good /status response
  let fetchedAt = 0;     // local time that response arrived
  let error = null;      // current problem reaching the relay, if any
  let busy = false;
  let timer = null;
  let ticker = null;
  let alertsDrawn = false;
  let tab = 'achilles';  // which machine's details are showing
  let DIM = false;       // while true, "ok" is drawn as "Was OK" (stale data must never look green)

  // ---------- time ----------
  function dur(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec} s`;
    const m = Math.round(sec / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(sec / 3600), mm = Math.round((sec % 3600) / 60);
    if (h < 24) return mm ? `${h} h ${mm} min` : `${h} h`;
    const d = Math.floor(h / 24), hh = h % 24;
    return hh ? `${d} d ${hh} h` : `${d} d`;
  }
  function when(iso) {
    const t = Date.parse(iso);
    if (!iso || isNaN(t)) return '<span class="muted">—</span>';
    const diff = (Date.now() - t) / 1000;
    const rel = Math.abs(diff) < 30 ? 'just now' : diff > 0 ? `${dur(diff)} ago` : `in ${dur(-diff)}`;
    const abs = new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `<time datetime="${esc(iso)}" title="${esc(abs)}">${esc(abs)} <span class="muted">· ${esc(rel)}</span></time>`;
  }

  // ---------- small pieces ----------
  function pill(status, text) {
    let s = norm(status);
    let label = text || LABEL[s];
    if (DIM && s === 'ok') { s = 'unknown'; label = text ? `${text} (old)` : 'Was OK'; }
    return `<span class="pill st-${s}"><span class="pill-ico" aria-hidden="true">${ICON[s]}</span>${esc(label)}</span>`;
  }
  const yesNo = (v, yes = 'Yes', no = 'No') =>
    v === true ? pill('ok', yes) : v === false ? pill('problem', no) : '<span class="muted">—</span>';
  const kv = (rows) =>
    `<dl class="kv">${rows.filter(Boolean).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
  const meter = (value, max, label) =>
    typeof value === 'number' && typeof max === 'number' && max > 0
      ? `<span class="meter-wrap"><progress value="${value}" max="${max}" aria-label="${esc(label)}"></progress><span>${esc(label)}</span></span>`
      : '<span class="muted">—</span>';
  const list = (items, cls) =>
    items && items.length ? `<ul class="msg-list ${cls}">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '';
  const block = (title, status, body, cls = '') =>
    `<div class="dblock ${cls}"><h3>${esc(title)} ${status ? pill(status) : ''}</h3>${body}</div>`;
  // "Today 3:00 AM", "Yesterday 1:00 AM", or "Dec 1, 1:00 AM"
  function shortWhen(iso) {
    const t = Date.parse(iso);
    if (!iso || isNaN(t)) return '—';
    const d = new Date(t), now = new Date();
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `Today ${time}`;
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  const ago = (iso) => { const t = Date.parse(iso); return iso && !isNaN(t) ? `${dur((Date.now() - t) / 1000)} ago` : '—'; };
  const lower = (s) => s.replace(/^(Today|Yesterday)/, (w) => w.toLowerCase());
  const titleCase = (s) => String(s || '').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  const NAMES = { achilles: 'Achilles', woodlawn: 'Woodlawn', pi: 'Raspberry Pi', other: 'Other' };
  const WORD = { ok: 'All good', unknown: 'Unknown', warning: 'Needs a look', problem: 'Problem' };

  // ---------- source state (staleness by the relay's receive time) ----------
  // The machine's own status. The Pi's document status also rolls in every Uptime Kuma monitor, so its
  // card uses only the Pi's own parts (Pi, UPS, Kuma itself); monitors count on the machine they watch.
  function ownStatus(id, doc) {
    if (id === 'pi') {
      const parts = [doc.pi?.status, doc.ups?.status, doc.kuma?.status].filter(Boolean);
      return parts.length ? worst(parts) : norm(doc.status);
    }
    return norm(doc.status);
  }
  // Monitors that count toward a status: "unknown" ones (paused, or not checked lately) only show on their row.
  const counted = (monitors) => (monitors || []).map((m) => norm(m.status)).filter((s) => s !== 'unknown');

  function sourceState(id, monitors, piFresh) {
    const src = data?.sources?.[id];
    const [warnAfter, deadAfter] = STALE[id] || [900, 1800];
    if (!src || !src.doc) return { id, status: 'problem', stale: 'none', note: 'No data received yet', doc: null };
    const age = (src.age_s || 0) + (Date.now() - fetchedAt) / 1000;
    const doc = src.doc;
    const own = ownStatus(id, doc);
    const status = worst([own, ...(piFresh ? counted(monitors) : [])]);
    if (age > deadAfter) return { id, status: 'problem', own, stale: 'dead', note: `No data for ${dur(age)}`, doc, age };
    if (age > warnAfter) return { id, status: worst([status, 'warning']), own, stale: 'old', note: `Data is ${dur(age)} old`, doc, age };
    return { id, status, own, stale: null, note: `Received ${dur(age)} ago`, doc, age };
  }
  const isDim = (st) => !!error || !!st.stale;

  function hcState() {
    const hc = data?.healthchecks;
    if (!hc) return { status: 'unknown', note: 'No information', hc: { checks: [] } };
    if (hc.error === 'not_configured') return { status: 'unknown', note: 'Not set up yet: the relay needs the healthchecks.io read-only key', hc };
    const age = hc.fetched_at ? (Date.now() - Date.parse(hc.fetched_at)) / 1000 : Infinity;
    if (hc.error === 'fetch_failed') return { status: 'unknown', note: "The relay couldn't reach healthchecks.io", hc, dim: true };
    if (age > 600) return { status: worst([hc.status, 'warning']), note: `Last checked ${dur(age)} ago`, hc, dim: true };
    return { status: norm(hc.status), note: `Checked ${dur(age)} ago`, hc };
  }

  // ---------- Uptime Kuma grouping ----------
  function kumaGroups() {
    const monitors = data?.sources?.pi?.doc?.kuma?.monitors || [];
    const rules = data?.dashboard?.kuma_groups || [];
    const out = { other: [] };
    for (const m of monitors) {
      const name = String(m.name || '');
      const rule = rules.find((r) => (r.names || []).includes(name) || (r.prefixes || []).some((p) => name.startsWith(p)));
      (out[rule ? rule.source : 'other'] ||= []).push(m);
    }
    return out;
  }

  function monitorsBlock(title, monitors, piDim) {
    if (!monitors || !monitors.length) return '';
    const saved = DIM;
    DIM = piDim;
    const rows = monitors
      .map((m) => {
        const since = Date.parse(m.since);
        const s = norm(m.status);
        const forText = isNaN(since) ? '' : `${s === 'ok' ? 'up' : s === 'problem' ? 'down' : 'in this state'} for ${dur((Date.now() - since) / 1000)}`;
        return (
          `<li class="mon"><span class="mon-name">${esc(m.name)}<span class="muted mon-type">${esc(m.type || '')}</span></span>` +
          `${pill(s)}<span class="mon-meta">${[
            typeof m.response_ms === 'number' ? `${num(m.response_ms)} ms` : '',
            typeof m.uptime_24h_pct === 'number' ? `${num(m.uptime_24h_pct, 1)}% (24 h)` : '',
            forText,
          ].filter(Boolean).map(esc).join(' · ')}</span></li>`
        );
      })
      .join('');
    const html = block(title, null, `<ul class="mon-list">${rows}</ul>`);
    DIM = saved;
    return html;
  }

  // ---------- machine sections ----------
  function sectionShell(st, title, body) {
    const doc = st.doc;
    const notes = doc && doc.notes && doc.notes.length
      ? `<div class="known"><h3>Known issues</h3>${list(doc.notes, '')}</div>`
      : '';
    const staleCls = st.stale === 'none' ? 'nodata' : st.stale ? 'stale' : '';
    return (
      `<section class="dcard glass ${staleCls}" aria-label="${esc(title)}">` +
      `<header class="dcard-head"><h2>${esc(title)}</h2>${pill(st.status, st.stale === 'none' ? 'No data' : st.stale === 'dead' ? 'No data' : '')}` +
      `<span class="dcard-age${st.stale ? ' warn' : ''}">${esc(st.note)}</span></header>` +
      notes +
      (doc ? `<div class="det-grid">${body}</div>` : `<p class="muted empty-note">Nothing has arrived from this machine yet.</p>`) +
      `</section>`
    );
  }

  // healthchecks.io checks that belong to a machine, shown in its details.
  function hcBlock(checks, h) {
    const saved = DIM;
    DIM = DIM || !!h.dim;
    const rows = (checks || []).map((c) =>
      `<li class="mon"><span class="mon-name">${esc(c.name)}</span>${pill(c.status)}` +
      `<span class="mon-meta">Last ping ${when(c.last_ping)}<br>Next expected ${when(c.next_ping)}</span></li>`).join('');
    const html = block('healthchecks.io', null,
      `<p class="muted small">Watches from outside the house. ${esc(h.note)}.</p>` + (rows ? `<ul class="mon-list">${rows}</ul>` : ''));
    DIM = saved;
    return html;
  }

  function achillesSection(st, groups, piDim, hcg, h) {
    const d = st.doc || {};
    const b = d.backup;
    const c = d.cloud_copy;
    const a = d.alert_check;
    let body = '';
    if (b) {
      const disk = b.backup_disk || {};
      body += block('Backup', b.status,
        list(b.problems, 'msg-problem') + list(b.warnings, 'msg-warning') +
        kv([
          ['Last success', when(b.last_success)],
          ['Last attempt', `${when(b.last_attempt)} ${b.last_attempt_ok === true ? pill('ok', 'Succeeded') : b.last_attempt_ok === false ? pill('problem', 'Failed') : ''}`],
          b.running && ['Running now', `${typeof b.running.progress_pct === 'number' ? meter(b.running.progress_pct, 100, `${num(b.running.progress_pct)}%`) : 'In progress'}<div class="muted small">Started ${when(b.running.started)}</div>`],
          ['Next run', when(b.next_run)],
          ['Versions kept', esc(num(b.versions))],
          ['iSCSI disk', yesNo(b.iscsi_connected, 'Connected', 'Not connected')],
          ['Backup disk', meter(disk.total_gb - disk.free_gb, disk.total_gb, `${num(disk.free_gb)} GB free of ${num(disk.total_gb)} GB`)],
        ]));
    }
    if (c) {
      body += block('Cloud copy (Google Drive)', c.status, kv([
        ['Last success', when(c.last_success)],
        ['Last run', yesNo(c.last_run_ok, 'Succeeded', 'Failed')],
        ['Drive space', meter(c.drive_total_gb - c.drive_free_gb, c.drive_total_gb, `${num(c.drive_free_gb, 2)} GB free of ${num(c.drive_total_gb)} GB`)],
      ]));
    }
    if (a) {
      const map = { OK: 'ok', WARNING: 'warning', PROBLEM: 'problem' };
      body += block('Daily alert check', null, kv([
        ['Last run', when(a.last_run)],
        ['Result', a.last_status ? pill(map[String(a.last_status).toUpperCase()] || 'unknown', String(a.last_status)) : '—'],
        ['Emailed', a.emailed === true ? 'Yes' : a.emailed === false ? 'No' : '—'],
      ]));
    }
    body += monitorsBlock('Services (Uptime Kuma)', groups.achilles, piDim);
    if (hcg.achilles?.length) body += hcBlock(hcg.achilles, h);
    return sectionShell(st, d.host || 'Achilles', body);
  }

  function woodlawnSection(st, groups, piDim, hcg, h) {
    const d = st.doc || {};
    const p = d.pool;
    let body = '';
    if (p) {
      const scan = p.last_scan || {};
      let scanText = '—';
      if (scan.state === 'in progress') {
        scanText = `<strong>${esc(scan.type || 'scan')} in progress</strong> ` +
          (typeof scan.progress_pct === 'number' ? meter(scan.progress_pct, 100, `${num(scan.progress_pct, 1)}%`) : '') +
          `<div class="muted small">Started ${when(scan.started)}</div>`;
      } else if (scan.state === 'paused') {
        scanText = `${esc(scan.type || 'scan')} paused, ${when(scan.paused_at)}`;
      } else if (scan.type && scan.state && scan.state !== 'none') {
        scanText = `${esc(scan.type)} ${esc(scan.state)}, ${when(scan.finished)}` +
          (scan.repaired ? ` <span class="muted">· repaired ${esc(scan.repaired)}</span>` : '') +
          (scan.errors != null && scan.errors !== '' ? ` <span class="muted">· errors: ${esc(scan.errors)}</span>` : '');
      } else if (scan.state === 'none') {
        scanText = 'No scans yet';
      }
      body += block(`Pool “${p.name || ''}”`, p.status, kv([
        ['State', `<strong>${esc(p.state || '—')}</strong>`],
        ['Errors', esc(p.errors || '—')],
        ['Capacity', meter(p.cap_pct, 100, `${num(p.cap_pct)}% used`)],
        [scan.state === 'in progress' ? 'Scan' : 'Last scan', scanText],
      ]));
    }
    if (d.snapshots) {
      body += block('Snapshots', d.snapshots.status || null, kv([
        ['Count', esc(num(d.snapshots.count))],
        ['Latest', d.snapshots.latest ? `${esc(d.snapshots.latest)}<div>${when(d.snapshots.latest_time)}</div>` : '<span class="muted">None yet</span>'],
      ]));
    }
    if (Array.isArray(d.disks) && d.disks.length) {
      const rows = d.disks.map((k) =>
        `<tr><td data-label="Disk"><strong>${esc(k.dev)}</strong><div class="muted small">${esc(k.model || '')}${k.serial ? `<br>S/N ${esc(k.serial)}` : ''}</div></td>` +
        `<td data-label="ZFS">${esc(k.zfs_state || '—')}</td>` +
        `<td data-label="Errors R / W / Ck">${num(k.read_errors)} / ${num(k.write_errors)} / ${num(k.cksum_errors)}</td>` +
        `<td data-label="SMART">${esc(k.smart_health || '—')}<div class="muted small">${num(k.pending_sectors)} pending · ${num(k.offline_uncorrectable)} uncorrectable · ${num(k.reallocated_sectors)} reallocated</div></td>` +
        `<td data-label="Temp">${typeof k.temp_c === 'number' ? `${num(k.temp_c)} °C` : '—'}</td>` +
        `<td data-label="Powered on">${typeof k.power_on_hours === 'number' ? `${num(k.power_on_hours / 8766, 1)} yr` : '—'}</td>` +
        `<td data-label="Status">${pill(k.status)}</td></tr>`).join('');
      body += block('Disks', null,
        `<div class="table-scroll"><table class="dtable disk-table"><thead><tr><th>Disk</th><th>ZFS</th><th>Errors <span class="muted">R / W / Ck</span></th><th>SMART</th><th>Temp</th><th>Powered on</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>` +
        `<p class="muted small">Disk status is set by Woodlawn's reporter; SMART can say PASSED on a dying disk.</p>`, 'full');
    }
    body += monitorsBlock('Services (Uptime Kuma)', groups.woodlawn, piDim);
    if (hcg.woodlawn?.length) body += hcBlock(hcg.woodlawn, h);
    return sectionShell(st, d.host || 'Woodlawn', body);
  }

  const UPS_WORDS = {
    OL: 'on mains power', OB: 'on battery', LB: 'battery low', HB: 'battery high', RB: 'replace battery',
    CHRG: 'charging', DISCHRG: 'discharging', BYPASS: 'bypass', CAL: 'calibrating', OFF: 'off',
    OVER: 'overloaded', TRIM: 'trimming voltage', BOOST: 'boosting voltage', FSD: 'forced shutdown',
  };

  function piSection(st, groups, piDim, hcg, h) {
    const d = st.doc || {};
    const p = d.pi;
    const u = d.ups;
    const k = d.kuma;
    let body = '';
    if (p) {
      body += block('Pi health', p.status, kv([
        ['Up for', typeof p.uptime_s === 'number' ? esc(dur(p.uptime_s)) : '—'],
        ['CPU temperature', typeof p.cpu_temp_c === 'number' ? `${num(p.cpu_temp_c, 1)} °C` : '—'],
        ['Disk', meter(p.root_disk_used_pct, 100, `${num(p.root_disk_used_pct)}% used`)],
        ['Memory', meter(p.mem_used_pct, 100, `${num(p.mem_used_pct)}% used`)],
      ]));
    }
    if (u) {
      const words = String(u.state_raw || '').split(/\s+/).filter(Boolean).map((w) => UPS_WORDS[w] || w).join(', ');
      const est = u.estimates_reliable === false ? ' <span class="tag" title="With the new LiFePO4 battery these readings are only estimates">estimate</span>' : '';
      body += block('UPS', u.status, kv([
        ['Model', esc(u.model || '—')],
        ['State', `${esc(words || '—')} <span class="muted small">(${esc(u.state_raw || '')})</span>`],
        ['Power', u.on_battery ? pill('warning', 'On battery') : u.on_battery === false ? 'Mains' : '—'],
        u.low_battery && ['Battery', pill('problem', 'Low battery')],
        ['Charge', `${meter(u.charge_pct, 100, `${num(u.charge_pct)}%`)}${est}`],
        ['Runtime', `${typeof u.runtime_s === 'number' ? esc(dur(u.runtime_s)) : '—'}${est}`],
        ['Load', meter(u.load_pct, 100, `${num(u.load_pct)}%`)],
        ['Last self-test', esc(u.last_self_test || '—')],
      ]));
    }
    if (k) {
      const ms = k.monitors || [];
      const up = ms.filter((m) => m.status === 'ok').length;
      body += block('Uptime Kuma', k.status, kv([
        ['Kuma itself', norm(k.status) === 'ok' ? 'Answering and checking' : esc(LABEL[norm(k.status)])],
        ['Monitors', `${ms.length} total · ${up} OK${ms.length - up ? ` · <strong>${ms.length - up} not OK</strong>` : ''}`],
      ]) + `<p class="muted small">The monitors themselves are listed under the machine each one watches.</p>`);
    }
    body += hcBlock(hcg.pi, h);
    return sectionShell(st, d.host ? `Raspberry Pi (${d.host})` : 'Raspberry Pi', body);
  }

  // Unmatched Uptime Kuma monitors and healthchecks.io checks.
  function otherSection(monitors, checks, piDim, h) {
    let body = monitorsBlock('Uptime Kuma', monitors, piDim);
    if (checks.length) body += hcBlock(checks, h);
    return `<section class="dcard glass" aria-label="Other monitors"><header class="dcard-head"><h2>Other monitors</h2></header>` +
      `<p class="muted small">Monitors that don't belong to one of the three machines.</p><div class="det-grid">${body}</div></section>`;
  }

  // ---------- healthchecks.io grouping: a check belongs to the machine whose host name starts it ----------
  const firstWord = (s) => String(s || '').trim().split(/[\s(]+/)[0].toLowerCase();
  function hcGroups(states, h) {
    const out = { other: [] };
    for (const c of h.hc.checks || []) {
      const w = firstWord(c.name);
      const st = w && states.find((s) => (s.doc && firstWord(s.doc.host) === w) || s.id === w);
      (out[st ? st.id : 'other'] ||= []).push(c);
    }
    return out;
  }

  // ---------- at a glance: one column per machine, one row per check ----------
  // A row is [label, status, value].
  function monRow(label, monitors, piFresh) {
    if (!monitors || !monitors.length) return null;
    if (!piFresh) return [label, 'unknown', 'Monitor data is old'];
    const live = monitors.filter((m) => norm(m.status) !== 'unknown');
    if (!live.length) return [label, 'unknown', 'Monitors paused'];
    const bad = live.filter((m) => norm(m.status) !== 'ok');
    if (!bad.length) return [label, 'ok', `${live.length} of ${live.length} checks up`];
    const first = `${bad[0].name} ${norm(bad[0].status) === 'problem' ? 'down' : 'not OK'}`;
    return [label, worst(bad.map((m) => m.status)), bad.length > 1 ? `${first} +${bad.length - 1} more` : first];
  }
  function hcRow(label, checks, h) {
    if (!checks || !checks.length) return [label, 'unknown', h.hc.error === 'not_configured' ? 'Not set up' : 'No information'];
    const s = worst(checks.map((c) => c.status));
    const latest = checks.map((c) => c.last_ping).filter(Boolean).sort().pop();
    return [label, h.dim && s === 'ok' ? 'unknown' : s, latest ? `Pinged ${ago(latest)}` : 'No pings yet'];
  }
  // Outside checks that are failing also colour their machine's header.
  const hcFold = (checks, h) => (h.dim ? [] : (checks || []).map((c) => norm(c.status)).filter((s) => RANK[s] >= RANK.warning));

  function glanceRows(st, groups, hcg, h, piFresh) {
    const d = st.doc;
    if (!d) return [['Data', 'problem', 'Nothing received yet']];
    const rows = [];
    if (st.id === 'achilles') {
      rows.push(monRow('Online', groups.achilles, piFresh));
      const b = d.backup;
      if (b) {
        const started = Date.parse(b.running?.started);
        let v;
        if (b.running) v = isNaN(started) ? 'Running' : `Running ${dur((Date.now() - started) / 1000)}`;
        else if (norm(b.status) === 'ok') v = shortWhen(b.last_success);
        else v = b.last_success ? `Last good ${ago(b.last_success)}` : 'No success yet';
        rows.push(['Backup', b.status, v]);
      }
      const c = d.cloud_copy;
      if (c) rows.push(['Cloud copy', c.status, c.last_run_ok === false ? 'Last run failed' : shortWhen(c.last_success)]);
      const a = d.alert_check;
      const checks = hcg.achilles || [];
      if (a || checks.length) {
        const ran = Date.parse(a?.last_run);
        const status = checks.length ? hcRow('', checks, h)[1] : !isNaN(ran) && Date.now() - ran < 26 * 3600e3 ? 'ok' : 'warning';
        rows.push(['Daily check', status, isNaN(ran) ? 'No run yet' : `Ran ${lower(shortWhen(a.last_run))}`]);
      }
    } else if (st.id === 'woodlawn') {
      rows.push(monRow('Online', groups.woodlawn, piFresh));
      const p = d.pool;
      if (p) {
        const scan = p.last_scan || {};
        const v = scan.state === 'in progress'
          ? `${titleCase(/resilver/i.test(scan.type || '') ? 'rebuilding' : scan.type || 'scan')}${typeof scan.progress_pct === 'number' ? ` ${num(scan.progress_pct)}%` : ''}`
          : `${titleCase(p.state) || '—'}${typeof p.cap_pct === 'number' ? ` · ${num(p.cap_pct)}% full` : ''}`;
        rows.push(['Pool', p.status, v]);
      }
      if (Array.isArray(d.disks) && d.disks.length) {
        const ok = d.disks.filter((k) => norm(k.status) === 'ok').length;
        rows.push(['Disks', worst(d.disks.map((k) => k.status)), `${ok} of ${d.disks.length} healthy`]);
      }
      if (d.snapshots) rows.push(['Snapshots', d.snapshots.status || 'ok', d.snapshots.count ? shortWhen(d.snapshots.latest_time) : 'None yet']);
      if (hcg.woodlawn?.length) rows.push(hcRow('Outside check', hcg.woodlawn, h));
    } else if (st.id === 'pi') {
      const k = d.kuma;
      if (k) {
        const live = (k.monitors || []).filter((m) => norm(m.status) !== 'unknown');
        const up = live.filter((m) => norm(m.status) === 'ok').length;
        rows.push(['Monitoring', k.status, norm(k.status) === 'ok' ? `${up} of ${live.length} monitors up` : 'Uptime Kuma not answering']);
      }
      const u = d.ups;
      if (u) {
        const charge = typeof u.charge_pct === 'number' ? ` · ${num(u.charge_pct)}%` : '';
        const v = u.on_battery ? `On battery${charge}` : u.low_battery ? 'Battery low' : norm(u.status) === 'ok' ? `Wall power${charge}` : 'Wall power · see details';
        rows.push(['UPS', u.status, v]);
      }
      const p = d.pi;
      if (p) rows.push(['Pi health', p.status, `${typeof p.cpu_temp_c === 'number' ? `${num(p.cpu_temp_c)} °C` : '—'} · disk ${num(p.root_disk_used_pct)}%`]);
      rows.push(hcRow('Heartbeat', hcg.pi, h));
    }
    return rows.filter(Boolean);
  }

  function rowHtml([label, status, value]) {
    let s = norm(status);
    if (DIM && s === 'ok') s = 'unknown';
    return `<li class="st-${s}"><span class="ico-sm" role="img" aria-label="${LABEL[s]}">${ICON[s]}</span>` +
      `<span class="lbl">${esc(label)}</span><span class="val">${esc(value)}</span></li>`;
  }

  function column(id, status, word, rows, foot) {
    return `<section class="gb-col glass st-${status}" aria-label="${esc(NAMES[id])}">` +
      `<header class="gb-head"><span class="ico" aria-hidden="true">${ICON[status]}</span><h2>${esc(NAMES[id])}</h2><span class="w">${esc(word)}</span></header>` +
      `<ul class="gb-rows">${rows.map(rowHtml).join('')}</ul>` +
      `<div class="gb-foot">${foot} · <button type="button" class="linkish" data-goto="${id}">Details ↓</button></div></section>`;
  }

  // The column header: the machine's status, plus failing outside checks; stale data is never green.
  function headOf(st, extra) {
    let s = worst([st.status, ...extra]);
    let word = WORD[s];
    if (st.stale === 'none') word = 'No data yet';
    else if (st.stale === 'dead') word = 'No data';
    else if (st.stale === 'old') word = 'Data is old';
    if (DIM && s === 'ok') { s = 'unknown'; word = 'Was OK'; }
    return [s, word];
  }

  function lostBanner() {
    return `<div class="dash-banner glass st-lost" role="status"><div class="banner-top"><span class="big">${pill('problem', 'Connection lost')}</span>` +
      `<p class="headline">${esc(error)}</p></div><p class="banner-sub">Showing what arrived ${fetchedAt ? `<span data-ago="${fetchedAt}">${esc(dur((Date.now() - fetchedAt) / 1000))} ago</span>` : 'earlier'}; it may be out of date. ` +
      `Trying again every 30 s. <button type="button" class="btn-ghost small" data-refresh>Try now</button></p></div>`;
  }

  // ---------- alerts (static, from the relay) ----------
  function drawAlerts() {
    const el = root.querySelector('#dash-alerts');
    const info = data?.dashboard?.alerts;
    if (alertsDrawn || !info) return;
    alertsDrawn = true;
    el.innerHTML =
      `<details class="dcard glass alerts"><summary><h2>How alerts reach you</h2><span class="muted small">What emails you, and when</span></summary>` +
      (data.dashboard.alerts_note ? `<p class="muted">${esc(data.dashboard.alerts_note)}</p>` : '') +
      info.map((g) =>
        `<h3>${esc(g.machine)}</h3><table class="dtable alert-table"><thead><tr><th>Alert</th><th>Watches</th><th>Checks</th><th>Emails when</th></tr></thead><tbody>` +
        g.rows.map((r) => `<tr>${r.map((c, i) => `<td data-label="${['Alert', 'Watches', 'Checks', 'Emails when'][i]}">${esc(c) || '<span class="muted">—</span>'}</td>`).join('')}</tr>`).join('') +
        `</tbody></table>`).join('') +
      `</details>`;
  }

  // ---------- draw ----------
  function render() {
    if (!root) return;
    const main = root.querySelector('#dash-main');
    if (!data) {
      main.innerHTML = error
        ? `<div class="dash-banner glass st-lost" role="status"><div class="banner-top"><span class="big">${pill('problem', 'Connection lost')}</span><p class="headline">${esc(error)}</p></div>` +
          `<p class="banner-sub">Trying again every 30 s. <button type="button" class="btn-ghost small" data-refresh>Try now</button></p></div>`
        : `<div class="dash-banner glass"><p class="headline">Loading server status…</p></div>`;
      return;
    }
    const groups = kumaGroups();
    const piState = sourceState('pi', [], false);
    const piFresh = !piState.stale;
    const states = SOURCE_ORDER.map((id) => (id === 'pi' ? piState : sourceState(id, groups[id], piFresh)));
    const h = hcState();
    const hcg = hcGroups(states, h);
    const piDim = isDim(piState);

    // At a glance
    const cols = [];
    const heads = {};
    for (const st of states) {
      DIM = isDim(st);
      const rows = glanceRows(st, groups, hcg, h, piFresh);
      const [s, word] = headOf(st, hcFold(hcg[st.id], h));
      heads[st.id] = s;
      cols.push(column(st.id, s, word, rows, esc(st.note)));
    }
    DIM = false;
    const otherMon = groups.other || [];
    const otherHc = hcg.other || [];
    const hasOther = otherMon.length + otherHc.length > 0;
    if (hasOther) {
      DIM = !!error;
      const rows = [...otherMon.map((m) => [m.name, piFresh ? m.status : 'unknown', norm(m.status) === 'problem' ? 'Down' : LABEL[norm(m.status)]]),
        ...otherHc.map((c) => [c.name, h.dim && norm(c.status) === 'ok' ? 'unknown' : c.status, c.last_ping ? `Pinged ${ago(c.last_ping)}` : 'No pings yet'])];
      const s = worst([...counted(piFresh ? otherMon : []), ...otherHc.map((c) => c.status)]);
      heads.other = DIM && s === 'ok' ? 'unknown' : s;
      cols.push(column('other', heads.other, DIM && s === 'ok' ? 'Was OK' : WORD[s], rows, 'Not tied to a machine'));
      DIM = false;
    }
    const updated = error
      ? lostBanner()
      : `<p class="dash-updated">Updated <span data-ago="${fetchedAt}">${esc(dur((Date.now() - fetchedAt) / 1000))} ago</span> · refreshes every 30 s ` +
        `<button type="button" class="btn-ghost small" data-refresh>Refresh now</button></p>`;

    // Details: one tab per machine
    const ids = [...SOURCE_ORDER, ...(hasOther ? ['other'] : [])];
    if (!ids.includes(tab)) tab = ids[0];
    const panels = [];
    for (const st of states) {
      DIM = isDim(st);
      const html = st.id === 'achilles' ? achillesSection(st, groups, piDim, hcg, h)
        : st.id === 'woodlawn' ? woodlawnSection(st, groups, piDim, hcg, h)
        : piSection(st, groups, piDim, hcg, h);
      panels.push([st.id, html]);
    }
    DIM = false;
    if (hasOther) panels.push(['other', otherSection(otherMon, otherHc, piDim, h)]);
    const tabs =
      `<h2 class="sec-title" id="dash-details">Details</h2>` +
      `<div class="view-tabs det-tabs" role="tablist" aria-label="Details for">` +
      ids.map((id) => `<button type="button" role="tab" id="dtab-${id}" aria-controls="dpanel-${id}" data-tab="${id}" aria-selected="${id === tab}">` +
        `<span class="tab-dot st-${heads[id] || 'unknown'}" aria-hidden="true"></span>${esc(NAMES[id])}</button>`).join('') +
      `</div>` +
      panels.map(([id, html]) => `<div class="det-panel${error ? ' lost-data' : ''}" role="tabpanel" id="dpanel-${id}" aria-labelledby="dtab-${id}"${id === tab ? '' : ' hidden'}>${html}</div>`).join('');

    main.innerHTML = updated + `<div class="gb${error ? ' lost' : ''}${hasOther ? ' four' : ''}">${cols.join('')}</div>` + tabs;
    revealTab();
    drawAlerts();
  }

  // On narrow screens the tab bar scrolls sideways; keep the selected tab in view.
  function revealTab() {
    const b = root?.querySelector('[data-tab][aria-selected="true"]');
    const bar = b?.parentElement;
    if (!bar || bar.scrollWidth <= bar.clientWidth) return;
    const dx = b.getBoundingClientRect().left - bar.getBoundingClientRect().left;
    if (dx < 0 || dx + b.offsetWidth > bar.clientWidth) bar.scrollLeft += dx - 8;
  }

  function showTab(id, scroll) {
    tab = id;
    if (!root) return;
    root.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === id)));
    root.querySelectorAll('.det-panel').forEach((p) => { p.hidden = p.id !== `dpanel-${id}`; });
    revealTab();
    if (scroll) root.querySelector('#dash-details')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function tick() {
    if (!root) return;
    root.querySelectorAll('[data-ago]').forEach((el) => {
      el.textContent = `${dur((Date.now() - Number(el.dataset.ago)) / 1000)} ago`;
    });
  }

  // ---------- fetch ----------
  async function refresh() {
    if (busy || !cfg) return;
    busy = true;
    try {
      let res;
      if (cfg.mock) {
        if (cfg.mockFail) throw new Error('test mode: pretending the relay is unreachable');
        const file = `mock/${/^[a-z0-9-]+$/.test(cfg.mockName || '') ? cfg.mockName : 'status'}.json`;
        res = await fetch(file, { cache: 'no-store' });
        if (res.status === 404) throw new Error(`${file} is missing`);
      } else {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 15000);
        try {
          res = await fetch(`${cfg.url.replace(/\/$/, '')}/status`, {
            headers: { Authorization: `Bearer ${cfg.getToken()}` },
            cache: 'no-store',
            signal: ctl.signal,
          });
        } finally { clearTimeout(t); }
      }
      if (res.status === 401) { const cb = cfg.onSignedOut; stop(); cb('Your sign-in expired. Sign in again to see server status.'); return; }
      if (res.status === 403) throw new Error("this GitHub account isn't allowed to see server status");
      if (res.status === 503) throw new Error("GitHub couldn't confirm your sign-in just now");
      if (!res.ok) throw new Error(`the relay answered ${res.status}`);
      const d = await res.json();
      if (cfg.mock && cfg.mockAge) for (const s of Object.values(d.sources || {})) if (s) s.age_s += cfg.mockAge;
      data = d;
      fetchedAt = Date.now();
      error = null;
    } catch (e) {
      error = e.name === 'AbortError' ? "The status relay didn't answer in time." : `Couldn't get status: ${e.message}.`;
    } finally {
      busy = false;
      render();
    }
  }

  function onVisible() { if (document.visibilityState === 'visible' && root) refresh(); }

  function start(options) {
    stop();
    cfg = options;
    root = document.querySelector('#view-status');
    if (!cfg.mock && !cfg.url) {
      root.querySelector('#dash-main').innerHTML = '<div class="dash-banner glass"><p class="headline">The status relay isn\'t connected yet.</p></div>';
      return;
    }
    root.addEventListener('click', onClick);
    document.addEventListener('visibilitychange', onVisible);
    render();
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
    ticker = setInterval(tick, 1000);
  }

  function onClick(e) {
    if (e.target.closest('[data-refresh]')) return refresh();
    const t = e.target.closest('[data-tab]');
    if (t) return showTab(t.dataset.tab, false);
    const g = e.target.closest('[data-goto]');
    if (g) showTab(g.dataset.goto, true);
  }

  function stop() {
    clearInterval(timer);
    clearInterval(ticker);
    timer = ticker = null;
    if (root) root.removeEventListener('click', onClick);
    document.removeEventListener('visibilitychange', onVisible);
    data = null; error = null; fetchedAt = 0; alertsDrawn = false;
    if (root) { root.querySelector('#dash-main').innerHTML = ''; root.querySelector('#dash-alerts').innerHTML = ''; }
    root = null;
    cfg = null;
  }

  window.AdminDashboard = { start, stop };
})();
