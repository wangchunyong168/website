// 四代日历：本地优先（localStorage），配置后端后通过「同步密钥」多设备同步。
(function () {
  'use strict';

  var API = (window.G4CAL_API || '').replace(/\/$/, '');
  var STORE_KEY = 'g4cal:v1';
  var BATCH = 100; // 与后端单次 changes 上限一致

  var QUADS = {
    1: { name: 'Ⅰ 紧急 · 重要', short: 'Ⅰ 紧急重要', hint: '危机与截止日期：处理好，别让它们变多', cls: 'q1' },
    2: { name: 'Ⅱ 不紧急 · 重要', short: 'Ⅱ 重要', hint: '规划、关系、成长：大石头，先放进日程', cls: 'q2' },
    3: { name: 'Ⅲ 紧急 · 不重要', short: 'Ⅲ 紧急', hint: '打断与他人的优先级：能授权就授权', cls: 'q3' },
    4: { name: 'Ⅳ 不紧急 · 不重要', short: 'Ⅳ 琐事', hint: '消磨时间：有意识地少做', cls: 'q4' }
  };
  var DAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  var ROLE_COLORS = ['#2563eb', '#db2777', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#65a30d'];

  // ---------- 工具 ----------
  function h(tag, props, kids) {
    var el = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    [].concat(kids || []).forEach(function (c) {
      if (c == null || c === false) return;
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }
  function $(id) { return document.getElementById(id); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function fmt(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parse(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDays(s, n) { var d = parse(s); d.setDate(d.getDate() + n); return fmt(d); }
  function weekStart(s) { var d = parse(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return fmt(d); }
  function rand(bytes) {
    var a = new Uint8Array(bytes);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return a;
  }
  function hex(a) { return Array.prototype.map.call(a, function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join(''); }
  function b64url(a) { return btoa(String.fromCharCode.apply(null, a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function newId() { return hex(rand(8)); }

  // ---------- 数据 ----------
  var state = load();
  var view = 'week';
  var cur = weekStart(fmt(new Date()));
  var syncing = false, syncTimer = null, syncMsg = '';

  function load() {
    try {
      var s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && s.items) return s;
    } catch (e) { /* 隐私模式等：退化为内存 */ }
    return { items: {}, dirty: {}, cursor: 0, syncKey: '', invite: '', token: '', email: '', hasPassword: false, seeded: false };
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }
  function list(type) {
    return Object.keys(state.items).map(function (k) { return state.items[k]; })
      .filter(function (i) { return i.type === type && !i.deleted; });
  }
  function roles() { return list('role').sort(function (a, b) { return a.order - b.order; }); }
  function weekTasks(w) { return list('task').filter(function (t) { return t.week === w; }); }
  function roleOf(id) { return state.items[id] && !state.items[id].deleted ? state.items[id] : null; }

  function put(it) {
    var old = state.items[it.id];
    it.updatedAt = Math.max(Date.now(), old ? old.updatedAt + 1 : 0);
    state.items[it.id] = it;
    state.dirty[it.id] = it.updatedAt;
    save(); render(); queueSync();
  }
  function remove(it) {
    put({ id: it.id, type: it.type, deleted: true });
  }
  function addTask(p) {
    put({ id: newId(), type: 'task', title: p.title, q: p.q || 2, role: p.role || '', week: p.week || cur, date: p.date || '', done: false, rock: !!p.rock });
  }
  function addRole(name) {
    var rs = roles();
    put({ id: newId(), type: 'role', name: name, color: ROLE_COLORS[rs.length % ROLE_COLORS.length], order: rs.length ? rs[rs.length - 1].order + 1 : 0 });
  }
  function seed() {
    if (state.seeded) return;
    state.seeded = true;
    ['个人成长', '家人', '工作'].forEach(function (n, i) {
      var id = newId(), t = Date.now() + i;
      state.items[id] = { id: id, type: 'role', name: n, color: ROLE_COLORS[i], order: i, updatedAt: t };
      state.dirty[id] = t;
    });
    save();
  }

  // ---------- 渲染：通用部件 ----------
  function taskEl(t) {
    var r = roleOf(t.role);
    var el = h('div', { class: 'task ' + QUADS[t.q].cls + (t.done ? ' done' : ''), draggable: true }, [
      h('input', { type: 'checkbox', checked: t.done, 'aria-label': '完成', onchange: function (e) { var c = Object.assign({}, t); c.done = e.target.checked; put(c); } }),
      r ? h('span', { class: 'rdot', style: 'background:' + r.color, title: r.name }) : null,
      h('span', { class: 't', text: t.title, title: '点击编辑', onclick: function () { openTask(t); } }),
      t.rock ? h('span', { class: 'tag', text: '🪨' }) : null
    ]);
    el.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', t.id); e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging'); });
    el.addEventListener('dragend', function () { el.classList.remove('dragging'); });
    return el;
  }
  function dropZone(el, onDrop) {
    el.addEventListener('dragover', function (e) { e.preventDefault(); el.classList.add('drop-over'); });
    el.addEventListener('dragleave', function (e) { if (!el.contains(e.relatedTarget)) el.classList.remove('drop-over'); });
    el.addEventListener('drop', function (e) {
      e.preventDefault(); el.classList.remove('drop-over');
      var t = state.items[e.dataTransfer.getData('text/plain')];
      if (t && t.type === 'task' && !t.deleted) onDrop(Object.assign({}, t));
    });
  }
  function addRow(placeholder, onAdd, withQuad) {
    var input = h('input', { type: 'text', maxLength: 200, placeholder: placeholder, 'aria-label': placeholder });
    var sel = withQuad ? h('select', { 'aria-label': '象限' }, [1, 2, 3, 4].map(function (q) { return h('option', { value: q, text: QUADS[q].short, title: QUADS[q].name, selected: q === 2 }); })) : null;
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing) return;
      var v = input.value.trim();
      if (v) { onAdd(v, sel ? +sel.value : 2); }
    });
    return h('div', { class: 'add-row' }, [input, sel]);
  }
  function roleDefault() { var rs = roles(); return rs.length ? rs[0].id : ''; }

  // ---------- 本周视图 ----------
  function renderWeek(app) {
    var today = fmt(new Date());
    var tasks = weekTasks(cur);

    // 上周未完成提示
    var prev = addDays(cur, -7);
    var left = weekTasks(prev).filter(function (t) { return !t.done; });
    if (left.length && cur >= weekStart(today)) {
      app.appendChild(h('div', { class: 'banner' }, [
        h('span', { text: '上周还有 ' + left.length + ' 项未完成。' }),
        h('button', { class: 'btn-ghost', type: 'button', text: '移到本周', onclick: carryOver })
      ]));
    }

    var rocksPanel = h('aside', { class: 'panel' }, [
      h('h2', { text: '角色与大石头' }),
      h('p', { class: 'hint', text: '先想每个角色这周最重要的 1–2 件事，再把它们拖到具体某天。' })
    ]);
    roles().forEach(function (r) {
      var rocks = tasks.filter(function (t) { return t.rock && t.role === r.id; });
      rocksPanel.appendChild(h('div', { class: 'role-block' }, [
        h('div', { class: 'role-head' }, [
          h('span', { class: 'dot', style: 'background:' + r.color }),
          h('span', { class: 'name', text: r.name, title: '点击重命名', onclick: function () {
            var n = prompt('角色名称', r.name);
            if (n && n.trim()) { var c = Object.assign({}, r); c.name = n.trim().slice(0, 40); put(c); }
          } }),
          h('button', { class: 'mini', type: 'button', title: '删除角色', text: '✕', onclick: function () {
            if (confirm('删除角色「' + r.name + '」？已有任务会保留，但不再归属该角色。')) remove(r);
          } })
        ]),
        h('div', { class: 'task-list' }, rocks.map(taskEl)),
        addRow('+ 大石头', function (title) { addTask({ title: title, q: 2, role: r.id, rock: true }); })
      ]));
    });
    rocksPanel.appendChild(h('div', { class: 'add-row new-role' }, [
      h('input', { type: 'text', maxLength: 40, placeholder: '+ 新角色（如：伴侣、学习者）', onkeydown: function (e) {
        if (e.key === 'Enter' && !e.isComposing && e.target.value.trim()) addRole(e.target.value.trim());
      } })
    ]));

    var days = h('section', { class: 'days' });
    for (var i = 0; i < 7; i++) {
      (function (date, i) {
        var dayTasks = tasks.filter(function (t) { return t.date === date; });
        var col = h('div', { class: 'day' + (date === today ? ' today' : '') + (i > 4 ? ' weekend' : '') }, [
          h('div', { class: 'day-head' }, [h('span', { text: DAY_NAMES[i] }), h('small', { text: date.slice(5).replace('-', '/') })]),
          h('div', { class: 'task-list' }, dayTasks.map(taskEl)),
          addRow('+ 任务', function (title, q) { addTask({ title: title, q: q, role: roleDefault(), date: date }); }, true)
        ]);
        dropZone(col, function (t) { t.date = date; put(t); });
        days.appendChild(col);
      })(addDays(cur, i), i);
    }
    app.appendChild(h('div', { class: 'week-layout' }, [rocksPanel, days]));
  }

  function carryOver() {
    var prev = addDays(cur, -7);
    weekTasks(prev).filter(function (t) { return !t.done; }).forEach(function (t) {
      var c = Object.assign({}, t); c.week = cur; c.date = ''; put(c);
    });
  }

  // ---------- 四象限视图 ----------
  function renderMatrix(app) {
    var tasks = weekTasks(cur);
    function quad(q) {
      var d = QUADS[q];
      var box = h('div', { class: 'quad ' + d.cls }, [
        h('h3', { text: d.name }),
        h('p', { class: 'hint', text: d.hint }),
        h('div', { class: 'task-list' }, tasks.filter(function (t) { return t.q === q; }).map(taskEl)),
        addRow('+ 添加', function (title) { addTask({ title: title, q: q, role: roleDefault() }); })
      ]);
      dropZone(box, function (t) { t.q = q; put(t); });
      return box;
    }
    app.appendChild(h('div', { class: 'matrix-wrap' }, [
      h('span'), h('div', { class: 'axis', text: '紧急' }), h('div', { class: 'axis', text: '不紧急' }),
      h('div', { class: 'axis v', text: '重要' }), quad(1), quad(2),
      h('div', { class: 'axis v', text: '不重要' }), quad(3), quad(4)
    ]));
  }

  // ---------- 周复盘 ----------
  function renderReview(app) {
    var tasks = weekTasks(cur);
    var total = tasks.length;
    var done = tasks.filter(function (t) { return t.done; }).length;
    var rocks = tasks.filter(function (t) { return t.rock; });
    var rocksDone = rocks.filter(function (t) { return t.done; }).length;
    var by = { 1: [0, 0], 2: [0, 0], 3: [0, 0], 4: [0, 0] }; // [总数, 完成]
    tasks.forEach(function (t) { by[t.q][0]++; if (t.done) by[t.q][1]++; });
    var q2 = total ? Math.round(by[2][0] / total * 100) : 0;
    var q34 = total ? Math.round((by[3][0] + by[4][0]) / total * 100) : 0;

    function stat(n, label) { return h('div', { class: 'stat' }, [h('b', { text: n }), h('span', { text: label })]); }
    app.appendChild(h('div', { class: 'stats' }, [
      stat(done + ' / ' + total, '任务完成'),
      stat(rocks.length ? rocksDone + ' / ' + rocks.length : '—', '大石头完成'),
      stat(total ? q2 + '%' : '—', '第Ⅱ象限占比'),
      stat(total ? q34 + '%' : '—', '第Ⅲ、Ⅳ象限占比')
    ]));

    var bar = h('div', { class: 'bar' });
    var legend = h('div', { class: 'legend' });
    [1, 2, 3, 4].forEach(function (q) {
      var n = by[q][0];
      if (n) bar.appendChild(h('i', { class: QUADS[q].cls, style: 'width:' + (n / total * 100) + '%', title: QUADS[q].name + '：' + n }));
      legend.appendChild(h('span', { class: QUADS[q].cls }, [h('span', { class: 'sw' }), QUADS[q].name + '　' + by[q][1] + '/' + n + ' 完成']));
    });
    app.appendChild(h('div', { class: 'panel' }, [
      h('h2', { text: '时间投向' }),
      h('p', { class: 'hint', text: '按任务数量统计。第四代时间管理的关键，是把Ⅲ、Ⅳ象限的时间匀给Ⅱ象限。' }),
      total ? [bar, legend] : h('p', { class: 'hint', text: '这一周还没有任务。' })
    ].flat()));

    var note = state.items['note-' + cur];
    var area = h('textarea', { class: 'review-note', maxLength: 5000, placeholder: '这周哪块大石头最有价值？哪些Ⅲ、Ⅳ象限的事可以砍掉或授权？下周要先放进日程的是什么？' });
    area.value = note && !note.deleted ? note.text : '';
    var timer;
    area.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        // 不触发整页重绘，避免输入时失去焦点
        var it = { id: 'note-' + cur, type: 'note', week: cur, text: area.value };
        var old = state.items[it.id];
        it.updatedAt = Math.max(Date.now(), old ? old.updatedAt + 1 : 0);
        state.items[it.id] = it; state.dirty[it.id] = it.updatedAt; save(); queueSync();
      }, 600);
    });
    app.appendChild(h('div', { class: 'panel' }, [h('h2', { text: '本周复盘笔记' }), area]));
  }

  // ---------- 主渲染 ----------
  function render() {
    var app = $('app');
    var focused = document.activeElement;
    var keep = focused && focused.tagName === 'TEXTAREA' && app.contains(focused);
    if (keep) return; // 正在写复盘笔记时不重绘
    app.textContent = '';
    if (view === 'week') renderWeek(app);
    else if (view === 'matrix') renderMatrix(app);
    else renderReview(app);

    $('week-label').textContent = cur + ' ~ ' + addDays(cur, 6);
    Array.prototype.forEach.call(document.querySelectorAll('.cal-toolbar .tab'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-view') === view);
    });
    renderSyncStatus();
  }

  // ---------- 任务对话框 ----------
  var editing = null;
  function openTask(t) {
    editing = t;
    $('f-title').value = t.title;
    $('f-q').value = t.q;
    var sel = $('f-role');
    sel.textContent = '';
    sel.appendChild(h('option', { value: '', text: '（无）' }));
    roles().forEach(function (r) { sel.appendChild(h('option', { value: r.id, text: r.name })); });
    sel.value = roleOf(t.role) ? t.role : '';
    $('f-date').value = t.date || '';
    $('f-rock').checked = t.rock;
    $('f-done').checked = t.done;
    $('task-dialog').showModal();
  }
  $('task-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var title = $('f-title').value.trim();
    if (!title || !editing) return;
    var c = Object.assign({}, editing);
    c.title = title; c.q = +$('f-q').value; c.role = $('f-role').value;
    c.date = $('f-date').value; c.rock = $('f-rock').checked; c.done = $('f-done').checked;
    if (c.date) c.week = weekStart(c.date);
    $('task-dialog').close();
    put(c);
  });
  $('f-cancel').addEventListener('click', function () { $('task-dialog').close(); });
  $('f-delete').addEventListener('click', function () {
    if (editing && confirm('删除这个任务？')) { $('task-dialog').close(); remove(editing); }
  });

  // ---------- 同步 ----------
  function canSync() { return !!(state.token || state.syncKey); }
  function renderSyncStatus() {
    var btn = $('sync-btn');
    btn.className = 'sync-btn';
    var s = '本地模式';
    if (API && canSync()) {
      var pending = Object.keys(state.dirty).length;
      if (syncing) s = '同步中…';
      else if (syncMsg.indexOf('失败') >= 0) { s = syncMsg; btn.classList.add('err'); }
      else { s = '☁ ' + (state.email ? state.email + ' · ' : '') + (pending ? '待同步 ' + pending : syncMsg || '已启用'); btn.classList.add('ok'); }
    } else if (API) { s = '登录 / 注册'; btn.classList.add('login'); }
    $('sync-status').textContent = s;
  }
  function queueSync(delay) {
    if (!API || !canSync()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, delay == null ? 1500 : delay);
  }
  function sync() {
    if (!API || !canSync() || syncing) return Promise.resolve();
    syncing = true; renderSyncStatus();
    var ids = Object.keys(state.dirty).slice(0, BATCH);
    var sent = {};
    var changes = ids.map(function (id) { sent[id] = state.items[id].updatedAt; return state.items[id]; });
    var headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (state.token || state.syncKey) };
    if (!state.token && state.invite) headers['X-Invite-Code'] = state.invite;
    return fetch(API + '/sync', { method: 'POST', headers: headers, body: JSON.stringify({ since: state.cursor, changes: changes }) })
      .then(function (r) {
        if (r.status === 401) {
          if (state.token) { state.token = ''; state.email = ''; save(); throw new Error('登录已失效，请重新登录（可能已在其他设备修改了密码）'); }
          throw new Error('同步密钥无效');
        }
        if (r.status === 403) throw new Error('需要有效的邀请码');
        if (!r.ok) throw new Error('服务器错误 ' + r.status);
        return r.json();
      })
      .then(function (res) {
        ids.forEach(function (id) { if (state.items[id] && state.items[id].updatedAt === sent[id]) delete state.dirty[id]; });
        (res.items || []).forEach(function (it) {
          var mine = state.items[it.id];
          if (!mine || it.updatedAt > mine.updatedAt) { state.items[it.id] = it; delete state.dirty[it.id]; }
        });
        state.cursor = res.cursor || state.cursor;
        var d = new Date();
        syncMsg = '已同步 ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
        save();
      })
      .catch(function (e) { syncMsg = '同步失败：' + e.message; })
      .then(function () {
        syncing = false; render();
        if (Object.keys(state.dirty).length && syncMsg.indexOf('失败') < 0) queueSync(0);
      });
  }

  function markAllDirty() {
    Object.keys(state.items).forEach(function (id) { state.dirty[id] = state.items[id].updatedAt; });
    state.cursor = 0;
  }
  function postJson(path, body) {
    return fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, json: j }; }); });
  }

  var lastEmail = '';
  function onAuthed(j) {
    state.token = j.token; state.email = j.email; state.hasPassword = !!j.hasPassword; state.syncKey = '';
    markAllDirty(); save(); openSync(); sync();
  }
  function waitText(sec) { return sec >= 60 ? Math.ceil(sec / 60) + ' 分钟' : sec + ' 秒'; }

  // 登录弹窗：mode = login（邮箱+密码）| register（注册）| reset（重置/设置密码）| code（验证码登录）
  // preset：已登录用户在应用内设置/修改密码时，邮箱固定为当前账号
  var TITLES = { login: '登录', register: '注册', reset: '重置密码', code: '验证码登录' };
  function loginView(body, mode, preset) {
    var needCode = mode !== 'login';
    var needPw = mode === 'register' || mode === 'reset';
    var email = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', maxLength: 254, value: preset || lastEmail, readOnly: !!preset });
    var pw = h('input', { type: 'password', placeholder: needPw ? '新密码（至少 8 位）' : '密码', autocomplete: needPw ? 'new-password' : 'current-password', maxLength: 128 });
    var code = h('input', { type: 'text', inputMode: 'numeric', maxLength: 6, placeholder: '6 位验证码', autocomplete: 'one-time-code' });
    var msg = h('p', { class: 'warn' });
    var sent = false;
    var finalText = { login: '登录', register: '注册并登录', reset: preset ? '保存密码' : '重置密码并登录', code: '登录' }[mode];
    var submitBtn = h('button', { class: 'btn', type: 'submit', text: needCode ? '发送验证码' : '登录' });

    var codeBox = h('div', { hidden: true }, [
      h('label', { text: '验证码' }, [code]),
      needPw ? h('label', { text: '设置密码' }, [pw]) : null,
      h('p', { class: 'hint' }, [h('button', { class: 'linkbtn', type: 'button', text: '没收到？重新发送', onclick: function () { sendCode(); } })])
    ]);

    function busy(b) { submitBtn.disabled = b; }
    function netError() { msg.textContent = '网络错误，请稍后重试'; }

    function sendCode() {
      msg.textContent = '';
      busy(true);
      postJson('/auth/request', { email: email.value.trim() }).then(function (r) {
        if (r.status === 200) {
          sent = true; codeBox.hidden = false; submitBtn.textContent = finalText; code.focus();
          msg.textContent = '验证码已发送到邮箱，10 分钟内有效。没收到请查看垃圾邮件。';
        } else if (r.status === 400) msg.textContent = '邮箱格式不正确';
        else if (r.status === 429) msg.textContent = '发送太频繁，请 ' + waitText(r.json.retryAfter || 60) + '后再试';
        else if (r.status === 503) msg.textContent = '服务端尚未配置邮件登录';
        else msg.textContent = '邮件发送失败，请稍后重试';
      }).catch(netError).then(function () { busy(false); });
    }

    function verify() {
      var c = code.value.trim();
      if (!/^\d{6}$/.test(c)) { msg.textContent = '请输入 6 位验证码'; return; }
      if (needPw && (pw.value.length < 8 || pw.value.length > 128)) { msg.textContent = '密码需要 8 到 128 位'; return; }
      msg.textContent = '';
      busy(true);
      var payload = { email: email.value.trim(), code: c };
      if (needPw) payload.password = pw.value;
      postJson('/auth/verify', payload).then(function (r) {
        if (r.status === 200) return onAuthed(r.json);
        if (r.status === 429) msg.textContent = '尝试次数过多，请重新获取验证码';
        else if (r.status === 400) msg.textContent = '密码需要 8 到 128 位';
        else msg.textContent = '验证码错误或已过期';
      }).catch(netError).then(function () { busy(false); });
    }

    function passwordLogin() {
      if (!pw.value) { msg.textContent = '请输入密码'; return; }
      msg.textContent = '';
      busy(true);
      postJson('/auth/login', { email: email.value.trim(), password: pw.value }).then(function (r) {
        if (r.status === 200) return onAuthed(r.json);
        if (r.status === 429) msg.textContent = '尝试次数过多，请 ' + waitText(r.json.retryAfter || 900) + '后再试，或用下方的验证码登录';
        else if (r.status === 400) msg.textContent = '邮箱格式不正确';
        else msg.textContent = '邮箱或密码错误';
      }).catch(netError).then(function () { busy(false); });
    }

    var form = h('form', { noValidate: true, onsubmit: function (e) {
      e.preventDefault();
      lastEmail = email.value.trim();
      if (!lastEmail) { msg.textContent = '请输入邮箱'; return; }
      if (mode === 'login') passwordLogin();
      else if (!sent) sendCode();
      else verify();
    } }, [
      h('label', { text: '邮箱' }, [email]),
      mode === 'login' ? h('label', { text: '密码' }, [pw]) : null,
      codeBox,
      h('div', { class: 'actions' }, [submitBtn])
    ]);

    function go(m, p) { return function () { lastEmail = email.value.trim() || lastEmail; openSync(m, p); }; }
    function link(text, fn) { return h('button', { class: 'linkbtn', type: 'button', text: text, onclick: fn }); }

    var intro = {
      login: '登录后数据保存到云端，可在多台设备使用。本机已有的数据会一并同步到账号。',
      register: '用邮箱注册：我们会发送验证码确认邮箱，然后设置登录密码。',
      reset: preset ? '我们会向 ' + preset + ' 发送验证码，验证后设置新密码。设置后，其他设备上的登录会失效，需要重新登录。'
        : '输入注册邮箱，验证后设置新密码。重置后，其他设备上的登录会失效。',
      code: '不想输密码时，可以用邮箱验证码登录。'
    }[mode];

    body.appendChild(h('h2', { text: preset ? '设置密码' : TITLES[mode] }));
    if (!preset && (mode === 'login' || mode === 'register')) {
      body.appendChild(h('div', { class: 'seg' }, [
        h('button', { type: 'button', class: mode === 'login' ? 'on' : '', text: '登录', onclick: go('login') }),
        h('button', { type: 'button', class: mode === 'register' ? 'on' : '', text: '注册', onclick: go('register') })
      ]));
    }
    body.appendChild(h('p', { text: intro }));
    body.appendChild(form);
    body.appendChild(msg);
    if (preset) body.appendChild(h('div', { class: 'links-row' }, [link('取消', function () { openSync(); })]));
    else if (mode === 'login') body.appendChild(h('div', { class: 'links-row' }, [link('忘记密码？', go('reset')), link('用验证码登录', go('code'))]));
    else if (mode === 'reset' || mode === 'code') body.appendChild(h('div', { class: 'links-row' }, [link('← 返回登录', go('login'))]));

    if (!preset) {
      var keyBox = h('div');
      body.appendChild(h('details', {}, [h('summary', { text: '高级：不用邮箱，使用同步密钥' }), keyBox]));
      keyView(keyBox, true);
    }
  }

  // 同步密钥（无账号模式）；compact=true 表示嵌在登录视图的折叠区里
  function keyView(body, compact) {
    if (!state.syncKey) {
      var inv = h('input', { type: 'text', placeholder: '邀请码（如果后端要求）', value: state.invite || '' });
      var paste = h('input', { type: 'text', placeholder: '粘贴已有的同步密钥' });
      body.appendChild(h('p', { text: '无需注册：同步密钥就是账号，丢失无法找回。在新设备粘贴同一个密钥即可看到相同数据。' }));
      body.appendChild(h('label', { text: '邀请码（可选）' }, [inv]));
      body.appendChild(h('div', { class: 'actions' }, [
        h('button', { class: 'btn-ghost', type: 'button', text: '在本设备生成新密钥', onclick: function () {
          state.syncKey = hex(rand(16)) + '.' + b64url(rand(32)); state.invite = inv.value.trim();
          markAllDirty(); save(); openSync(); sync();
        } })
      ]));
      body.appendChild(h('label', { text: '已有密钥？' }, [paste]));
      body.appendChild(h('div', { class: 'actions' }, [
        h('button', { class: 'btn-ghost', type: 'button', text: '使用此密钥', onclick: function () {
          var k = paste.value.trim();
          if (!/^[a-f0-9]{32}\.[A-Za-z0-9_-]{32,64}$/.test(k)) { alert('密钥格式不正确'); return; }
          state.syncKey = k; state.invite = inv.value.trim(); markAllDirty(); save(); openSync(); sync();
        } })
      ]));
      return;
    }
    if (!compact) body.appendChild(h('h2', { text: '云同步已启用（同步密钥）' }));
    body.appendChild(h('p', { class: 'warn', text: '请保存好这个密钥：它无法找回，拿到它的人可以读写你的数据。' }));
    body.appendChild(h('input', { class: 'keybox', readOnly: true, value: state.syncKey, onfocus: function (e) { e.target.select(); } }));
    body.appendChild(h('div', { class: 'actions' }, [
      h('button', { class: 'btn-ghost', type: 'button', text: '复制密钥', onclick: function () { if (navigator.clipboard) navigator.clipboard.writeText(state.syncKey); } }),
      h('button', { class: 'btn', type: 'button', text: '立即同步', onclick: function () { sync(); } }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn-ghost danger', type: 'button', text: '停用同步（可改用邮箱登录）', onclick: function () {
        if (confirm('停用后本地数据保留，但不再与云端同步。确定？')) { state.syncKey = ''; state.dirty = {}; save(); openSync(); renderSyncStatus(); }
      } })
    ]));
  }

  function accountView(body) {
    body.appendChild(h('h2', { text: '已登录' }));
    body.appendChild(h('p', { text: state.email || '' }));
    if (!state.hasPassword) body.appendChild(h('p', { class: 'warn', text: '你还没有设置密码，目前靠邮箱验证码登录。设置密码后登录更方便，邮件验证码只在忘记密码时才需要。' }));
    else body.appendChild(h('p', { class: 'hint', text: '数据已与云端同步，在其他设备用同一邮箱登录即可看到。' }));
    body.appendChild(h('div', { class: 'actions' }, [
      h('button', { class: 'btn', type: 'button', text: '立即同步', onclick: function () { sync(); } }),
      h('button', { class: 'btn-ghost', type: 'button', text: state.hasPassword ? '修改密码' : '设置密码', onclick: function () { openSync('reset', state.email); } }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn-ghost danger', type: 'button', text: '退出登录', onclick: logout })
    ]));
  }

  // 退出登录会清除本机数据：避免共用电脑上，下一个登录的账号把上一个人的数据同步进自己的云端
  function logout() {
    sync().then(function () {
      var pending = Object.keys(state.dirty).length;
      var tip = pending ? '还有 ' + pending + ' 项改动未能同步到云端，退出后将丢失。仍要退出？' : '退出后会清除本机数据（云端数据保留，重新登录即可恢复）。确定？';
      if (!confirm(tip)) return;
      state = { items: {}, dirty: {}, cursor: 0, syncKey: '', invite: '', token: '', email: '', hasPassword: false, seeded: false };
      syncMsg = '';
      seed(); save(); render(); openSync();
    });
  }

  function openSync(mode, preset) {
    var m = typeof mode === 'string' ? mode : '';
    var body = $('sync-body');
    body.textContent = '';
    if (!API) {
      body.appendChild(h('h2', { text: '云同步' }));
      body.appendChild(h('p', { text: '尚未配置同步后端，数据仅保存在当前浏览器（清除站点数据会丢失）。' }));
      body.appendChild(h('p', { class: 'warn', text: '部署后端并在 js/calendar-config.js 填入地址后即可启用，步骤见仓库 backend/README.md。' }));
    } else if (state.token && !m) accountView(body);
    else if (state.syncKey && !m) keyView(body, false);
    else loginView(body, m || 'login', preset);
    var dlg = $('sync-dialog');
    if (!dlg.open) dlg.showModal();
  }

  $('sync-btn').addEventListener('click', function () { openSync(); });
  $('sync-close').addEventListener('click', function () { $('sync-dialog').close(); });

  // ---------- 事件绑定 ----------
  Array.prototype.forEach.call(document.querySelectorAll('.cal-toolbar .tab'), function (b) {
    b.addEventListener('click', function () { view = b.getAttribute('data-view'); render(); });
  });
  $('prev-week').addEventListener('click', function () { cur = addDays(cur, -7); render(); });
  $('next-week').addEventListener('click', function () { cur = addDays(cur, 7); render(); });
  $('this-week').addEventListener('click', function () { cur = weekStart(fmt(new Date())); render(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) queueSync(0); });
  window.addEventListener('online', function () { queueSync(0); });

  seed();
  render();
  queueSync(0);
})();
