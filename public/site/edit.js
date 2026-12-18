/* The page editor for Money in Order's website, the same one cristianbagrin.com and work.cristianbagrin.com use
   (copied from that repo's site/src/edit.js, colors aside). It loads only at /edit (worker/site.ts adds it there);
   the public pages never load it.
   - Click any text to change it. Enter or clicking away keeps the change; Esc undoes it.
   - Point at anything and a small "Remove" button appears: for the text, and for the block around it (an item, a
     picture, a whole section). A removed thing stays visible here, faded, so it can be put back.
   - Save sends every change at once. Only Chris gets here: his account page opens the editor with a one-time link,
     which gives this site a session in a cookie no script can read. To anyone else /edit is the 404 page.
     Undo last save puts back the words before it. Done ends the session.
   Saved changes are live within a minute.
   Words are edited in place, keeping their links and bold. */
(function () {
  'use strict';
  var root = document.documentElement, PRE = '/edit';
  var conf = null, rich = true, raw = {}, start = {}, changed = {}, editing = null, savedGone = {};

  var css = '' +
    '[data-edit] [data-k]{cursor:text;border-radius:.2em;outline:1px dashed rgb(29 88 168/.45);outline-offset:2px}' +
    '[data-edit] [data-k]:hover{background:rgb(29 88 168/.08)}' +
    '[data-edit] .now-editing{outline:2px solid #1d58a8!important;background:#fff;color:#15242c;white-space:pre-wrap}' +
    '[data-edit] .was-edited{outline:2px solid #e0b400}' +
    '[data-edit] [data-gone]{opacity:.32;outline:2px dashed #c0392b!important;outline-offset:3px}' +
    '.edit-hover{outline:2px solid #c0392b!important;outline-offset:3px}' +
    '.edit-tool{position:absolute;z-index:60;display:flex;gap:.3rem;font:600 .78rem/1 system-ui,sans-serif}' +
    '.edit-tool button{padding:.42rem .6rem;border:0;border-radius:.4rem;background:#c0392b;color:#fff;cursor:pointer;white-space:nowrap;box-shadow:0 .3rem .8rem -.2rem rgb(0 0 0/.35)}' +
    '.edit-tool button.back{background:#1a6e4b}' +
    '.edit-bar{position:fixed;left:50%;bottom:1rem;z-index:61;transform:translateX(-50%);display:flex;flex-wrap:wrap;align-items:center;gap:.6rem 1rem;' +
    'width:min(50rem,calc(100% - 2rem));padding:.75rem .8rem .75rem 1.1rem;border-radius:.9rem;background:#15242c;color:#f6f6f3;' +
    'font:500 .92rem/1.35 system-ui,sans-serif;box-shadow:0 1rem 2rem -.6rem rgb(0 0 0/.4)}' +
    '.edit-bar .msg{flex:1 1 16rem}' +
    '.edit-bar button,.edit-bar select{font:600 .92rem/1 system-ui,sans-serif;padding:.65rem .95rem;border-radius:.55rem;border:0;cursor:pointer}' +
    '.edit-bar .save{background:#fff;color:#15242c}.edit-bar .save:disabled{opacity:.45;cursor:default}' +
    '.edit-bar [hidden]{display:none!important}' +
    '.edit-bar .undo-all,.edit-bar .undo-save,.edit-bar .out,.edit-bar select{background:transparent;color:#f6f6f3;box-shadow:inset 0 0 0 1px rgb(255 255 255/.4)}' +
    '.edit-bar select option{color:#15242c}';
  var style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);

  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function marks(s) {
    var o = esc(s).replace(/([A-Za-z])'(?=[A-Za-z])/g, '$1\u2019').replace(/&lt;u&gt;(.*?)&lt;\/u&gt;/g, '<span class="ul">$1</span>').replace(/&lt;b&gt;(.*?)&lt;\/b&gt;/g, '<b>$1</b>');
    return o.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  }
  function render(s) { return rich ? s : marks(s); }
  function all(sel) { return [].slice.call(document.querySelectorAll(sel)); }
  function byKey(k) { return all('[data-k="' + k + '"]'); }

  // ---------- the bar at the bottom ----------
  var bar = document.createElement('div');
  bar.className = 'edit-bar';
  bar.innerHTML = '<span class="msg">Click any text to change it. Point at anything to remove it.</span>' +
    '<select class="pages" aria-label="Page to edit" hidden></select>' +
    '<button type="button" class="undo-save" hidden>Undo last save</button><button type="button" class="out">Done</button>' +
    '<button type="button" class="undo-all" hidden>Undo all</button><button type="button" class="save" disabled>Save</button>';
  document.body.appendChild(bar);
  var msg = bar.querySelector('.msg'), save = bar.querySelector('.save'), undoAll = bar.querySelector('.undo-all'), pages = bar.querySelector('.pages');
  var undoSave = bar.querySelector('.undo-save'), out = bar.querySelector('.out');
  function post(path, data) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data || {}) });
  }
  function gone() { msg.textContent = 'Editing ended. Open it again from your account page.'; save.disabled = true; }
  fetch('/api/edit/me', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }, function () { return null; })
    .then(function (me) { if (me) undoSave.hidden = !me.saves; else gone(); });
  out.addEventListener('click', function () {
    if (Object.keys(changed).length) { msg.textContent = 'Save or Undo all first.'; return; }
    post('/api/edit/logout').then(function () { location.href = location.pathname.slice(PRE.length) || '/'; });
  });
  undoSave.addEventListener('click', function () {
    undoSave.disabled = true;
    post('/api/edit/undo').then(function (r) { undoSave.disabled = false; if (r.ok) location.reload(); else msg.textContent = 'Couldn’t undo. Try again.'; },
      function () { undoSave.disabled = false; msg.textContent = 'No connection. Try again.'; });
  });
  function count() {
    var n = Object.keys(changed).length;
    save.disabled = !n; undoAll.hidden = !n;
    save.textContent = n ? 'Save ' + n + (n === 1 ? ' change' : ' changes') : 'Save';
    if (n) msg.textContent = 'Not saved yet.';
  }

  // ---------- changing words ----------
  function begin(node) {
    if (editing === node) return;
    if (editing) finish(editing, true);
    hideTool();
    var k = node.dataset.k;
    editing = node;
    if (rich) node.contentEditable = 'true';
    else {
      node.textContent = raw[k];
      try { node.contentEditable = 'plaintext-only'; } catch (e) { node.contentEditable = 'true'; }
      if (node.contentEditable !== 'plaintext-only') node.contentEditable = 'true';
    }
    node.classList.add('now-editing');
    node.focus();
    var r = document.createRange(); r.selectNodeContents(node); r.collapse(false);
    var sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    msg.textContent = rich ? 'Enter keeps it, Esc undoes it.' : 'Enter keeps it, Esc undoes it. [words](link) makes a link, <u>words</u> underlines.';
  }
  function finish(node, keep) {
    var k = node.dataset.k, v;
    if (rich) v = node.innerHTML.replace(/<br\s*\/?>\s*$/i, '').trim();
    else v = node.innerText.replace(/\s+\n/g, '\n').replace(/\n+/g, ' ').trim();
    if (keep && v && v !== raw[k]) {
      if (rich) v = v.replace(/&nbsp;/g, ' ');
      raw[k] = v;
      if (v === start[k]) delete changed[k]; else changed[k] = v;
    }
    node.contentEditable = 'false';
    node.removeAttribute('contenteditable');
    node.classList.remove('now-editing');
    byKey(k).forEach(function (n) { n.innerHTML = render(raw[k]); n.classList.toggle('was-edited', k in changed); });
    editing = null;
    count();
  }

  // ---------- removing things ----------
  var tool = document.createElement('div');
  tool.className = 'edit-tool'; tool.hidden = true;
  document.body.appendChild(tool);
  var target = null, hideTimer = 0;
  function kind(el) {
    if (el.hasAttribute('data-k') && !el.hasAttribute('data-r')) return 'text';
    var t = el.tagName.toLowerCase();
    return { section: 'section', figure: 'picture', li: 'item', blockquote: 'quote', header: 'bar', nav: 'links', footer: 'line' }[t] || 'block';
  }
  function keyOf(el) { return el.getAttribute('data-r') || el.getAttribute('data-k'); }
  function setGone(el, on) {
    var k = keyOf(el);
    all('[data-r="' + k + '"],[data-k="' + k + '"]').forEach(function (n) { n.toggleAttribute('data-gone', on); });
    if (!!savedGone[k] === on) delete changed['-' + k]; else changed['-' + k] = on ? true : null;
    count();
  }
  function showTool(el) {
    clearTimeout(hideTimer);
    if (target) target.classList.remove('edit-hover');
    target = el;
    tool.innerHTML = '';
    var list = [], n = el;
    while (n && list.length < 3) { if (n.matches && n.matches('[data-k],[data-r]')) list.push(n); n = n.parentElement; }
    list.forEach(function (x) {
      var b = document.createElement('button'), gone = x.hasAttribute('data-gone');
      b.type = 'button';
      b.textContent = gone ? 'Put back' : 'Remove ' + kind(x);
      if (gone) b.className = 'back';
      b.addEventListener('mouseenter', function () { all('.edit-hover').forEach(function (h) { h.classList.remove('edit-hover'); }); x.classList.add('edit-hover'); });
      b.addEventListener('mouseleave', function () { x.classList.remove('edit-hover'); });
      b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); x.classList.remove('edit-hover'); setGone(x, !gone); showTool(el); });
      tool.appendChild(b);
      if (gone) list.length = list.indexOf(x) + 1; // nothing inside a removed thing needs its own button
    });
    var r = el.getBoundingClientRect();
    tool.hidden = false;
    tool.style.top = Math.max(0, r.top + scrollY - tool.offsetHeight - 4) + 'px';
    tool.style.left = Math.max(4, Math.min(r.right + scrollX - tool.offsetWidth, document.documentElement.clientWidth - tool.offsetWidth - 4)) + 'px';
  }
  function hideTool() { tool.hidden = true; target = null; all('.edit-hover').forEach(function (h) { h.classList.remove('edit-hover'); }); }
  document.addEventListener('mouseover', function (e) {
    if (!conf || editing) return;
    if (tool.contains(e.target)) { clearTimeout(hideTimer); return; }
    if (bar.contains(e.target)) return;
    var el = e.target.closest('[data-k],[data-r]');
    if (el && el !== target) showTool(el);
    else if (!el) { clearTimeout(hideTimer); hideTimer = setTimeout(hideTool, 700); }
  });

  // ---------- loading ----------
  fetch('/copy.json').then(function (r) { return r.json(); }).then(function (c) {
    conf = c; rich = c.mode !== 'marks';
    return fetch('/api/copy', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (over) {
      Object.keys(over).forEach(function (k) { if (k.charAt(0) === '-' && over[k]) savedGone[k.slice(1)] = true; });
      all('[data-k]').forEach(function (node) {
        var k = node.dataset.k;
        if (!(k in raw)) raw[k] = rich ? node.innerHTML : (k in over ? over[k] : c.texts[k]);
        start[k] = raw[k];
        node.tabIndex = 0;
        node.addEventListener('keydown', function (e) {
          if (editing !== node) { if (e.key === 'Enter' && e.target === node) { e.preventDefault(); begin(node); } return; }
          if (e.key === 'Enter') { e.preventDefault(); node.blur(); }
          if (e.key === 'Escape') { e.preventDefault(); finish(node, false); }
        });
        node.addEventListener('blur', function () { if (editing === node) finish(node, true); });
        node.addEventListener('paste', function (e) {
          if (editing !== node || !rich) return;
          e.preventDefault();
          document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text/plain').replace(/\s*\n\s*/g, ' '));
        });
      });
      root.classList.add('editing');
      if (c.pages && c.pages.length > 1) {
        var here = location.pathname.slice(PRE.length) || '/', zh = /[?&]zh\b/.test(location.search);
        c.pages.forEach(function (p) {
          var o = document.createElement('option'); o.value = p[1]; o.textContent = p[0];
          var path = p[1].split('?')[0], wantZh = p[1].indexOf('?zh') > -1;
          if (path === here && wantZh === zh) o.selected = true;
          pages.appendChild(o);
        });
        pages.hidden = false;
        pages.addEventListener('change', function () { location.href = PRE + pages.value; });
      }
    });
  }).catch(function () { msg.textContent = 'Could not load the page’s words. Reload the page.'; });

  // in edit mode a click on text edits it instead of following a link
  document.addEventListener('click', function (e) {
    if (!conf || bar.contains(e.target) || tool.contains(e.target)) return;
    if (e.target.closest('a,button,[role=button]')) e.preventDefault();
    var node = e.target.closest('[data-k]');
    if (node && editing !== node) begin(node);
  }, true);

  undoAll.addEventListener('click', function () {
    if (editing) finish(editing, false);
    Object.keys(changed).forEach(function (k) {
      if (k.charAt(0) === '-') {
        var key = k.slice(1);
        all('[data-r="' + key + '"],[data-k="' + key + '"]').forEach(function (n) { n.toggleAttribute('data-gone', !!savedGone[key]); });
        return;
      }
      raw[k] = start[k];
      byKey(k).forEach(function (n) { n.innerHTML = render(raw[k]); n.classList.remove('was-edited'); });
    });
    changed = {}; count(); hideTool(); msg.textContent = 'Back to the saved page.';
  });

  save.addEventListener('click', function () {
    if (editing) finish(editing, true);
    save.disabled = true; msg.textContent = 'Saving…';
    post('/api/copy', { changes: changed })
      .then(function (r) {
        if (r.status === 404) { gone(); return; }
        if (!r.ok) return r.json().then(function (j) { throw new Error(j.error || ''); }, function () { throw new Error(''); });
        undoSave.hidden = false;
        Object.keys(changed).forEach(function (k) {
          if (k.charAt(0) === '-') { if (changed[k]) savedGone[k.slice(1)] = true; else delete savedGone[k.slice(1)]; }
          else start[k] = raw[k];
        });
        changed = {}; count();
        all('.was-edited').forEach(function (n) { n.classList.remove('was-edited'); });
        msg.textContent = 'Saved. The site shows it within a minute.';
      })
      .catch(function (e) { msg.textContent = (e && e.message) || 'Not saved: no connection. Try again.'; count(); });
  });
  addEventListener('beforeunload', function (e) { if (Object.keys(changed).length) { e.preventDefault(); e.returnValue = ''; } });
})();
