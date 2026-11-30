/* Work Tracker — home-screen app for the Running To-Do List.
   No task data lives in this code. Everything loads from the Apps Script
   relay after the PIN is checked there. */
(function () {
  'use strict';

  var CFG = window.WT_CONFIG || {};
  var AREAS = ['Urgent', 'Legal, housing and money', 'Tax clients', 'Apps and builds', 'Spec only', 'Content and ideas'];
  var state = { pin: '', items: [], tab: 'upcoming', who: 'all', q: '', editing: null, lastLoad: 0, videos: [], vLoad: 0, vf: 'soon', vseries: '' };
  var $ = function (id) { return document.getElementById(id); };

  /* ---------- storage (only if "keep me signed in") ---------- */
  function store(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  /* ---------- offline outbox ----------
     Every change is saved on the device first, then sent to the relay.
     If the device is offline, changes wait here and are sent in order
     when the connection comes back. */
  function outbox() { try { return JSON.parse(read('wt_outbox') || '[]'); } catch (e) { return []; } }
  function saveOutbox(q) { store('wt_outbox', JSON.stringify(q)); }
  function saveCache() { store('wt_cache', JSON.stringify(state.items)); }
  function queue(op) { var q = outbox(); op.ts = Date.now(); q.push(op); saveOutbox(q); saveCache(); flush(); }
  var flushing = false;
  function isNetErr(err) { return !err.res; }
  function flush() {
    if (flushing || !state.pin) return Promise.resolve();
    var q = outbox(); if (!q.length) return Promise.resolve();
    flushing = true;
    var idMap = JSON.parse(read('wt_idmap') || '{}');
    function next() {
      var q2 = outbox(); if (!q2.length) return Promise.resolve();
      var op = q2[0], body = Object.assign({}, op.payload);
      var mapped = body.id && idMap[body.id];
      if (mapped) body.id = mapped;
      if (!mapped && body.id && String(body.id).indexOf('tmp-') === 0 && op.action !== 'add') {
        // its new item was refused by the sheet, so this change has nothing to attach to
        var q0 = outbox(); q0.shift(); saveOutbox(q0); return next();
      }
      body.action = op.action;
      return call(body).then(function (res) {
        if (op.action === 'add' && res.id && op.tmpId) {
          idMap[op.tmpId] = res.id; store('wt_idmap', JSON.stringify(idMap));
          state.items.forEach(function (i) { if (i.id === op.tmpId) { i.id = res.id; i.row = res.row; i.pending = false; } });
        }
        var q3 = outbox(); q3.shift(); saveOutbox(q3);
        var finalId = op.action === 'add' ? res.id : body.id;
        var still = q3.some(function (o) { var oid = o.payload.id; return String(idMap[oid] || oid) === String(finalId); });
        var it = byId(finalId); if (it && !still) it.pending = false;
        saveCache();
        return next();
      }, function (err) {
        if (isNetErr(err)) throw err;          // offline: keep it queued
        if (err.res && (err.res.badPin || err.res.locked)) throw err;
        var q3 = outbox(); q3.shift(); saveOutbox(q3); // relay refused this one change
        if (op.action === 'add') state.items = state.items.filter(function (i) { return i.id !== op.tmpId; });
        toast('One change could not be saved: ' + err.message);
        return next();
      });
    }
    return next().then(function () { flushing = false; render(); }, function () { flushing = false; render(); });
  }
  window.addEventListener('online', function () { flush().then(function () { load(); }); });
  window.addEventListener('offline', function () { render(); });
  setInterval(function () { if (navigator.onLine && outbox().length) flush(); }, 30000);

  /* ---------- relay ---------- */
  function call(payload) {
    if (!CFG.RELAY_URL) return Promise.reject(new Error('The app is not connected yet (RELAY_URL missing in config.js).'));
    payload.pin = state.pin;
    return fetch(CFG.RELAY_URL, {
      method: 'POST', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); }).then(function (res) {
      if (!res.ok) { var e = new Error(res.error || 'Something went wrong'); e.res = res; throw e; }
      return res;
    });
  }

  /* ---------- sign-in ---------- */
  function showLock(msg) {
    $('main').hidden = true; $('lock').hidden = false;
    $('pinMsg').textContent = msg || ''; $('pin').value = ''; setTimeout(function () { $('pin').focus(); }, 50);
  }
  $('pinForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    state.pin = $('pin').value.trim();
    $('pinMsg').textContent = 'Checking…';
    load(true).then(function () {
      if ($('remember').checked) store('wt_pin', state.pin); else store('wt_pin', null);
    });
  });

  function load(fromLock) {
    $('summary').textContent = 'Loading…';
    // send any waiting changes first so the fresh list includes them
    return flush().then(function () { return call({ action: 'list' }); }).then(function (res) {
      var fresh = res.items || [];
      // keep items that were added offline and have not reached the sheet yet
      var pendingAdds = state.items.filter(function (i) { return i.pending && String(i.id).indexOf('tmp-') === 0; });
      state.items = fresh.concat(pendingAdds);
      // re-apply changes still waiting in the outbox on top of the fresh list
      outbox().forEach(function (op) {
        var it = byId(op.payload.id); if (!it) return;
        if (op.action === 'toggle') { it.done = op.payload.done; it.pending = true; }
        if (op.action === 'edit') { Object.assign(it, op.payload); it.pending = true; }
      });
      state.lastLoad = Date.now();
      saveCache();
      $('lock').hidden = true; $('main').hidden = false;
      render();
    }).catch(function (err) {
      if (err.res && (err.res.badPin || err.res.locked)) { store('wt_pin', null); showLock(err.message); return; } // unsynced changes stay saved until a good PIN is entered
      if (fromLock && !read('wt_cache')) { $('pinMsg').textContent = navigator.onLine ? err.message : 'You are offline. Sign in once while online; after that the app works offline.'; return; }
      var cached = read('wt_cache');
      if (cached) { if (!state.items.length) state.items = JSON.parse(cached); $('lock').hidden = true; $('main').hidden = false; render(); }
      else toast(err.message);
    });
  }

  /* ---------- helpers ---------- */
  function today() { var d = new Date(); d.setHours(0, 0, 0, 0); return d; }
  function parseDue(s) {
    if (!s) return null;
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    var d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(s);
    return isNaN(d) ? null : d;
  }
  function parseNoted(s) {
    if (!s) return null;
    var d = new Date(s + ' ' + new Date().getFullYear());
    if (isNaN(d)) return null;
    if (d > new Date(Date.now() + 864e5)) d.setFullYear(d.getFullYear() - 1);
    return d;
  }
  function fmtDue(d) {
    var t = today(), diff = Math.round((d - t) / 864e5);
    var label = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    if (diff < 0) return { cls: 'over', text: 'Overdue · ' + label };
    if (diff === 0) return { cls: 'today', text: 'Today' };
    if (diff === 1) return { cls: 'today', text: 'Tomorrow' };
    return { cls: 'due', text: label };
  }
  function isNew(it) { var d = parseNoted(it.noted); return d && (Date.now() - d) < 7 * 864e5; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function safeUrl(u) { return /^https?:\/\//i.test(String(u || '')) ? u : ''; }

  function filtered() {
    var q = state.q.toLowerCase();
    return state.items.filter(function (it) {
      if (state.tab === 'done' ? !it.done : it.done) return false;
      if (state.who === 'You' && it.waiting !== 'You') return false;
      if (state.who === 'Claude' && it.waiting !== 'Claude') return false;
      if (state.who === 'other' && (it.waiting === 'You' || it.waiting === 'Claude')) return false;
      if (state.tab === 'new' && !isNew(it)) return false;
      if (q && (it.task + ' ' + it.project + ' ' + it.category).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  /* ---------- render ---------- */
  function itemHtml(it) {
    var tags = [];
    if (it.project) tags.push('<span class="tag proj">' + esc(it.project) + '</span>');
    var d = parseDue(it.due);
    if (d && !it.done) { var f = fmtDue(d); tags.push('<span class="tag ' + f.cls + '">' + esc(f.text) + '</span>'); }
    if (it.waiting) tags.push('<span class="tag' + (it.waiting === 'Claude' ? ' claude' : '') + '">On ' + esc(it.waiting === 'You' ? 'me' : it.waiting) + '</span>');
    if (isNew(it) && !it.done) tags.push('<span class="tag new">New</span>');
    if (it.pending) tags.push('<span class="tag pending">Waiting to sync</span>');
    if (it.done && it.doneOn) tags.push('<span class="tag">Done ' + esc(it.doneOn) + '</span>');
    var link = safeUrl(it.link) ? ' <a class="link" href="' + esc(it.link) + '" target="_blank" rel="noopener">Open link</a>' : '';
    return '<div class="item' + (it.done ? ' done' : '') + '" data-id="' + esc(it.id) + '">' +
      '<button class="box" data-act="toggle" aria-label="' + (it.done ? 'Mark not done' : 'Mark done') + '">' + (it.done ? '&#10003;' : '') + '</button>' +
      '<div class="body" data-act="edit"><p class="t">' + esc(it.task) + '</p><div class="meta">' + tags.join('') + link + '</div></div></div>';
  }

  function render() {
    if (state.tab === 'meetings') { $('filters').hidden = true; $('vfilters').hidden = true; $('addBtn').hidden = true; renderMeetings(); return; }
    var vmode = state.tab === 'videos';
    $('filters').hidden = vmode; $('vfilters').hidden = !vmode; $('addBtn').hidden = vmode;
    if (vmode) { renderVideos(); return; }
    var items = filtered();
    var open = state.items.filter(function (i) { return !i.done; });
    var overdue = open.filter(function (i) { var d = parseDue(i.due); return d && d < today(); }).length;
    var mine = open.filter(function (i) { return i.waiting === 'You'; }).length;
    var waiting = outbox().length;
    $('summary').textContent = open.length + ' open · ' + mine + ' on me' + (overdue ? ' · ' + overdue + ' overdue' : '');
    var ban = $('offline');
    if (ban) {
      ban.className = 'offline';
      var off = !navigator.onLine;
      ban.hidden = !off && !waiting;
      ban.textContent = off ? 'Offline. Everything still works; ' + (waiting ? waiting + ' change' + (waiting > 1 ? 's' : '') + ' will sync when you reconnect.' : 'changes will sync when you reconnect.')
                            : waiting + ' change' + (waiting > 1 ? 's' : '') + ' syncing…';
    }
    var html = '';
    if (!items.length) html = '<p class="empty">' + (state.tab === 'done' ? 'Nothing checked off yet.' : 'Nothing here. Nice.') + '</p>';
    else if (state.tab === 'upcoming') html = renderUpcoming(items);
    else if (state.tab === 'groups') html = renderGroups(items);
    else html = items.map(itemHtml).join('');
    $('list').innerHTML = html;
    fillProjects();
  }

  function renderUpcoming(items) {
    var dated = items.filter(function (i) { return parseDue(i.due); })
      .sort(function (a, b) { return parseDue(a.due) - parseDue(b.due); });
    var t = today(), wk = new Date(t.getTime() + 7 * 864e5);
    var buckets = [['Overdue', function (d) { return d < t; }], ['This week', function (d) { return d >= t && d <= wk; }],
                   ['Later', function (d) { return d > wk; }]];
    var html = '';
    buckets.forEach(function (b) {
      var list = dated.filter(function (i) { return b[1](parseDue(i.due)); });
      if (list.length) html += '<p class="sublabel">' + b[0] + ' (' + list.length + ')</p>' + list.map(itemHtml).join('');
    });
    var urgent = items.filter(function (i) { return !parseDue(i.due) && i.category === 'Urgent'; });
    if (urgent.length) html += '<p class="sublabel">Urgent, no date</p>' + urgent.map(itemHtml).join('');
    if (!html) html = '<p class="empty">No dated items. See "By area" for everything.</p>';
    return html;
  }

  function renderGroups(items) {
    var byArea = {};
    items.forEach(function (i) { var a = i.category || 'Apps and builds'; (byArea[a] = byArea[a] || []).push(i); });
    var order = AREAS.concat(Object.keys(byArea).filter(function (a) { return AREAS.indexOf(a) < 0; }));
    var openState = JSON.parse(read('wt_open') || '{}');
    return order.filter(function (a) { return byArea[a]; }).map(function (a) {
      var byProj = {};
      byArea[a].forEach(function (i) { var p = i.project || 'General'; (byProj[p] = byProj[p] || []).push(i); });
      var inner = Object.keys(byProj).sort().map(function (p) {
        return '<p class="sublabel">' + esc(p) + '</p>' + byProj[p].map(itemHtml).join('');
      }).join('');
      var isOpen = openState[a] !== false;
      return '<details class="group" data-area="' + esc(a) + '"' + (isOpen ? ' open' : '') + '><summary>' + esc(a) +
        ' <span class="count">' + byArea[a].length + '</span></summary>' + inner + '</details>';
    }).join('');
  }

  function fillProjects() {
    var seen = {}, opts = '';
    state.items.forEach(function (i) { if (i.project && !seen[i.project]) { seen[i.project] = 1; opts += '<option value="' + esc(i.project) + '">'; } });
    $('projects').innerHTML = opts;
    var cats = AREAS.slice();
    state.items.forEach(function (i) { if (i.category && cats.indexOf(i.category) < 0) cats.push(i.category); });
    $('fCategory').innerHTML = cats.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('');
  }


  /* ---------- videos page (FNF / Community Covenant schedule) ----------
     Loads from the relay ("videos" action, PIN checked there). Cached on the
     device so it opens offline. Read-only: Claude keeps the sheet updated. */
  try { state.videos = JSON.parse(read('wt_videos') || '[]'); } catch (e) { state.videos = []; }
  try { var vm = JSON.parse(read('wt_vmeta') || '{}'); state.yt = vm.yt || null; state.lastSync = vm.lastSync || null; state.vLoad = 0; } catch (e) {}
  function loadVideos(force) {
    if (!force && Date.now() - state.vLoad < 120000 && state.videos.length) return Promise.resolve();
    if (!navigator.onLine) return Promise.resolve();
    return call({ action: 'videos' }).then(function (res) {
      state.videos = res.videos || []; state.vLoad = Date.now();
      state.yt = res.yt || null; state.lastSync = res.lastSync || null;
      store('wt_videos', JSON.stringify(state.videos));
      store('wt_vmeta', JSON.stringify({ yt: state.yt, lastSync: state.lastSync, at: state.vLoad }));
      if (state.tab === 'videos') render();
    }, function (err) { if (state.tab === 'videos') toast('Videos: ' + err.message); });
  }
  function vDate(v) { return parseDue(v['Date']); }
  function vYt(v) { return v['YT status (live)'] || v['YouTube (Community Covenant)'] || ''; }
  /* Is the video itself made yet? (separate from whether it is scheduled)
     made = finished file exists · draft = being built (rendering, script, draft…)
     none = not made yet. Uses the sheet's "Built" column; a video already on
     YouTube/Facebook counts as made. */
  function vProd(v) {
    var b = String(v['Built'] || '').trim(), bl = b.toLowerCase();
    var posted = safeUrl(v['YouTube link']) || /public|scheduled|live/i.test(v['YT status (live)'] || '') || /^(live|scheduled)/i.test(v['Facebook (FNF)'] || '');
    if (/^(yes|done|made|built|ready|finished|complete)/.test(bl)) return { k: 'made', label: 'Video made' };
    if (bl && !/^(no|—|-|none|not)/.test(bl)) return { k: 'draft', label: 'Draft — ' + b };
    if (posted) return { k: 'made', label: 'Video made' };
    if (/script|draft/i.test(v['Next step'] || '')) return { k: 'draft', label: 'Draft — script only' };
    return { k: 'none', label: 'Not made yet' };
  }
  function vSched(v) { return /schedul/i.test((v['Facebook (FNF)'] || '') + ' ' + vYt(v)); }
  function prodTag(v) {
    var p = vProd(v);
    var cls = p.k === 'made' ? 'ok' : p.k === 'draft' ? 'due' : 'over';
    return '<span class="tag ' + cls + '">' + esc(p.label) + (p.k !== 'made' && vSched(v) ? ' · but scheduled!' : '') + '</span>';
  }
  function vLive(v) { return /live/i.test(v['Facebook (FNF)'] || '') || /public/i.test(vYt(v)); }
  function vFiltered() {
    var q = state.q.toLowerCase(), t = today();
    return state.videos.filter(function (v) {
      var d = vDate(v), next = (v['Next step'] || '').toLowerCase(), yt = (v['YouTube (Community Covenant)'] || '').toLowerCase();
      if (state.vseries && v['Series'] !== state.vseries) return false;
      if (state.vf === 'soon' && d && d < t) return false;
      if (state.vf === 'me' && next.indexOf('your ok') < 0 && next.indexOf('waiting on your') < 0) return false;
      if (state.vf === 'yt' && yt.indexOf('needed') < 0) return false;
      if (state.vf === 'live' && !vLive(v)) return false;
      if (state.vf === 'make' && vProd(v).k === 'made') return false;
      if (q && [v['Title'], v['Series'], v['Type'], v['Next step']].join(' ').toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }
  function stTag(label, val) {
    var s = String(val || '—'), cls = /live|public|done/i.test(s) ? 'ok' : /schedul/i.test(s) ? 'due' : /needed|waiting/i.test(s) ? 'over' : '';
    return '<span class="tag ' + cls + '">' + esc(label) + ': ' + esc(s) + '</span>';
  }
  function videoHtml(v) {
    var link = safeUrl(v['YouTube link']) ? ' <a class="link" href="' + esc(v['YouTube link']) + '" target="_blank" rel="noopener">Watch on YouTube</a>' : '';
    var part = v['Part'] ? (/cover to cover/i.test(v['Series'] || '') ? ' · Day ' : ' · Part ') + esc(v['Part']) : '';
    var built = '';
    var next = v['Next step'] && !/^done/i.test(v['Next step']) ? '<p class="vnext">Next: ' + esc(v['Next step']) + '</p>' : '';
    var live = v['YT status (live)'] ? stTag('YouTube now', v['YT status (live)']) : '';
    var nums = v['YT views'] !== undefined && v['YT views'] !== '' ? '<span class="tag">' + esc(v['YT views']) + ' views · ' + esc(v['YT likes'] || 0) + ' likes · ' + esc(v['YT comments'] || 0) + ' comments</span>' : '';
    return '<div class="item video" data-v="' + state.videos.indexOf(v) + '"><div class="body"><p class="vmeta">' + esc(v['Time (ET)'] || '') + ' · ' + esc(v['Type'] || '') + ' · ' + esc(v['Series'] || '') + part + '</p>' +
      '<p class="t">' + esc(v['Title']) + '</p><div class="meta">' + prodTag(v) + stTag('Facebook', v['Facebook (FNF)']) + stTag('YouTube', v['YouTube (Community Covenant)']) + live + nums + built + link + '</div>' + next +
      '<p class="vtap">Tap for actions &rsaquo;</p></div></div>';
  }
  function renderVideos() {
    var sel = $('vseries'), names = {};
    state.videos.forEach(function (v) { if (v['Series']) names[v['Series']] = 1; });
    var opts = '<option value="">All series</option>' + Object.keys(names).sort().map(function (n) { return '<option' + (n === state.vseries ? ' selected' : '') + '>' + esc(n) + '</option>'; }).join('');
    if (sel.innerHTML !== opts) sel.innerHTML = opts;
    var list = vFiltered(), t = today();
    var upcoming = state.videos.filter(function (v) { var d = vDate(v); return d && d >= t; }).length;
    var needYt = state.videos.filter(function (v) { return /needed/i.test(v['YouTube (Community Covenant)'] || ''); }).length;
    var onMe = state.videos.filter(function (v) { return /your ok|waiting on your/i.test(v['Next step'] || ''); }).length;
    var notMade = state.videos.filter(function (v) { var d = vDate(v); return d && d >= t && vProd(v).k !== 'made'; }).length;
    var schedNotMade = state.videos.filter(function (v) { return vSched(v) && vProd(v).k !== 'made'; }).length;
    $('summary').textContent = state.videos.length + ' videos · ' + upcoming + ' coming up · ' + notMade + ' coming up not made yet' + (schedNotMade ? ' (' + schedNotMade + ' scheduled but not made!)' : '') + ' · ' + needYt + ' need YouTube' + (onMe ? ' · ' + onMe + ' waiting on me' : '');
    var ban = $('offline'), yt = state.yt, bits = [];
    if (yt && yt.channels) yt.channels.forEach(function (c) { bits.push(c.title + ': ' + c.subs + ' subs, ' + c.views + ' views'); });
    if (yt && yt.analytics28) bits.push('Last 28 days: ' + yt.analytics28.watchHours + ' watch hrs, ' + (yt.analytics28.subsNet >= 0 ? '+' : '') + yt.analytics28.subsNet + ' subs');
    var ls = state.lastSync, bad = ls && ls.steps ? ls.steps.filter(function (x) { return !x.ok; }) : [];
    if (ls) bits.push('Synced ' + ls.at + (bad.length ? ' · ' + bad[0].name + ': ' + bad[0].error : ''));
    else bits.push('Not synced with YouTube yet');
    if (ban) { ban.hidden = false; ban.textContent = bits.join(' · '); ban.className = 'offline' + (bad.length ? ' warn' : ' good'); }
    if (!state.videos.length) { $('list').innerHTML = '<p class="empty">' + (navigator.onLine ? 'Loading videos…' : 'Open this page once while online to load your videos.') + '</p>'; return; }
    if (!list.length) { $('list').innerHTML = '<p class="empty">No videos match.</p>'; return; }
    var html = '', last = '', more = list.length - (state.vShow || 150);
    if (more > 0) list = list.slice(0, state.vShow || 150);
    list.forEach(function (v) {
      var d = vDate(v), key = d ? d.toDateString() : 'No date';
      if (key !== last) { last = key; html += '<p class="sublabel">' + esc(d ? d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() !== t.getFullYear() ? 'numeric' : undefined }) : 'No date') + (d && d.getTime() === t.getTime() ? ' · Today' : '') + '</p>'; }
      html += videoHtml(v);
    });
    if (more > 0) html += '<button type="button" class="btn block" id="vMore">Show ' + Math.min(more, 150) + ' more (' + more + ' left) — or pick a series / search</button>';
    $('list').innerHTML = html;
    var mb = $('vMore'); if (mb) mb.onclick = function () { state.vShow = (state.vShow || 150) + 150; renderVideos(); };
  }
  $('vfilters').addEventListener('click', function (ev) {
    var b = ev.target.closest('button'); if (!b) return;
    state.vf = b.getAttribute('data-vf'); state.vShow = 150;
    Array.prototype.forEach.call($('vfilters').querySelectorAll('button'), function (x) { x.classList.toggle('on', x === b); });
    render();
  });
  $('vseries').addEventListener('change', function (ev) { state.vseries = ev.target.value; state.vShow = 150; render(); });

  /* ---------- tap a video: go where the work is ---------- */
  function ytIdOf(s) { var m = String(s || '').match(/(?:youtu\.be\/|[?&]v=|shorts\/|video\/|embed\/)([A-Za-z0-9_-]{11})/); return m ? m[1] : ''; }
  function videoPrompt(v) {
    return ['From my Work Tracker Videos page. Please finish this video task now.',
      'Video: ' + (v['Title'] || ''), 'Series: ' + (v['Series'] || '') + (v['Part'] ? ' · ' + v['Part'] : ''),
      'Date/time: ' + (v['Date'] || '') + ' ' + (v['Time (ET)'] || ''),
      'Video made?: ' + vProd(v).label, 'Facebook (FNF): ' + (v['Facebook (FNF)'] || ''), 'YouTube: ' + vYt(v),
      v['Next step'] ? 'Next step: ' + v['Next step'] : '',
      v['YouTube link'] ? 'Link: ' + v['YouTube link'] : '',
      'Read the shared work logs for Faith and Findings and YouTube growth first so nothing is duplicated or undone. Update the FNF Video Tracker when done. Ask me before anything public is posted that I have not already approved.'].filter(Boolean).join('\n');
  }
  function openVideo(v) {
    var id = ytIdOf(v['YouTube link']), acts = [];
    function a(label, url, cls) { if (url) acts.push('<a class="btn block' + (cls ? ' ' + cls : '') + '" href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(label) + '</a>'); }
    a('Open the chat working on this', safeUrl(v['Chat link']), 'primary');
    a('Watch on YouTube', safeUrl(v['YouTube link']));
    if (id) { a('Edit in YouTube Studio', 'https://studio.youtube.com/video/' + id + '/edit'); a('This video\'s analytics', 'https://studio.youtube.com/video/' + id + '/analytics/tab-overview/period-default'); a('Comments (pin / reply)', 'https://studio.youtube.com/video/' + id + '/comments'); }
    else a('YouTube Studio content', 'https://studio.youtube.com/');
    a('Channel analytics', 'https://studio.youtube.com/channel/analytics');
    a(/live/i.test(v['Facebook (FNF)'] || '') ? 'See it in the FNF group' : 'FNF scheduled posts', /live/i.test(v['Facebook (FNF)'] || '') ? 'https://www.facebook.com/groups/faithandfindingsforum' : 'https://www.facebook.com/groups/faithandfindingsforum/scheduled_posts');
    a('Files in Drive (this day\'s folder)', safeUrl(v['Drive link']));
    $('vaTitle').textContent = v['Title'] || 'Video';
    $('vaMeta').innerHTML = prodTag(v) + stTag('Facebook', v['Facebook (FNF)']) + stTag('YouTube', vYt(v)) +
      (v['YT views'] !== undefined && v['YT views'] !== '' ? '<span class="tag">' + esc(v['YT views']) + ' views · ' + esc(v['YT likes'] || 0) + ' likes</span>' : '') +
      (v['Next step'] ? '<p class="vnext">Next: ' + esc(v['Next step']) + '</p>' : '');
    $('vaLinks').innerHTML = acts.join('');
    $('vaClaude').textContent = 'Have Claude finish this'; $('vaEdit').hidden = true;
    state.vOpen = v; state.tOpen = null; $('vsheet').hidden = false;
  }
  $('list').addEventListener('click', function (ev) {
    var card = ev.target.closest('.item.video'); if (!card || ev.target.closest('a')) return;
    var v = state.videos[Number(card.getAttribute('data-v'))]; if (v) openVideo(v);
  });
  function openTask(it) {
    var acts = [], u = safeUrl(it.link);
    if (u) acts.push('<a class="btn block primary" href="' + esc(u) + '" target="_blank" rel="noopener">Go to it</a>');
    if (safeUrl(it.chat)) acts.push('<a class="btn block" href="' + esc(it.chat) + '" target="_blank" rel="noopener">Open the chat working on this</a>');
    $('vaTitle').textContent = it.task || 'Task';
    var d = parseDue(it.due);
    $('vaMeta').innerHTML = (it.project ? '<span class="tag proj">' + esc(it.project) + '</span>' : '') +
      (d ? '<span class="tag due">Due ' + esc(fmtDue(d).text) + '</span>' : '') +
      (it.waiting ? '<span class="tag">On ' + esc(it.waiting === 'You' ? 'me' : it.waiting) + '</span>' : '') +
      (!u ? '<p class="vnext">No link saved for this one yet. "Have Claude do this" starts it for you.</p>' : '');
    acts.push('<button type="button" class="btn block" id="vaMeet">&#128197; Schedule a meeting</button>');
    if (isTaxTask(it)) acts.unshift('<button type="button" class="btn block primary" id="vaPull">📥 Pull client documents from email</button>');
    $('vaLinks').innerHTML = acts.join('');
    $('vaClaude').textContent = 'Have Claude do this';
    $('vaEdit').hidden = false;
    state.vOpen = null; state.tOpen = it; $('vsheet').hidden = false;
  }
  /* ---------- client document intake (Tax Platform add-on) ---------- */
  function isTaxTask(it) { return /tax client/i.test(it.category || '') || /^tax\b/i.test(it.project || ''); }
  function intakeKey(ask) {
    var k = read('wt_intake_key');
    if (!k || ask) { k = (window.prompt('Enter the document intake key (from the "Client Document Intake is on" email):') || '').trim(); if (k) store('wt_intake_key', k); }
    return k;
  }
  function pullDocs(it, retry) {
    if (!CFG.TAX_URL) { toast('Tax Platform address missing in config.js'); return; }
    var key = intakeKey(!!retry); if (!key) return;
    var who = it.project || it.task || '';
    $('vaLinks').innerHTML = '<p class="vnext">Pulling documents for ' + esc(who) + '… this can take a minute or two.</p>';
    fetch(CFG.TAX_URL, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'intakePull', key: key, client: who }) })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (!res.ok && /intake key|Not signed in/i.test(res.error || '') && !retry) { store('wt_intake_key', null); return pullDocs(it, true); }
        var txt = res.ok ? (res.text || 'Done.') : ('Could not pull documents: ' + (res.error || 'unknown problem'));
        $('vaLinks').innerHTML = '<pre class="vnext" style="white-space:pre-wrap;font:inherit">' + esc(txt) + '</pre>' +
          (res.ok && res.result && res.result.workbook ? '<a class="btn block" href="' + esc(res.result.workbook) + '" target="_blank" rel="noopener">Open the bank workbook</a>' : '') +
          (res.ok && res.result && res.result.more ? '<button type="button" class="btn block primary" id="vaPull">Continue pulling</button>' : '');
        if (res.ok) toast('Documents pulled for ' + (res.result && res.result.client || who));
      })
      .catch(function (err) { $('vaLinks').innerHTML = '<p class="vnext">Could not reach the Tax Platform: ' + esc(err.message) + '</p>'; });
  }
  $('vaLinks').addEventListener('click', function (ev) {
    if (ev.target.closest('#vaMeet') && state.tOpen) { ev.preventDefault(); $('vsheet').hidden = true; openMeetForm({ client: state.tOpen.project || '', title: '' }); return; }
    var b = ev.target.closest('#vaPull'); if (!b || !state.tOpen) return;
    ev.preventDefault(); pullDocs(state.tOpen);
  });
  $('vaEdit').addEventListener('click', function () { var it = state.tOpen; $('vsheet').hidden = true; if (it) openEditor(it); });
  $('vaClaude').addEventListener('click', function () {
    var v = state.vOpen, it = state.tOpen;
    if (v) window.open('https://claude.ai/new?q=' + encodeURIComponent(videoPrompt(v)), '_blank', 'noopener');
    else if (it) { window.open('https://claude.ai/new?q=' + encodeURIComponent(taskPrompt(it)), '_blank', 'noopener'); markClaude(it); }
    $('vsheet').hidden = true;
  });
  $('vaRefresh').addEventListener('click', function () { $('vsheet').hidden = true; syncNow(); });
  $('vaClose').addEventListener('click', function () { $('vsheet').hidden = true; });
  $('vsheet').addEventListener('click', function (ev) { if (ev.target === $('vsheet')) $('vsheet').hidden = true; });

  /* ---------- actions ---------- */
  function byId(id) { for (var i = 0; i < state.items.length; i++) if (String(state.items[i].id) === String(id)) return state.items[i]; return null; }

  function toggle(it) {
    it.done = !it.done; it.pending = true;
    it.doneOn = it.done ? new Date().toLocaleDateString() : '';
    queue({ action: 'toggle', payload: { id: it.id, row: it.row, done: it.done } });
    render();
    toast(it.done ? 'Checked off' : 'Moved back to open', function () { toggle(it); });
  }

  function openEditor(it) {
    state.editing = it || null;
    $('sheetTitle').textContent = it ? 'Edit task' : 'Add a task';
    $('fTask').value = it ? it.task : '';
    $('fProject').value = it ? it.project : '';
    $('fCategory').value = it ? (it.category || 'Apps and builds') : (state.tab === 'groups' ? 'Apps and builds' : 'Urgent');
    var d = it && parseDue(it.due);
    $('fDue').value = d ? d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) : '';
    $('fWaiting').value = it ? (it.waiting || 'You') : 'You';
    $('fLink').value = it ? (it.link || '') : '';
    $('fMeta').textContent = it ? [it.noted && 'Noted ' + it.noted, it.source, it.updated && 'Updated ' + it.updated].filter(Boolean).join(' · ') : '';
    $('doRow').hidden = !it;
    var gl = $('doLink'); if (gl) { var u = it && safeUrl(it.link); gl.hidden = !u; if (u) gl.href = u; }
    $('sheet').hidden = false;
    setTimeout(function () { $('fTask').focus(); }, 50);
  }

  $('itemForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var p = { task: $('fTask').value.trim(), project: $('fProject').value.trim(), category: $('fCategory').value,
              due: $('fDue').value, waiting: $('fWaiting').value, link: $('fLink').value.trim() };
    var it = state.editing;
    $('sheet').hidden = true;
    if (!p.task) { toast('Type a task first'); return; }
    if (it) {
      Object.assign(it, p); it.pending = true;
      queue({ action: 'edit', payload: Object.assign({ id: it.id, row: it.row }, p) });
    } else {
      var tmp = 'tmp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      state.items.unshift(Object.assign({ id: tmp, done: false, pending: true, noted: new Date().toLocaleDateString(), source: 'Added in app' }, p));
      queue({ action: 'add', tmpId: tmp, payload: Object.assign({ clientId: tmp }, p) });
    }
    render();
    toast(navigator.onLine ? 'Saved' : 'Saved on this phone. It will sync when you are back online.');
  });

  /* ---------- hand a task to Claude or to the cowork ---------- */
  function taskPrompt(it) {
    return ['From my Work Tracker (item ' + it.id + '). Please do this task for me now.',
      'Task: ' + it.task,
      it.project ? 'Client / project: ' + it.project : '',
      it.due ? 'Due: ' + it.due : '',
      it.link ? 'Link: ' + it.link : '',
      'Follow my saved standing rules. Do everything you can yourself. Ask me first before sending any email, text or invite, paying, submitting, or deleting anything, and before anything with figures, tax, legal content, deadlines or client information goes out.',
      'When you finish, tell me what you did and what is left, so I can check it off.'].filter(Boolean).join('\n');
  }
  function markClaude(it) {
    if (it.waiting === 'Claude') return;
    it.waiting = 'Claude'; it.pending = true;
    queue({ action: 'edit', payload: { id: it.id, row: it.row, waiting: 'Claude' } });
    render();
  }
  $('doClaude').addEventListener('click', function () {
    var it = state.editing; if (!it) return;
    window.open('https://claude.ai/new?q=' + encodeURIComponent(taskPrompt(it)), '_blank', 'noopener');
    markClaude(it); $('sheet').hidden = true;
  });
  function coworkCfg() { try { return JSON.parse(read('wt_cowork') || 'null'); } catch (e) { return null; } }
  function coworkQueue() { try { return JSON.parse(read('wt_cowork_q') || '[]'); } catch (e) { return []; } }
  function sendCowork(job) {
    var cfg = coworkCfg(); if (!cfg) return Promise.reject(new Error('no cowork'));
    return fetch(cfg.url.replace(/\/+$/, '') + '/api/v1/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.token },
      body: JSON.stringify({ objective: job.objective, client_id: job.client_id })
    }).then(function (r) { if (!r.ok) { var e = new Error(r.status === 401 ? 'Your cowork did not accept the device token.' : 'Cowork error ' + r.status); e.res = r; throw e; } return r.json(); });
  }
  function flushCowork() {
    var q = coworkQueue(); if (!q.length || !coworkCfg()) return Promise.resolve();
    return sendCowork(q[0]).then(function () { var q2 = coworkQueue(); q2.shift(); store('wt_cowork_q', JSON.stringify(q2)); return flushCowork(); },
      function (err) { if (err.res) { var q2 = coworkQueue(); q2.shift(); store('wt_cowork_q', JSON.stringify(q2)); toast(err.message); } });
  }
  window.addEventListener('online', function () { flushCowork(); });
  $('doCowork').addEventListener('click', function () {
    var it = state.editing; if (!it) return;
    if (!coworkCfg()) { toast('Connect your cowork first: Menu, then "Connect my cowork".'); return; }
    var job = { objective: taskPrompt(it), client_id: 'wt-' + String(it.id).replace(/[^A-Za-z0-9-]/g, '') + '-' + Date.now().toString(36) };
    $('sheet').hidden = true; markClaude(it);
    sendCowork(job).then(function () { toast('Sent to your cowork.'); }, function (err) {
      if (err.res) { toast(err.message); return; }
      var q = coworkQueue(); q.push(job); store('wt_cowork_q', JSON.stringify(q));
      toast('Your cowork is not reachable right now. It will be sent when it is.');
    });
  });
  (function () { var c = coworkCfg(); if (c) { $('cwUrl').value = c.url; $('cwMsg').textContent = 'Connected to ' + c.url; } })();
  $('cwSave').addEventListener('click', function () {
    var url = $('cwUrl').value.trim(), token = $('cwToken').value.trim();
    if (!/^https:\/\//i.test(url) || !token) { $('cwMsg').textContent = 'Enter the https address and the device token.'; return; }
    store('wt_cowork', JSON.stringify({ url: url, token: token })); $('cwToken').value = '';
    $('cwMsg').textContent = 'Saved. Checking…';
    fetch(url.replace(/\/+$/, '') + '/api/v1/tasks', { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function (r) { $('cwMsg').textContent = r.ok ? 'Connected to your cowork.' : (r.status === 401 ? 'Saved, but the cowork did not accept that token.' : 'Saved. Cowork answered ' + r.status + '.'); flushCowork(); },
            function () { $('cwMsg').textContent = 'Saved. The cowork is not reachable right now (is the PC on and Tailscale signed in?).'; });
  });

  $('list').addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]'); if (!el || ev.target.closest('a')) return;
    var it = byId(el.closest('.item').getAttribute('data-id')); if (!it) return;
    if (el.getAttribute('data-act') === 'toggle') toggle(it); else openTask(it);
  });
  $('list').addEventListener('toggle', function (ev) {
    var d = ev.target; if (!d.matches || !d.matches('details.group')) return;
    var o = JSON.parse(read('wt_open') || '{}'); o[d.getAttribute('data-area')] = d.open; store('wt_open', JSON.stringify(o));
  }, true);

  $('tabs').addEventListener('click', function (ev) {
    var b = ev.target.closest('button'); if (!b) return;
    state.tab = b.getAttribute('data-tab');
    Array.prototype.forEach.call($('tabs').children, function (x) { x.classList.toggle('on', x === b); });
    render(); window.scrollTo(0, 0);
    if (state.tab === 'videos') loadVideos();
    if (state.tab === 'meetings') loadMeetings();
  });
  $('filters').addEventListener('click', function (ev) {
    var b = ev.target.closest('button'); if (!b) return;
    state.who = b.getAttribute('data-who');
    Array.prototype.forEach.call($('filters').children, function (x) { x.classList.toggle('on', x === b); });
    render();
  });
  $('search').addEventListener('input', function (ev) { state.q = ev.target.value; render(); });
  $('addBtn').addEventListener('click', function () { openEditor(null); });
  $('cancelBtn').addEventListener('click', function () { $('sheet').hidden = true; });
  $('sheet').addEventListener('click', function (ev) { if (ev.target === $('sheet')) $('sheet').hidden = true; });
  function syncNow() {
    if (!navigator.onLine) { toast('Offline. Showing what was saved on this phone.'); return Promise.resolve(); }
    var b = $('refreshBtn'); b.classList.add('spin'); toast('Syncing with Drive and YouTube…');
    return flush().then(function () { return call({ action: 'sync' }); }).then(function (res) {
      state.lastSync = res;
      var bad = (res.steps || []).filter(function (x) { return !x.ok; });
      var info = (res.steps || []).map(function (x) { return x.name + ': ' + (x.ok ? x.info : 'needs attention'); }).join(' · ');
      toast(bad.length ? bad[0].name + ': ' + bad[0].error : 'Synced. ' + info);
    }, function (err) { toast('Sync: ' + err.message); })
      .then(function () { return Promise.all([load(), loadVideos(true)]); })
      .then(function () { b.classList.remove('spin'); render(); }, function () { b.classList.remove('spin'); });
  }
  $('refreshBtn').addEventListener('click', syncNow);
  // keep the Videos page current by itself while it is open
  setInterval(function () { if (!document.hidden && state.pin && navigator.onLine && state.tab === 'videos') loadVideos(true); }, 5 * 60000);
  $('menuBtn').addEventListener('click', function () { $('menu').hidden = false; });
  $('closeMenu').addEventListener('click', function () { $('menu').hidden = true; });
  $('menu').addEventListener('click', function (ev) { if (ev.target === $('menu')) $('menu').hidden = true; });
  $('sheetLink').href = CFG.SHEET_URL || '#';
  $('signOut').addEventListener('click', function () {
    var n = outbox().length;
    if (n && !confirm(n + ' change' + (n > 1 ? 's have' : ' has') + ' not synced yet. Signing out will throw ' + (n > 1 ? 'them' : 'it') + ' away. Sign out anyway?')) return;
    store('wt_outbox', null); store('wt_idmap', null); store('wt_cowork', null); store('wt_cowork_q', null);
    store('wt_pin', null); store('wt_cache', null); store('wt_videos', null); state.videos = []; state.pin = ''; state.items = []; $('menu').hidden = true; showLock('Signed out.');
  });
  $('installHelp').addEventListener('click', function () {
    if (deferredPrompt) { deferredPrompt.prompt(); deferredPrompt = null; return; }
    alert(/iphone|ipad/i.test(navigator.userAgent)
      ? 'In Safari: tap the Share button, then "Add to Home Screen".'
      : 'In Chrome: tap the ⋮ menu, then "Add to Home screen" or "Install app".');
  });

  /* ---------- meetings (schedule a client meeting in one tap) ----------
     The relay keeps meetings in a "Meetings" tab of the sheet, sends the
     branded invite, and adds a MEETING row due that day. Teams uses the
     client's saved Teams link; Google Meet links are created automatically. */
  state.meet = { list: [], clients: [], at: 0 };
  try { var mc = JSON.parse(read('wt_meet') || 'null'); if (mc) state.meet = mc; } catch (e) {}
  function loadMeetings(force) {
    if (!force && Date.now() - state.meet.at < 60000) { render(); return Promise.resolve(); }
    return call({ action: 'meetings' }).then(function (res) {
      state.meet = { list: res.meetings || [], clients: res.clients || [], at: Date.now() };
      store('wt_meet', JSON.stringify(state.meet));
      if (state.tab === 'meetings') render();
    }, function (err) { if (state.tab === 'meetings') { toast('Meetings: ' + err.message); render(); } });
  }
  function mDate(s) { var m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null; }
  function mWhen(d) { return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); }
  function meetingTasks() {
    // Meetings that reached the list another way (e.g. Claude's inbox) still show here.
    return state.items.filter(function (i) { return !i.done && (/^meeting\b/i.test(i.task || '') || /^meeting$/i.test(i.category || '')); });
  }
  function renderMeetings() {
    var t0 = today(), now = Date.now();
    var up = state.meet.list.filter(function (m) { return m.status !== 'Cancelled' && !m.past; });
    var seenTasks = {};
    up.forEach(function (m) { seenTasks[String(m.client).toLowerCase() + '|' + String(m.start).slice(0, 10)] = 1; });
    var extra = meetingTasks().filter(function (i) { var d = parseDue(i.due); return !d || d >= t0; })
      .filter(function (i) { var d = parseDue(i.due); var k = String(i.project).toLowerCase() + '|' + (d ? d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) : ''); return !seenTasks[k]; });
    $('summary').textContent = up.length + extra.length + ' upcoming meeting' + (up.length + extra.length === 1 ? '' : 's');
    var html = '<button type="button" class="btn block primary" id="mNew">&#128197; Schedule a meeting</button>';
    var rows = up.map(function (m) { return { d: mDate(m.start), m: m }; }).concat(extra.map(function (i) { return { d: parseDue(i.due), it: i }; }))
      .sort(function (a, b) { return (a.d || 0) - (b.d || 0); });
    if (!rows.length) html += '<p class="empty">No upcoming meetings yet.</p>';
    var groups = [['Today', function (d) { return d && d.toDateString() === new Date().toDateString(); }],
                  ['This week', function (d) { return d && d.toDateString() !== new Date().toDateString() && d - now < 7 * 864e5; }],
                  ['Later', function (d) { return !d || d - now >= 7 * 864e5; }]];
    groups.forEach(function (g) {
      var list = rows.filter(function (r) { return g[1](r.d); }); if (!list.length) return;
      html += '<h3 class="group-h">' + g[0] + '</h3>' + list.map(function (r) {
        if (r.it) return '<div class="item meet"><div class="body"><p class="t">' + esc(r.it.task) + '</p><div class="meta"><span class="tag proj">' + esc(r.it.project || '') + '</span>' +
          (r.d ? '<span class="tag due">' + esc(fmtDue(r.d).text) + '</span>' : '') + (safeUrl(r.it.link) ? ' <a class="link" href="' + esc(r.it.link) + '" target="_blank" rel="noopener">Join</a>' : '') + '</div></div></div>';
        var m = r.m;
        return '<div class="item meet"><div class="body"><p class="t">' + esc(mWhen(r.d)) + ' — ' + esc(m.title || 'Meeting') + '</p><div class="meta">' +
          '<span class="tag proj">' + esc(m.client) + '</span><span class="tag">' + (m.platform === 'meet' ? 'Google Meet' : 'Teams') + ' · ' + esc(m.minutes) + ' min</span>' +
          (m.sent ? '<span class="tag">Invite sent ' + esc(m.sent) + '</span>' : '') +
          (safeUrl(m.link) ? ' <a class="link" href="' + esc(m.link) + '" target="_blank" rel="noopener">Join</a>' : '') +
          ' <button type="button" class="link mcancel" data-mid="' + esc(m.id) + '">Cancel</button></div></div></div>';
      }).join('');
    });
    var past = state.meet.list.filter(function (m) { return m.past || m.status === 'Cancelled'; }).slice(-10).reverse();
    if (past.length) html += '<details class="group"><summary>Past and cancelled (' + past.length + ')</summary>' + past.map(function (m) {
      var d = mDate(m.start); return '<div class="item done"><div class="body"><p class="t">' + esc(d ? mWhen(d) : m.start) + ' — ' + esc(m.title) + '</p><div class="meta"><span class="tag proj">' + esc(m.client) + '</span>' + (m.status === 'Cancelled' ? '<span class="tag">Cancelled</span>' : '') + '</div></div></div>';
    }).join('') + '</details>';
    $('list').innerHTML = html;
  }
  $('list').addEventListener('click', function (ev) {
    if (state.tab !== 'meetings') return;
    if (ev.target.closest('#mNew')) { openMeetForm({}); return; }
    var c = ev.target.closest('.mcancel'); if (!c) return;
    var id = c.getAttribute('data-mid');
    if (c.getAttribute('data-sure') !== '1') { c.setAttribute('data-sure', '1'); c.textContent = 'Tap again to cancel and email the client'; return; }
    c.textContent = 'Cancelling…';
    call({ action: 'meetingCancel', id: id }).then(function () { toast('Meeting cancelled; client notified'); loadMeetings(true); }, function (err) { toast(err.message); });
  });
  function savedClient(name) {
    var n = String(name || '').trim().toLowerCase();
    for (var i = 0; i < state.meet.clients.length; i++) if (String(state.meet.clients[i].client).toLowerCase() === n) return state.meet.clients[i];
    return null;
  }
  function mPlat() { var r = document.querySelector('input[name="mPlat"]:checked'); return r ? r.value : 'teams'; }
  function mSync() { $('mTeamsRow').hidden = mPlat() !== 'teams'; mArm(false); }
  function mArm(on) { state.meetArmed = on; $('mSend').textContent = on ? 'Send invite now' : 'Review'; if (!on) $('mMsg').textContent = ''; }
  function openMeetForm(pre) {
    if (!state.meet.at) loadMeetings(true);
    var names = {}; state.items.forEach(function (i) { if (i.project) names[i.project] = 1; }); state.meet.clients.forEach(function (c) { names[c.client] = 1; });
    $('mClients').innerHTML = Object.keys(names).sort().map(function (n) { return '<option value="' + esc(n) + '">'; }).join('');
    $('mClient').value = pre.client || ''; $('mTitle').value = pre.title || ''; $('mNotes').value = '';
    $('mDate').value = ''; $('mTime').value = '';
    fillFromClient();
    mSync(); $('msheet').hidden = false; setTimeout(function () { (pre.client ? $('mDate') : $('mClient')).focus(); }, 50);
  }
  function fillFromClient() {
    var c = savedClient($('mClient').value);
    $('mEmails').value = c && c.emails ? c.emails : '';
    $('mTeams').value = c && c.teams ? c.teams : '';
    if (c && c.business) $('mBiz').value = c.business;
  }
  $('mClient').addEventListener('change', function () { fillFromClient(); mArm(false); });
  ['mEmails', 'mDate', 'mTime', 'mLen', 'mBiz', 'mTeams', 'mTitle', 'mNotes'].forEach(function (id) { $(id).addEventListener('input', function () { mArm(false); }); });
  Array.prototype.forEach.call(document.querySelectorAll('input[name="mPlat"]'), function (r) { r.addEventListener('change', mSync); });
  $('mCancel').addEventListener('click', function () { $('msheet').hidden = true; });
  $('msheet').addEventListener('click', function (ev) { if (ev.target === $('msheet')) $('msheet').hidden = true; });
  $('meetForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!navigator.onLine) { $('mMsg').textContent = 'You are offline. Sending an invite needs the internet.'; return; }
    var start = $('mDate').value + 'T' + $('mTime').value;
    var d = mDate(start); if (!d) { $('mMsg').textContent = 'Pick the date and time.'; return; }
    var plat = mPlat();
    var p = { action: 'meetingSchedule', client: $('mClient').value.trim(), emails: $('mEmails').value, start: start,
              minutes: Number($('mLen').value), platform: plat, link: plat === 'teams' ? $('mTeams').value.trim() : '',
              business: $('mBiz').value, title: $('mTitle').value.trim(), notes: $('mNotes').value.trim() };
    if (!state.meetArmed) {
      mArm(true); $('mMsg').textContent = 'Send to ' + p.emails + ' for ' + mWhen(d) + ' (' + p.minutes + ' min, ' + (plat === 'meet' ? 'Google Meet' : 'Teams') + ')? Tap "Send invite now".';
      return;
    }
    $('mSend').disabled = true; $('mMsg').textContent = 'Sending…';
    call(p).then(function (res) {
      $('mSend').disabled = false; mArm(false); $('msheet').hidden = true;
      toast('Invite sent to ' + (res.sentTo || []).join(', ') + ' · ' + res.when);
      loadMeetings(true); load();
    }, function (err) {
      $('mSend').disabled = false; mArm(false);
      $('mMsg').textContent = err.message;
      if (err.res && err.res.needTeamsLink) $('mTeams').focus();
    });
  });

  /* ---------- toast ---------- */
  var toastTimer;
  function toast(msg, undo) {
    var t = $('toast'); clearTimeout(toastTimer);
    t.innerHTML = '<span>' + esc(msg) + '</span>' + (undo ? '<button type="button">Undo</button>' : '');
    t.hidden = false;
    if (undo) t.querySelector('button').onclick = function () { t.hidden = true; undo(); };
    toastTimer = setTimeout(function () { t.hidden = true; }, 4500);
  }

  /* ---------- install + refresh ---------- */
  var deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferredPrompt = e; });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.pin && navigator.onLine) { if (outbox().length) flush(); if (Date.now() - state.lastLoad > 60000) load(); }
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});

  /* ---------- start ---------- */
  var saved = read('wt_pin');
  if (saved) { state.pin = saved; $('main').hidden = false; var c = read('wt_cache'); if (c) { state.items = JSON.parse(c); render(); } load(); }
  else showLock();
})();
