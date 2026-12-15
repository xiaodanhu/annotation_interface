/*
 * BBAL annotation interface.
 *
 * Works in two modes, detected at start-up:
 *   server  - served by annotation_tool/server.py; annotations are saved on the server
 *   static  - plain static hosting (e.g. GitHub Pages); annotations are kept in the
 *             browser (localStorage) and handed in with Export
 *
 * One task = one candidate segment proposed by the model, with its candidate
 * actions (rows). The annotator keeps the action(s) that are present, adjusts
 * their boundaries, and finishes with accept / edit / reject.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MIN_LEN = 0.04;        // shortest segment, seconds
  const EPS = 0.0015;          // boundaries closer than this count as unchanged

  const S = {
    server: false,
    project: null,             // project.json
    classes: new Map(),        // id -> {id, name, exemplar}
    annotator: '',
    annotations: {},           // task id -> saved annotation of this annotator
    pending: new Set(),        // task ids saved locally but not yet on the server
    drafts: {},                // task id -> unsaved working state
    idx: -1,                   // index into project.tasks
    rows: [],                  // working rows of the open task
    activeKey: null,
    dirty: false,
    openedAt: 0,
    loop: 'clip',
    exVideos: [],
  };
  window.BBAL = S;             // handy for debugging and for the self test

  // ------------------------------------------------------------- helpers
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round3 = (v) => Math.round(v * 1000) / 1000;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const validName = (s) => /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$/.test(s);

  function fmt(t) {
    t = Math.max(0, t || 0);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
  }
  function hms(t) {
    t = Math.floor(Math.max(0, t));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function task() { return S.project ? S.project.tasks[S.idx] : null; }
  function className(id) { const c = S.classes.get(id); return c ? c.name : 'unknown class'; }

  function setStatus(text, kind) {
    const el = $('status');
    el.textContent = text || '';
    el.className = kind || '';
  }
  function fatal(text) {
    $('app').hidden = true;
    const el = $('empty');
    el.hidden = false;
    el.textContent = text;
  }
  window.addEventListener('error', (e) => setStatus('Error: ' + e.message, 'err'));
  window.addEventListener('unhandledrejection', (e) => setStatus('Error: ' + ((e.reason && e.reason.message) || e.reason), 'err'));

  // ------------------------------------------------------------- storage
  function lsKey(kind) { return 'bbal:' + S.project.name + ':' + (S.annotator || '_') + ':' + kind; }
  function saveLocal() {
    try {
      localStorage.setItem(lsKey('annotations'), JSON.stringify(S.annotations));
      localStorage.setItem(lsKey('pending'), JSON.stringify([...S.pending]));
    } catch (err) { /* storage full or disabled: the server copy is the reference */ }
  }
  function loadLocal() {
    try {
      return {
        annotations: JSON.parse(localStorage.getItem(lsKey('annotations')) || '{}'),
        pending: JSON.parse(localStorage.getItem(lsKey('pending')) || '[]'),
      };
    } catch (err) { return { annotations: {}, pending: [] }; }
  }

  async function api(path, options) {
    const res = await fetch(path, Object.assign({ credentials: 'same-origin' }, options || {}));
    let body = null;
    try { body = await res.json(); } catch (err) { /* not json */ }
    if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
    return body;
  }
  function post(path, payload) {
    return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  }

  // ---------------------------------------------------------------- init
  async function init() {
    bindUi();
    const params = new URLSearchParams(location.search);
    let health = null;
    try { health = await api('api/health'); } catch (err) { health = null; }
    S.server = !!(health && health.server);
    document.querySelectorAll('[data-server-only]').forEach((el) => { el.hidden = !S.server; });
    $('help-mode').textContent = S.server
      ? 'Your annotations are saved on the server every time you finish a video.'
      : 'Offline mode: annotations are kept in this browser. Use Export when you are done and send the files to the coordinators.';

    if (S.server && health.auth_required && !health.authorized) await login();

    let projects = [];
    try {
      projects = (S.server ? await api('api/projects') : await api('projects/index.json')).projects || [];
    } catch (err) { projects = []; }
    if (!projects.length) return fatal('No annotation project found. Build one with annotation_tool/prepare_project.py.');

    const sel = $('project-select');
    sel.innerHTML = projects.map((p) => '<option value="' + esc(p.name) + '">' + esc(p.title || p.name) + ' (' + p.tasks + ')</option>').join('');
    $('project-field').hidden = projects.length < 2;
    const wanted = params.get('project') || localStorage.getItem('bbal:lastProject');
    if (wanted && projects.some((p) => p.name === wanted)) sel.value = wanted;

    S.annotator = (params.get('annotator') || localStorage.getItem('bbal:annotator') || '').trim();
    if (!validName(S.annotator)) S.annotator = '';
    $('annotator').value = S.annotator;

    await loadProject(sel.value, params.get('task'));
    requestAnimationFrame(tick);
    setInterval(flushPending, 20000);
    if (!localStorage.getItem('bbal:helpSeen') && !params.has('selftest') && params.get('help') !== '0') { showHelp(true); localStorage.setItem('bbal:helpSeen', '1'); }
    document.dispatchEvent(new CustomEvent('bbal-ready'));
  }

  function login() {
    return new Promise((resolve) => {
      $('login').hidden = false;
      $('login-code').focus();
      $('login-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await post('api/login', { code: $('login-code').value });
          $('login').hidden = true;
          resolve();
        } catch (err) { $('login-error').textContent = err.message; }
      });
    });
  }

  async function loadProject(name, taskId) {
    let project;
    try {
      project = await api('projects/' + encodeURIComponent(name) + '/project.json');
    } catch (err) { return fatal('Could not load project "' + name + '": ' + err.message); }
    S.project = project;
    S.base = 'projects/' + encodeURIComponent(name) + '/';
    // videos may be hosted elsewhere (e.g. a storage bucket): project.media_base
    S.media = project.media_base ? project.media_base.replace(/\/?$/, '/') : S.base;
    S.classes = new Map(project.classes.map((c) => [c.id, c]));
    S.drafts = {};
    localStorage.setItem('bbal:lastProject', name);
    document.title = (project.title || name) + ' - BBAL Annotation';
    $('empty').hidden = true;
    $('app').hidden = false;
    await loadAnnotations();
    let start = project.tasks.findIndex((t) => t.id === taskId);
    if (start < 0) start = project.tasks.findIndex((t) => !S.annotations[t.id]);
    openTask(start < 0 ? 0 : start);
  }

  async function loadAnnotations() {
    const local = loadLocal();
    S.annotations = local.annotations;
    S.pending = new Set(local.pending);
    if (S.server && S.annotator) {
      try {
        const remote = (await api('api/annotations?project=' + encodeURIComponent(S.project.name) +
          '&annotator=' + encodeURIComponent(S.annotator))).annotations;
        const merged = Object.assign({}, remote);
        S.pending.forEach((id) => { if (id in local.annotations) merged[id] = local.annotations[id]; else delete merged[id]; });
        S.annotations = merged;
        flushPending();
      } catch (err) { setStatus('Server unreachable - working from this browser', 'warn'); }
    }
    saveLocal();
    renderTaskList();
  }

  // ---------------------------------------------------------- task list
  function visibleTasks() {
    const q = $('task-search').value.trim().toLowerCase();
    const filter = $('task-filter').value;
    return S.project.tasks.map((t, i) => ({ t, i })).filter(({ t }) => {
      const done = !!S.annotations[t.id];
      if (filter === 'todo' && done) return false;
      if (filter === 'done' && !done) return false;
      if (filter === 'mine' && t.assignee && t.assignee !== S.annotator) return false;
      if (q && !(t.id + ' ' + t.video_name + ' ' + (t.source_id || '')).toLowerCase().includes(q)) return false;
      return true;
    });
  }
  function renderTaskList() {
    if (!S.project) return;
    const sel = $('task-select');
    const list = visibleTasks();
    const mark = { accept: '✓', edit: '✎', reject: '✗' };
    sel.innerHTML = list.map(({ t, i }) => {
      const a = S.annotations[t.id];
      return '<option value="' + i + '">[' + t.index + '] ' + esc(t.video_name) + '_' + t.frame_start +
        (a ? '  ' + (mark[a.decision] || '') : '') + '</option>';
    }).join('') || '<option value="-1">no video matches</option>';
    if (list.some(({ i }) => i === S.idx)) sel.value = String(S.idx);
    const total = S.project.tasks.length;
    const done = S.project.tasks.filter((t) => S.annotations[t.id]).length;
    $('progress-text').textContent = done + ' / ' + total;
    $('progress-fill').style.width = (total ? (100 * done / total) : 0) + '%';
  }
  function step(delta) {
    const list = visibleTasks().map(({ i }) => i);
    if (!list.length) return;
    let pos = list.indexOf(S.idx);
    if (pos < 0) pos = delta > 0 ? -1 : list.length;
    const next = list[clamp(pos + delta, 0, list.length - 1)];
    if (next !== S.idx) openTask(next);
  }
  function nextTodo() {
    const n = S.project.tasks.length;
    for (let k = 1; k <= n; k++) {
      const i = (S.idx + k) % n;
      if (!S.annotations[S.project.tasks[i].id]) return openTask(i);
    }
    renderTaskList();
    renderState();
    setStatus('All ' + n + ' videos are annotated. Use Export if you need the files.', 'ok');
  }

  // ---------------------------------------------------------------- task
  function buildRows(t, ann) {
    const rows = t.candidates.map((c, k) => ({
      key: 'c' + k, label: c.label, score: c.score, source: c.source || 'model',
      start: c.start, end: c.end, origStart: c.start, origEnd: c.end,
      kept: false, added: false, proposal: k === 0,
    }));
    if (!ann) {
      if (rows.length) rows[0].kept = true;           // start from the model's prediction
      return rows;
    }
    if (ann.decision === 'reject') return rows;
    (ann.segments || []).forEach((seg, n) => {
      let row = rows.find((r) => r.label === seg.label && !r.kept);
      if (!row) {
        row = { key: 'a' + n + '_' + seg.label, label: seg.label, score: null, source: 'added',
          start: seg.start, end: seg.end, origStart: seg.start, origEnd: seg.end, kept: false, added: true, proposal: false };
        rows.push(row);
      }
      row.kept = true; row.start = seg.start; row.end = seg.end;
    });
    return rows;
  }

  function stashDraft() {
    const t = task();
    if (t && S.dirty) {
      S.drafts[t.id] = { rows: S.rows, activeKey: S.activeKey, confident: $('confident').checked,
        normal: $('normal-speed').checked, notes: $('notes').value };
    }
  }

  function openTask(i) {
    if (!S.project || i < 0 || i >= S.project.tasks.length) return;
    stashDraft();
    S.idx = i;
    const t = task();
    const ann = S.annotations[t.id];
    const draft = S.drafts[t.id];
    if (draft) {
      S.rows = draft.rows; S.activeKey = draft.activeKey;
      $('confident').checked = draft.confident; $('normal-speed').checked = draft.normal; $('notes').value = draft.notes;
      S.dirty = true;
    } else {
      S.rows = buildRows(t, ann);
      const first = S.rows.find((r) => r.kept);
      S.activeKey = first ? first.key : null;
      $('confident').checked = ann ? !!ann.confident : false;
      $('normal-speed').checked = ann ? ann.normal_speed !== false : true;
      $('notes').value = ann ? (ann.notes || '') : '';
      S.dirty = false;
    }
    S.openedAt = Date.now();

    S.lastTime = undefined;
    $('task-title').textContent = '[' + t.index + '] ' + t.video_name + ' · ' + hms(t.clip_start) + ' – ' + hms(t.clip_end);
    const v = $('main-video');
    $('video-msg').hidden = true;
    v.src = S.media + t.video;
    v.load();
    v.playbackRate = parseFloat($('speed-select').value);
    v.play().catch(() => {});

    renderRuler();
    renderRows();
    renderExemplars();
    renderTaskList();
    renderState();
    setStatus(S.dirty ? 'Unsaved changes' : '', S.dirty ? 'warn' : '');
    const url = new URL(location.href);
    url.searchParams.set('project', S.project.name);
    url.searchParams.set('task', t.id);
    history.replaceState(null, '', url);
  }

  function renderState() {
    const t = task();
    const a = t && S.annotations[t.id];
    const el = $('task-state');
    const text = { accept: 'accepted', edit: 'edited', reject: 'rejected' };
    el.className = 'state ' + (a ? a.decision : 'todo');
    el.textContent = a ? text[a.decision] + (S.pending.has(t.id) ? ' (not yet on server)' : '') : 'to do';
  }

  function markDirty() {
    S.dirty = true;
    setStatus('Unsaved changes', 'warn');
  }

  // ------------------------------------------------------------ timeline
  function duration() { const t = task(); return t ? t.duration : 1; }
  function pct(time) { return (100 * clamp(time, 0, duration()) / duration()) + '%'; }
  function timeAt(clientX) {
    const r = $('ruler').getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * duration();
  }

  function renderRuler() {
    const d = duration();
    const major = d <= 12 ? 1 : d <= 30 ? 2 : 5;
    const minor = major / (major === 1 ? 4 : major === 2 ? 4 : 5);
    let html = '';
    for (let k = 0; k * minor <= d + 1e-6; k++) {
      const time = k * minor;
      const isMajor = Math.abs(time / major - Math.round(time / major)) < 1e-6;
      html += '<div class="tick' + (isMajor ? ' major' : '') + '" style="left:' + pct(time) + '"></div>';
      if (isMajor) html += '<div class="tick-label" style="left:' + pct(time) + '">' + fmt(time).replace(/\.00$/, '') + '</div>';
    }
    $('ruler').innerHTML = html;
  }

  function rowHtml(r, n) {
    const badge = r.added ? '<span class="badge added">added</span>'
      : r.proposal ? '<span class="badge" title="The model\'s top prediction">predicted</span>'
      : r.source === 'confusable' ? '<span class="badge similar" title="Not predicted here, but often confused with the predicted action">similar</span>' : '';
    const scored = r.score !== null && r.score !== undefined && r.source !== 'confusable';
    const score = scored ? '<span class="score" title="Model confidence">' + Number(r.score).toFixed(2) + '</span>' : '';
    return '<div class="tl-row row' + (r.kept ? ' kept' : '') + (r.key === S.activeKey ? ' active' : '') + '" data-key="' + r.key + '">' +
      '<div class="tl-label" title="Action ' + r.label + ': ' + esc(className(r.label)) + '">' +
        '<span class="n">' + (n < 10 ? (n + 1) % 10 : '') + '</span>' +
        '<input type="checkbox" tabindex="-1"' + (r.kept ? ' checked' : '') + ' aria-label="Action ' + r.label + ' is present">' +
        '<span class="id">Action ' + r.label + '</span>' +
        '<span class="name">' + esc(className(r.label)) + '</span>' + badge + score +
        (r.added ? '<button class="remove" title="Remove this action" data-remove="1">&times;</button>' : '') +
      '</div>' +
      '<div class="tl-track"><div class="track-line"></div>' +
        (r.kept ? '<div class="ghost" style="left:' + pct(r.origStart) + ';width:calc(' + pct(r.origEnd) + ' - ' + pct(r.origStart) + ')"></div>' : '') +
        '<div class="seg" style="left:' + pct(r.start) + ';width:calc(' + pct(r.end) + ' - ' + pct(r.start) + ')">' +
          '<div class="handle start" title="Start"></div><div class="handle end" title="End"></div></div>' +
      '</div></div>';
  }
  function renderRows() {
    $('rows').innerHTML = S.rows.map(rowHtml).join('');
    renderReadout();
    S.exVideos.forEach((x) => x.el.classList.toggle('kept', !!rowByKey(x.key) && rowByKey(x.key).kept));
  }
  function rowByKey(key) { return S.rows.find((r) => r.key === key); }
  function activeRow() { const r = rowByKey(S.activeKey); return r && r.kept ? r : S.rows.find((x) => x.kept) || null; }

  function renderReadout() {
    const kept = S.rows.filter((r) => r.kept);
    const el = $('segment-readout');
    if (!kept.length) { el.textContent = 'No action selected. Pick the matching action, or reject the video if it shows none.'; return; }
    el.textContent = kept.map((r) => 'Action ' + r.label + ': ' + fmt(r.start) + ' → ' + fmt(r.end) +
      ' (' + (r.end - r.start).toFixed(2) + ' s)').join('   |   ');
  }

  // keep exactly this action (default) or toggle it next to the others (additive)
  function selectRow(key, additive) {
    const row = rowByKey(key);
    if (!row) return;
    if (additive) {
      row.kept = !row.kept;
    } else {
      const onlyThis = row.kept && S.rows.filter((r) => r.kept).length === 1;
      S.rows.forEach((r) => { r.kept = false; });
      row.kept = !onlyThis;
    }
    S.activeKey = row.kept ? key : (S.rows.find((r) => r.kept) || {}).key || null;
    markDirty();
    renderRows();
  }

  function addAction(label) {
    const ref = activeRow() || S.rows[0];
    const t = task();
    const start = ref ? ref.start : t.proposal.start;
    const end = ref ? ref.end : t.proposal.end;
    const row = { key: 'a' + Date.now() + '_' + label, label, score: null, source: 'added',
      start, end, origStart: start, origEnd: end, kept: true, added: true, proposal: false };
    S.rows.forEach((r) => { r.kept = false; });   // the added action replaces the selection (Ctrl-click a row to keep several)
    S.rows.push(row);
    S.activeKey = row.key;
    markDirty();
    renderRows();
    renderExemplars();
  }
  function removeRow(key) {
    S.rows = S.rows.filter((r) => r.key !== key);
    if (S.activeKey === key) S.activeKey = (S.rows.find((r) => r.kept) || {}).key || null;
    markDirty();
    renderRows();
    renderExemplars();
  }

  function setBoundary(row, which, time) {
    const d = duration();
    if (which === 'start') row.start = round3(clamp(time, 0, row.end - MIN_LEN));
    else if (which === 'end') row.end = round3(clamp(time, row.start + MIN_LEN, d));
    else {                                  // move the whole segment
      const len = row.end - row.start;
      row.start = round3(clamp(time, 0, d - len));
      row.end = round3(row.start + len);
    }
  }
  function updateSegmentDom(row) {
    const el = document.querySelector('.row[data-key="' + row.key + '"] .seg');
    if (el) { el.style.left = pct(row.start); el.style.width = 'calc(' + pct(row.end) + ' - ' + pct(row.start) + ')'; }
    renderReadout();
  }

  function onRowsPointerDown(e) {
    const rowEl = e.target.closest('.row');
    if (!rowEl) return;
    const row = rowByKey(rowEl.dataset.key);
    if (!row) return;
    if (e.target.dataset.remove) { removeRow(row.key); return; }
    const onHandle = e.target.classList.contains('handle');
    const onSeg = e.target.classList.contains('seg');
    const additive = e.ctrlKey || e.metaKey || e.shiftKey || e.target.type === 'checkbox';
    if (!row.kept || !(onHandle || onSeg)) {
      if (e.target.closest('.tl-track') && row.kept && !additive) { seek(timeAt(e.clientX)); return; }
      e.preventDefault();
      selectRow(row.key, additive);
      return;
    }
    // drag a boundary handle or the whole segment
    e.preventDefault();
    S.activeKey = row.key;
    document.querySelectorAll('.row.active').forEach((el) => el.classList.remove('active'));
    rowEl.classList.add('active');
    const which = onHandle ? (e.target.classList.contains('start') ? 'start' : 'end') : 'move';
    const grab = timeAt(e.clientX) - row.start;
    const video = $('main-video');
    video.pause();
    let moved = false;
    const move = (ev) => {
      moved = true;
      const time = timeAt(ev.clientX);
      setBoundary(row, which, which === 'move' ? time - grab : time);
      updateSegmentDom(row);
      seek(which === 'end' ? row.end : row.start);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) { markDirty(); renderRows(); }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ------------------------------------------------------------ playback
  function seek(time) {
    const v = $('main-video');
    const max = isFinite(v.duration) ? v.duration : duration();
    try { v.currentTime = clamp(time, 0, Math.max(0, max - 0.01)); } catch (err) { /* metadata not loaded yet */ }
  }
  function loopRange() {
    const d = duration();
    const row = activeRow();
    if (S.loop === 'segment' && row) return [clamp(row.start - 0.5, 0, d), clamp(row.end + 0.5, 0, d)];
    return [0, d];
  }
  function restartExemplars() {
    S.exVideos.forEach((x) => { if (x.video) { try { x.video.currentTime = 0; } catch (err) { /* not ready */ } } });
  }
  function syncExemplars() {
    const v = $('main-video');
    S.exVideos.forEach((x) => {
      if (!x.video) return;
      x.video.playbackRate = v.playbackRate;
      if (v.paused) x.video.pause(); else x.video.play().catch(() => {});
    });
  }
  function togglePlay() {
    const v = $('main-video');
    if (v.paused) v.play().catch(() => {}); else v.pause();
  }
  function stepFrame(n, seconds) {
    const v = $('main-video');
    v.pause();
    const t = task();
    seek(v.currentTime + (seconds !== undefined ? seconds : n / (t ? t.fps : 30)));
  }
  // Keeps the loop, the playhead and the clock in step with the video. Runs on
  // every animation frame and on the video's own events, so it stays correct
  // when the browser throttles animation frames.
  function refresh() {
    const v = $('main-video');
    if (!S.project || !task()) return;
    const [a, b] = loopRange();
    const end = Math.min(b, isFinite(v.duration) ? v.duration : b);
    const now = v.currentTime;
    if (!v.paused && !v.seeking) {
      if (now >= end - 0.03 || now < a - 0.08) {
        seek(a);
        restartExemplars();
      } else if (S.lastTime !== undefined && now < S.lastTime - 0.5) {
        restartExemplars();                      // the player wrapped around by itself
      }
    }
    S.lastTime = now;
    $('playhead').style.left = pct(now);
    $('time-label').textContent = fmt(now) + ' / ' + fmt(duration());
    $('play-btn').innerHTML = v.paused ? '&#9654;' : '&#10073;&#10073;';
  }
  function tick() {
    refresh();
    requestAnimationFrame(tick);
  }

  function renderExemplars() {
    const box = $('exemplars');
    box.innerHTML = '';
    S.exVideos = [];
    S.rows.forEach((r, n) => {
      const cls = S.classes.get(r.label);
      const el = document.createElement('button');
      el.className = 'ex' + (r.kept ? ' kept' : '');
      el.title = 'Action ' + r.label + ': ' + className(r.label);
      let video = null;
      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      if (cls && cls.exemplar) {
        video = document.createElement('video');
        video.muted = true; video.loop = true; video.playsInline = true; video.preload = 'metadata';
        video.src = S.media + cls.exemplar;
        thumb.appendChild(video);
      } else {
        thumb.innerHTML = '<div class="none">no reference clip</div>';
      }
      if (n < 10) { const num = document.createElement('span'); num.className = 'num'; num.textContent = (n + 1) % 10; thumb.appendChild(num); }
      el.appendChild(thumb);
      const cap = document.createElement('div');
      cap.className = 'cap';
      cap.innerHTML = '<b>Action ' + r.label + ':</b> ' + esc(className(r.label));
      el.appendChild(cap);
      el.addEventListener('click', (e) => selectRow(r.key, e.ctrlKey || e.metaKey || e.shiftKey));
      box.appendChild(el);
      S.exVideos.push({ key: r.key, el, video });
    });
    syncExemplars();
  }

  // ----------------------------------------------------------- decisions
  function buildAnnotation(kind) {
    const t = task();
    let rows = S.rows.filter((r) => r.kept);
    if (kind === 'accept') {
      const p = S.rows[0];
      rows = [Object.assign({}, p, { start: p.origStart, end: p.origEnd })];
    }
    let decision = 'reject';
    if (kind !== 'reject') {
      if (!rows.length) return null;
      const p = S.rows[0];
      const same = rows.length === 1 && rows[0].key === p.key &&
        Math.abs(rows[0].start - p.origStart) < EPS && Math.abs(rows[0].end - p.origEnd) < EPS;
      decision = same ? 'accept' : 'edit';
    }
    const before = S.annotations[t.id];
    const spent = Math.min(600, (Date.now() - S.openedAt) / 1000) + (before && before.seconds ? before.seconds : 0);
    return {
      task_id: t.id,
      decision,
      segments: decision === 'reject' ? [] : rows.map((r) => ({ label: r.label, start: round3(r.start), end: round3(r.end) })),
      action_exists: decision !== 'reject',
      confident: $('confident').checked,
      normal_speed: $('normal-speed').checked,
      notes: $('notes').value.trim(),
      seconds: Math.round(spent * 10) / 10,
      updated: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      annotator: S.annotator,
    };
  }

  function needAnnotator() {
    if (S.annotator) return false;
    const el = $('annotator');
    el.classList.add('missing');
    el.focus();
    setStatus('Type your name in "Annotator" first', 'err');
    return true;
  }

  async function finish(kind) {
    const t = task();
    if (!t || needAnnotator()) return false;
    const ann = buildAnnotation(kind);
    if (!ann) { setStatus('Select the matching action first, or reject the video', 'err'); return false; }
    S.annotations[t.id] = ann;
    S.pending.add(t.id);
    delete S.drafts[t.id];
    S.dirty = false;
    saveLocal();
    const label = { accept: 'Accepted', edit: 'Saved', reject: 'Rejected' }[ann.decision] + ' video ' + t.index;
    if (S.server) {
      setStatus('Saving…');
      const ok = await upload(t.id);
      setStatus(ok ? label : label + ' (kept in this browser; the server will be retried)', ok ? 'ok' : 'warn');
    } else {
      S.pending.delete(t.id);
      saveLocal();
      setStatus(label + ' (in this browser)', 'ok');
    }
    const msg = $('status').textContent, cls = $('status').className;
    nextTodo();
    if (!/^All /.test($('status').textContent)) setStatus(msg, cls);
    return true;
  }

  async function upload(taskId) {
    try {
      const ann = S.annotations[taskId] || null;
      const res = await post('api/annotations', { project: S.project.name, annotator: S.annotator, task_id: taskId, annotation: ann });
      if (res.annotation) S.annotations[taskId] = res.annotation;
      S.pending.delete(taskId);
      saveLocal();
      return true;
    } catch (err) {
      return false;
    }
  }
  async function flushPending() {
    if (!S.server || !S.annotator || !S.project || !S.pending.size) return;
    for (const id of [...S.pending]) { if (!(await upload(id))) break; }
    renderState();
  }

  async function clearTask() {
    const t = task();
    if (!t || needAnnotator()) return;
    if (!S.annotations[t.id] && !S.dirty) return;
    if (S.annotations[t.id] && !window.confirm('Delete your saved annotation of video ' + t.index + '?')) return;
    delete S.annotations[t.id];
    delete S.drafts[t.id];
    S.dirty = false;
    S.pending.add(t.id);
    saveLocal();
    if (S.server) await upload(t.id); else { S.pending.delete(t.id); saveLocal(); }
    const i = S.idx; S.idx = -1; openTask(i);
    setStatus('Cleared video ' + t.index, 'ok');
  }
  function resetTask() {
    const t = task();
    delete S.drafts[t.id];
    S.dirty = false;
    S.rows = buildRows(t, null);
    S.activeKey = S.rows.length ? S.rows[0].key : null;
    renderRows();
    renderExemplars();
    markDirty();
    setStatus('Back to the model prediction (not saved yet)', 'warn');
  }

  // ------------------------------------------------------ export / import
  function csvLine(cells) {
    return cells.map((c) => { const s = String(c === null || c === undefined ? '' : c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',');
  }
  function doneTasks() { return S.project.tasks.filter((t) => S.annotations[t.id]); }

  function exportVerified() {
    return {
      project: S.project.name, round: S.project.round === undefined ? null : S.project.round,
      exported: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      annotations: doneTasks().map((t) => {
        const a = S.annotations[t.id];
        const segments = a.decision === 'reject' ? [] : a.segments.map((s) => ({
          label: s.label, start: round3(t.clip_start + s.start), end: round3(t.clip_start + s.end),
          clip_start: s.start, clip_end: s.end }));
        return { task_id: t.id, source_id: t.source_id || null, video_name: t.video_name, fps: t.fps,
          annotator: S.annotator, decision: a.decision, action_exists: segments.length > 0, confident: !!a.confident,
          normal_speed: a.normal_speed !== false, notes: a.notes || '', seconds: a.seconds, updated: a.updated, segments };
      }),
    };
  }
  function exportSegmentsCsv() {
    const lines = [csvLine(['Video ID', 'Video Name', 'Frame Start', 'Time Start', 'Time End', 'Segment Start', 'Segment End',
      'Action Label', 'fps', 'Normal Speed', 'Decision', 'Confident', 'Annotator', 'Task ID', 'Source ID'])];
    doneTasks().forEach((t) => {
      const a = S.annotations[t.id];
      if (a.decision === 'reject') return;
      const origin = t.frame_start / t.fps;
      a.segments.forEach((s) => {
        const start = t.clip_start + s.start, end = t.clip_start + s.end;
        lines.push(csvLine([t.index, t.video_name, t.frame_start, hms(start), hms(end),
          Math.round((start - origin) * 1e5) / 1e5, Math.round((end - origin) * 1e5) / 1e5, s.label, t.fps,
          a.normal_speed !== false ? 'TRUE' : 'FALSE', a.decision, a.confident ? 'Yes' : '', S.annotator, t.id, t.source_id || '']));
      });
    });
    return lines.join('\r\n') + '\r\n';
  }
  function exportDecisionsCsv() {
    const lines = [csvLine(['Video ID', 'Task ID', 'Video Name', 'Frame Start', 'Annotator', 'Decision', 'Action exist',
      'Confident', 'Normal Speed', 'Segments', 'Seconds', 'Notes', 'Updated'])];
    doneTasks().forEach((t) => {
      const a = S.annotations[t.id];
      const n = a.decision === 'reject' ? 0 : a.segments.length;
      lines.push(csvLine([t.index, t.id, t.video_name, t.frame_start, S.annotator, a.decision, n ? 'Yes' : 'No',
        a.confident ? 'Yes' : '', a.normal_speed !== false ? 'Yes' : 'No', n, a.seconds, a.notes || '', a.updated || '']));
    });
    return lines.join('\r\n') + '\r\n';
  }
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function runExport(format, all) {
    if (all) {
      location.href = 'api/export?project=' + encodeURIComponent(S.project.name) + '&format=' + format;
      return;
    }
    if (needAnnotator()) return;
    const stem = S.project.name + '_' + S.annotator;
    if (format === 'json') download(stem + '_verified.json', JSON.stringify(exportVerified(), null, 1), 'application/json');
    else if (format === 'csv') download(stem + '_segments.csv', exportSegmentsCsv(), 'text/csv');
    else download(stem + '_decisions.csv', exportDecisionsCsv(), 'text/csv');
  }
  async function importFile(file) {
    if (needAnnotator()) return;
    let data;
    try { data = JSON.parse(await file.text()); } catch (err) { return setStatus('Not a valid .json export', 'err'); }
    const known = new Set(S.project.tasks.map((t) => t.id));
    let n = 0;
    (data.annotations || []).forEach((a) => {
      if (!known.has(a.task_id)) return;
      S.annotations[a.task_id] = {
        task_id: a.task_id, decision: a.decision,
        segments: (a.segments || []).map((s) => ({ label: s.label, start: s.clip_start, end: s.clip_end })),
        action_exists: !!a.action_exists, confident: !!a.confident, normal_speed: a.normal_speed !== false,
        notes: a.notes || '', seconds: a.seconds || 0, updated: a.updated, annotator: S.annotator,
      };
      S.pending.add(a.task_id);
      n++;
    });
    saveLocal();
    if (S.server) await flushPending(); else { S.pending.clear(); saveLocal(); }
    const i = S.idx; S.idx = -1; S.dirty = false; openTask(i);
    setStatus('Imported ' + n + ' annotations', 'ok');
  }

  // ---------------------------------------------------------- add action
  let addHi = 0;
  function addMatches() {
    const q = $('add-input').value.trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    return [...S.classes.values()].filter((c) => {
      const hay = ('action ' + c.id + ' ' + c.name).toLowerCase();
      return words.every((w) => hay.includes(w));
    }).slice(0, 60);
  }
  function renderAddResults() {
    const box = $('add-results');
    const list = addMatches();
    addHi = clamp(addHi, 0, Math.max(0, list.length - 1));
    box.innerHTML = list.length
      ? list.map((c, k) => '<button data-label="' + c.id + '"' + (k === addHi ? ' class="hi"' : '') + '><b>Action ' + c.id + ':</b> ' + esc(c.name) + '</button>').join('')
      : '<div class="none">No action matches. Try an apparatus code (VT, FX, BB, UB) or a keyword.</div>';
    box.hidden = false;
    const hi = box.querySelector('.hi');
    if (hi) hi.scrollIntoView({ block: 'nearest' });
  }
  function closeAdd() { $('add-results').hidden = true; $('add-input').value = ''; }

  // ---------------------------------------------------------------- help
  function showHelp(on) { $('help').hidden = !on; }

  // ------------------------------------------------------------------ ui
  function bindUi() {
    $('project-select').addEventListener('change', (e) => loadProject(e.target.value));
    $('task-select').addEventListener('change', (e) => { const i = parseInt(e.target.value, 10); if (i >= 0) openTask(i); e.target.blur(); });
    $('task-search').addEventListener('input', renderTaskList);
    $('task-filter').addEventListener('change', renderTaskList);
    $('prev-btn').addEventListener('click', () => step(-1));
    $('next-btn').addEventListener('click', () => step(1));

    $('annotator').addEventListener('change', async (e) => {
      const name = e.target.value.trim();
      if (name && !validName(name)) {
        e.target.classList.add('missing');
        return setStatus('Name: letters, digits, "_", "-" or "." only (no spaces)', 'err');
      }
      e.target.classList.remove('missing');
      S.annotator = name;
      localStorage.setItem('bbal:annotator', name);
      S.drafts = {}; S.dirty = false;
      await loadAnnotations();
      const i = S.idx; S.idx = -1; openTask(Math.max(0, i));
      setStatus(name ? 'Annotating as ' + name : '', '');
      e.target.blur();
    });

    $('export-btn').addEventListener('click', (e) => { e.stopPropagation(); $('export-menu').hidden = !$('export-menu').hidden; });
    $('export-menu').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-export]');
      if (b) runExport(b.dataset.export, !!b.dataset.all);
      $('export-menu').hidden = true;
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu')) $('export-menu').hidden = true;
      if (!e.target.closest('#add-action')) $('add-results').hidden = true;
    });
    $('import-btn').addEventListener('click', () => $('import-file').click());
    $('import-file').addEventListener('change', (e) => { if (e.target.files[0]) importFile(e.target.files[0]); e.target.value = ''; });
    $('load-video-btn').addEventListener('click', () => $('video-file').click());
    $('video-file').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const v = $('main-video');
      $('video-msg').hidden = true;
      v.src = URL.createObjectURL(f);
      v.play().catch(() => {});
      e.target.value = '';
    });
    $('help-btn').addEventListener('click', () => showHelp(true));
    $('help-close').addEventListener('click', () => showHelp(false));
    $('help').addEventListener('click', (e) => { if (e.target === $('help')) showHelp(false); });

    const v = $('main-video');
    v.loop = true;                               // never stop at the end of the clip
    v.addEventListener('play', () => { restartExemplars(); syncExemplars(); refresh(); });
    v.addEventListener('pause', () => { syncExemplars(); refresh(); });
    v.addEventListener('ratechange', syncExemplars);
    ['timeupdate', 'seeked', 'loadedmetadata'].forEach((name) => v.addEventListener(name, refresh));
    v.addEventListener('error', () => {
      const t = task();
      if (!t || !v.getAttribute('src')) return;
      const el = $('video-msg');
      el.hidden = false;
      el.textContent = 'This clip could not be loaded (' + t.video.split('/').pop() + '). If you have the file, open it with "Load video".';
    });
    $('play-btn').addEventListener('click', togglePlay);
    v.addEventListener('click', togglePlay);
    $('back-btn').addEventListener('click', () => stepFrame(-1));
    $('fwd-btn').addEventListener('click', () => stepFrame(1));
    $('speed-select').addEventListener('change', (e) => { v.playbackRate = parseFloat(e.target.value); e.target.blur(); });
    $('loop-select').addEventListener('change', (e) => { S.loop = e.target.value; e.target.blur(); });

    $('ruler').addEventListener('pointerdown', (e) => {
      e.preventDefault();
      seek(timeAt(e.clientX));
      const move = (ev) => seek(timeAt(ev.clientX));
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    $('rows').addEventListener('pointerdown', onRowsPointerDown);
    $('rows').addEventListener('click', (e) => { if (e.target.type === 'checkbox') e.preventDefault(); });

    $('accept-btn').addEventListener('click', () => finish('accept'));
    $('save-btn').addEventListener('click', () => finish('save'));
    $('reject-btn').addEventListener('click', () => finish('reject'));
    $('reset-btn').addEventListener('click', resetTask);
    $('clear-btn').addEventListener('click', clearTask);
    ['confident', 'normal-speed'].forEach((id) => $(id).addEventListener('change', markDirty));
    $('notes').addEventListener('input', markDirty);

    const add = $('add-input');
    add.addEventListener('focus', () => { addHi = 0; renderAddResults(); });
    add.addEventListener('input', () => { addHi = 0; renderAddResults(); });
    add.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { addHi++; renderAddResults(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { addHi--; renderAddResults(); e.preventDefault(); }
      else if (e.key === 'Enter') { const m = addMatches()[addHi]; if (m) { addAction(m.id); closeAdd(); add.blur(); } e.preventDefault(); }
      else if (e.key === 'Escape') { closeAdd(); add.blur(); }
    });
    $('add-results').addEventListener('pointerdown', (e) => {
      const b = e.target.closest('button[data-label]');
      if (b) { e.preventDefault(); addAction(parseInt(b.dataset.label, 10)); closeAdd(); add.blur(); }
    });

    document.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', (e) => {
      if (S.dirty || (S.server && S.pending.size)) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  function onKey(e) {
    if (e.key === 'Escape') { showHelp(false); $('export-menu').hidden = true; return; }
    const el = e.target;
    const typing = el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
      (el.tagName === 'INPUT' && !['checkbox', 'button'].includes(el.type));
    if (typing || e.altKey || e.ctrlKey || e.metaKey || !$('help').hidden || !$('login').hidden || !S.project) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const row = activeRow();
    const now = $('main-video').currentTime;
    let handled = true;
    if (key === ' ') togglePlay();
    else if (key === 'ArrowLeft') stepFrame(-1, e.shiftKey ? -0.5 : undefined);
    else if (key === 'ArrowRight') stepFrame(1, e.shiftKey ? 0.5 : undefined);
    else if (key === '[' && row) { setBoundary(row, 'start', now); markDirty(); renderRows(); }
    else if (key === ']' && row) { setBoundary(row, 'end', now); markDirty(); renderRows(); }
    else if (/^[0-9]$/.test(key)) { const r = S.rows[(parseInt(key, 10) + 9) % 10]; if (r) selectRow(r.key, false); }
    else if (key === 'a') finish('accept');
    else if (key === 'Enter' || key === 's') finish('save');
    else if (key === 'r') finish('reject');
    else if (key === 'c') { $('confident').checked = !$('confident').checked; markDirty(); }
    else if (key === 'v') { $('normal-speed').checked = !$('normal-speed').checked; markDirty(); }
    else if (key === 'n') step(1);
    else if (key === 'p') step(-1);
    else if (key === 'l') { S.loop = S.loop === 'clip' ? 'segment' : 'clip'; $('loop-select').value = S.loop; }
    else if (key === '?') showHelp(true);
    else handled = false;
    if (handled) e.preventDefault();
  }

  // exposed for the self test (annotation_tool/web/selftest.js)
  S.api = { openTask, selectRow, addAction, setBoundary, finish, clearTask, rowByKey, renderRows, buildAnnotation,
    exportVerified, exportSegmentsCsv, exportDecisionsCsv, loadAnnotations, markDirty, seek, timeAt, pct };

  init().catch((err) => fatal('Could not start the interface: ' + err.message));
})();
