// 加载 data/*.json 并渲染信息流（全部使用 textContent，避免注入外部内容）
(function () {
  var listEl = document.getElementById('list');
  var searchEl = document.getElementById('search');
  var data = {};
  var current = 'github';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function card(href, title, desc, metas) {
    var a = el('a', 'item');
    a.href = href;
    a.appendChild(el('h3', null, title));
    if (desc) a.appendChild(el('p', null, desc));
    var m = el('div', 'meta');
    metas.filter(Boolean).forEach(function (t) { m.appendChild(el('span', null, t)); });
    a.appendChild(m);
    return a;
  }

  function page(i) { return 'items/' + i.slug + '.html'; }

  var renderers = {
    github: function (r) {
      return card(page(r), r.name, r.description, ['⭐ ' + r.stars.toLocaleString(), r.language]);
    },
    news: function (n) {
      return card(page(n), n.title, null, ['▲ ' + n.points, '💬 ' + n.comments]);
    },
    papers: function (p) {
      return card(page(p), p.title, p.summary + '…', [p.authors.join(', '), p.created.slice(0, 10)]);
    }
  };

  function searchText(item) {
    return [item.name, item.title, item.description, item.summary].join(' ').toLowerCase();
  }

  function render() {
    var q = searchEl.value.trim().toLowerCase();
    var items = (data[current] || []).filter(function (i) { return !q || searchText(i).indexOf(q) !== -1; });
    listEl.textContent = '';
    if (!items.length) {
      listEl.appendChild(el('p', 'empty', '没有匹配的内容'));
      return;
    }
    items.forEach(function (i) { listEl.appendChild(renderers[current](i)); });
  }

  function load(name) {
    return fetch('data/' + name + '.json')
      .then(function (r) { return r.json(); })
      .then(function (d) { data[name] = d; })
      .catch(function () { data[name] = []; });
  }

  Promise.all(['github', 'news', 'papers'].map(load)).then(render);

  fetch('data/meta.json').then(function (r) { return r.json(); }).then(function (m) {
    document.getElementById('updated').textContent = ' 最近更新：' + new Date(m.updated).toLocaleString();
  }).catch(function () {});

  document.querySelectorAll('.tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      current = btn.dataset.tab;
      render();
    });
  });
  searchEl.addEventListener('input', render);
})();
