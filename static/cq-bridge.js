/**
 * cq-bridge.js — "Sauvegarder dans Codaquest" menu item for scratch.codaquest.com.
 *
 * Loaded from src/playground/index.ejs as a static <script src="static/cq-bridge.js">.
 *
 * Requires the fork to expose the scratch-vm instance on window.ScratchVM.
 *
 * Strategy:
 *   - Watch the DOM for the File ("Fichier") dropdown opening.
 *   - When it opens, inject a new menu item by cloning className from an
 *     existing item — picks up Scratch's CSS-module hashed classes for free,
 *     so the item visually matches (font, color, hover, divider).
 *   - On click: ask scratch-vm for an .sb3 blob, POST to the LMS, then
 *     dispatch a mouseup on <body> to trigger the menu's click-outside close.
 *   - A small transient toast at bottom-right shows progress / errors;
 *     it's invisible at rest.
 */

(function () {
  'use strict';

  var LMS_ORIGIN = 'https://codabox.codaquest.com';
  var SAVE_URL = LMS_ORIGIN + '/api/projects/scratch-save';
  var STORAGE_KEY = 'cq_scratch_project_id';
  var INJECTED_FLAG = 'cqSaveInjected';
  var ITEM_LABEL_FR = 'Sauvegarder dans Codaquest';

  // ── Project title — read from the GUI's redux store, fall back gracefully ─

  function readTitle() {
    try {
      var store = window.__SCRATCHGUI_STORE__ || window.ReduxStore;
      if (store && typeof store.getState === 'function') {
        var s = store.getState();
        if (s && s.scratchGui && s.scratchGui.projectTitle) {
          return s.scratchGui.projectTitle;
        }
      }
    } catch (e) { /* fall through */ }
    var titleInput = document.querySelector('input[class*="title-field"]');
    if (titleInput && titleInput.value) return titleInput.value;
    return 'Projet Scratch';
  }

  // ── Toast (bottom-right, invisible at rest) ─────────────────────────────

  function ensureToast() {
    var toast = document.getElementById('cq-save-toast');
    if (toast) return toast;
    var style = document.createElement('style');
    style.textContent =
      '#cq-save-toast{position:fixed;bottom:16px;right:16px;z-index:99999;' +
      'font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:13px;' +
      'padding:8px 14px;border-radius:8px;background:#fff;color:#575E75;' +
      'box-shadow:0 4px 12px rgba(0,0,0,.15);max-width:280px;opacity:0;' +
      'transition:opacity .2s ease;pointer-events:none;}' +
      '#cq-save-toast[data-kind="ok"]{background:#4D97FF;color:#fff;}' +
      '#cq-save-toast[data-kind="error"]{background:#FF661A;color:#fff;}' +
      '#cq-save-toast[data-kind="progress"]{background:#fff;color:#575E75;}' +
      '#cq-save-toast[data-visible="1"]{opacity:1;}';
    document.head.appendChild(style);
    toast = document.createElement('div');
    toast.id = 'cq-save-toast';
    document.body.appendChild(toast);
    return toast;
  }

  function showToast(msg, kind, persist) {
    var toast = ensureToast();
    toast.textContent = msg;
    toast.dataset.kind = kind || 'progress';
    toast.dataset.visible = '1';
    if (toast._timer) clearTimeout(toast._timer);
    if (!persist) {
      toast._timer = setTimeout(function () {
        toast.dataset.visible = '0';
      }, kind === 'error' ? 5000 : 2500);
    }
  }

  // ── Save flow ───────────────────────────────────────────────────────────

  async function save() {
    var vm = window.ScratchVM;
    if (!vm || typeof vm.saveProjectSb3 !== 'function') {
      showToast('Editeur pas encore prêt', 'error');
      return;
    }
    showToast('Sauvegarde…', 'progress', true);

    try {
      var blob = await vm.saveProjectSb3();
      if (!(blob instanceof Blob)) {
        throw new Error('vm.saveProjectSb3() did not return a Blob');
      }
      var form = new FormData();
      form.append('file', blob, 'project.sb3');
      form.append('title', readTitle());
      var existingId = localStorage.getItem(STORAGE_KEY);
      if (existingId) form.append('projectId', existingId);

      var res = await fetch(SAVE_URL, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      if (res.status === 401) {
        showToast('Connecte-toi sur Codaquest pour sauvegarder', 'error');
        localStorage.removeItem(STORAGE_KEY);
        return;
      }
      if (!res.ok) {
        var msg = 'Erreur ' + res.status;
        try { var body = await res.json(); if (body && body.error) msg = body.error; } catch (e) { /* ignore */ }
        throw new Error(msg);
      }
      var json = await res.json();
      if (json && json.id) localStorage.setItem(STORAGE_KEY, json.id);
      showToast('Sauvegardé dans Mes projets', 'ok');
    } catch (err) {
      showToast('Echec : ' + (err && err.message ? err.message : err), 'error');
    }
  }

  // ── Menu injection ──────────────────────────────────────────────────────

  // The File dropdown is a <ul class*="menu_menu_..."> rendered inside the
  // menu-bar item that contains the file icon. Identify it by walking up
  // from a candidate <ul> to find an <img> whose src looks like the file icon.
  function isFileMenu(ul) {
    var parent = ul.parentElement;
    while (parent && parent !== document.body) {
      var imgs = parent.querySelectorAll(':scope > img');
      for (var i = 0; i < imgs.length; i++) {
        var src = imgs[i].getAttribute('src') || '';
        if (/icon--file/.test(src) || /file[-_.]/i.test(src)) return true;
      }
      parent = parent.parentElement;
    }
    return false;
  }

  function injectInto(ul) {
    if (ul.dataset[INJECTED_FLAG]) return;

    // Find the "Save to your computer" item — it's the last item of the
    // last section in the File menu. We'll insert immediately after it so
    // our item sits at the bottom of the same section (no extra divider).
    var items = ul.querySelectorAll('li');
    if (items.length === 0) return;
    var template = items[items.length - 1];

    var li = document.createElement('li');
    // Cloning className gives us all CSS-module hashed classes (menuItem,
    // hoverable, etc) so styling matches exactly.
    li.className = template.className;
    li.textContent = ITEM_LABEL_FR;
    li.setAttribute('role', 'menuitem');
    li.dataset.cqSave = '1';

    li.addEventListener('click', function (e) {
      e.stopPropagation();
      // Trigger Scratch's click-outside handler so the menu closes, then save.
      // Menu container listens on document for 'mouseup' with target outside
      // the <ul>; dispatching mouseup on <body> hits that path.
      setTimeout(function () {
        var ev = new MouseEvent('mouseup', {bubbles: true, cancelable: true});
        document.body.dispatchEvent(ev);
      }, 0);
      save();
    });

    template.parentNode.insertBefore(li, template.nextSibling);
    ul.dataset[INJECTED_FLAG] = '1';
  }

  function scan(root) {
    var lists = (root.querySelectorAll ? root : document).querySelectorAll(
      'ul[class*="menu_menu"], ul[class*="menu-bar"]'
    );
    for (var i = 0; i < lists.length; i++) {
      var ul = lists[i];
      if (ul.dataset[INJECTED_FLAG]) continue;
      if (!isFileMenu(ul)) continue;
      injectInto(ul);
    }
  }

  function startObserver() {
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'UL' && /menu_menu|menu-bar/.test(node.className || '')) {
            if (isFileMenu(node)) injectInto(node);
          } else if (node.querySelectorAll) {
            scan(node);
          }
        }
      }
    });
    observer.observe(document.body, {childList: true, subtree: true});
    // Initial sweep in case the menu is already mounted.
    scan(document);
  }

  // ── Boot ────────────────────────────────────────────────────────────────

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }
})();
