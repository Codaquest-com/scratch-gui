/**
 * Opens a child's Codaquest project in the Scratch editor on scratch.codaquest.com, and saves it back.
 *
 * The editor is the `cq-embed` branch of Codaquest-com/scratch-gui, and it loads this file as `static/cq-bridge.js`.
 * The two copies are the same, byte for byte: change this one, run its tests, then copy it there. The editor must put
 * its scratch-vm on `window.ScratchVM` and its store on `window.__SCRATCHGUI_STORE__`.
 *
 * - `?cq_project=<id>` opens a project. `?cq_review=<id>&cq_t=<token>` opens one an adult looks at, and never saves.
 * - There is no save button. An edit is saved three seconds later, and at once when the tab is hidden, because a closing
 *   page can send no more than 64 KB. A session that expired tries again when the child comes back to the tab.
 * - `currentProjectId` names the project the canvas on screen belongs to, and the address mirrors it. It is null as soon as
 *   that is not known, and the server then makes a new project. An extra project is a nuisance, one written over is lost.
 *   So the editor's own first project must be in before ours is opened, any load that is not ours lets go of the project,
 *   and the answer of a save that was on its way during such a load names nothing.
 * - Codabox shows the editor in a frame and asks it to save before it checks an exercise.
 */
(function () {
  'use strict';

  var LMS_ORIGIN = 'https://codabox.codaquest.com';
  var SAVE_URL = LMS_ORIGIN + '/api/projects/scratch-save';
  var PROJECT_PARAM = 'cq_project';
  var REVIEW_PARAM = 'cq_review';
  var TOKEN_PARAM = 'cq_t';

  var reviewing = false;

  var currentProjectId = null;

  var loadingOurProject = false;

  var foreignLoads = 0;

  function forgetTargetOnForeignLoad(vm) {
    var runtime = vm && vm.runtime;

    if (!runtime) return;
    runtime.on('PROJECT_LOADED', function () {
      if (loadingOurProject) return;
      foreignLoads += 1;
      setTarget(null);
    });
  }

  function reviewUrl(projectId, token) {
    return LMS_ORIGIN + '/api/projects/' + encodeURIComponent(projectId) +
      '/scratch/play?t=' + encodeURIComponent(token);
  }

  function fileUrl(projectId) {
    return LMS_ORIGIN + '/api/projects/' + encodeURIComponent(projectId) + '/scratch-file';
  }

  function waitForVM() {
    return new Promise(function (resolve) {
      var tries = 0;

      var iv = setInterval(function () {
        var vm = window.ScratchVM;

        if (vm && vm.saveProjectSb3 && vm.loadProject) {
          clearInterval(iv);
          resolve(vm);
        } else if (tries++ > 200) {
          clearInterval(iv);
          resolve(null);
        }
      }, 100);
    });
  }

  function waitForFirstProject(vm) {
    return new Promise(function (resolve) {
      var tries = 0;

      var iv = setInterval(function () {
        var runtime = vm && vm.runtime;

        if (runtime && runtime.targets && runtime.targets.length > 0) {
          clearInterval(iv);
          resolve(true);
        } else if (tries++ > 200) {
          clearInterval(iv);
          resolve(false);
        }
      }, 100);
    });
  }

  function guiStore() {
    var store = window.__SCRATCHGUI_STORE__ || window.ReduxStore;

    return store || null;
  }

  function t(fr, en) {
    try {
      var store = guiStore();

      if (store && store.getState().locales.locale === 'en') return en;
    } catch (e) {
      console.warn('Could not read the language of the editor', e);
    }

    return fr;
  }

  function titleInput() {
    return document.querySelector('input[class*="title-field"]');
  }

  function readTitle() {
    try {
      var store = guiStore();

      if (store) {
        var s = store.getState();

        if (s && s.scratchGui && s.scratchGui.projectTitle) {
          return s.scratchGui.projectTitle;
        }
      }
    } catch (e) {
      console.warn('Could not read the title of the Scratch project', e);
    }

    var input = titleInput();

    if (input && input.value) return input.value;

    return 'Projet Scratch';
  }

  function writeTitle(title) {
    if (!title) return;

    try {
      var store = guiStore();

      if (store) {
        store.dispatch({ type: 'scratch-gui/project-title/SET_PROJECT_TITLE', title: title });
      }
    } catch (e) {
      console.warn('Could not update the title in the Scratch store', e);
    }

    var input = titleInput();

    if (!input) return;

    try {
      var setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value'
      );

      if (setter && setter.set) setter.set.call(input, title);
      else input.value = title;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {
      console.warn('Could not update the title in the Scratch menu', e);
    }
  }

  function setStatus(node, msg, kind) {
    if (!node) return;
    node.textContent = msg;
    node.dataset.kind = kind || 'idle';
  }

  function clearStatusLater(node) {
    if (!node) return;
    setTimeout(function () {
      if (node.dataset.kind !== 'error') setStatus(node, '', 'idle');
    }, 4000);
  }

  function requestedProjectId() {
    try {
      return new URL(window.location.href).searchParams.get(PROJECT_PARAM);
    } catch (e) {
      return null;
    }
  }

  function requestedReview() {
    try {
      var params = new URL(window.location.href).searchParams;
      var projectId = params.get(REVIEW_PARAM);
      var token = params.get(TOKEN_PARAM);

      return projectId && token ? { projectId: projectId, token: token } : null;
    } catch (e) {
      return null;
    }
  }

  function setProjectParam(projectId) {
    try {
      var url = new URL(window.location.href);
      var before = url.href;

      if (projectId) url.searchParams.set(PROJECT_PARAM, projectId);
      else url.searchParams.delete(PROJECT_PARAM);

      if (url.href === before) return;
      window.history.replaceState(null, '', url.toString());
    } catch (e) {
      console.warn('Could not update the Scratch project URL', e);
    }
  }

  function setTarget(projectId) {
    currentProjectId = projectId || null;
    setProjectParam(currentProjectId);
  }

  async function openProject(projectId, status) {
    await openWith(projectId, status, fileUrl(projectId), 'include');
  }

  async function openReview(review, status) {
    await openWith(review.projectId, status, reviewUrl(review.projectId, review.token), 'omit');
  }

  async function openWith(projectId, status, url, credentials) {
    opening = true;

    try {
      await openProjectInner(projectId, status, url, credentials);
    } finally {
      opening = false;
    }
  }

  async function openProjectInner(projectId, status, url, credentials) {
    setStatus(status, t('Ouverture du projet…', 'Opening the project…'), 'progress');

    var res;

    try {
      res = await fetch(url, {
        method: 'GET',
        credentials: credentials,
        cache: 'no-store',
      });
    } catch (err) {
      setStatus(status, t('Impossible de joindre Codaquest', 'Cannot reach Codaquest'), 'error');

      return;
    }

    if (res.status === 401) {
      setStatus(status, t('Connecte-toi sur Codaquest pour ouvrir ce projet', 'Sign in to Codaquest to open this project'), 'error');

      return;
    }

    if (!res.ok) {
      var missing = reviewing
        ? t('Lien expiré, rouvre le projet depuis Codabox', 'Link expired, open the project again from Codabox')
        : t('Projet introuvable', 'Project not found');

      setStatus(status, missing + ' (' + res.status + ')', 'error');

      return;
    }

    var vm = await waitForVM();

    if (!vm) {
      setStatus(status, t('Editeur pas encore prêt', 'Editor not ready yet'), 'error');

      return;
    }

    try {
      var buffer = await res.arrayBuffer();

      if (!buffer || buffer.byteLength === 0) throw new Error('fichier vide');

      if (!(await waitForFirstProject(vm))) {
        setStatus(status, t('Editeur pas prêt, recharge la page', 'Editor not ready, reload the page'), 'error');

        return;
      }

      loadingOurProject = true;

      try {
        await vm.loadProject(buffer);
      } finally {
        loadingOurProject = false;
      }

      if (reviewing) {
        setStatus(status, t('Lecture seule : rien n\'est sauvegardé', 'Read only: nothing is saved'), 'review');

        return;
      }

      setTarget(projectId);
      var title = res.headers.get('X-Codaquest-Project-Title');
      writeTitle(title ? decodeURIComponent(title) : '');
      setStatus(status, t('Projet chargé', 'Project loaded'), 'ok');
      clearStatusLater(status);
    } catch (err) {
      setStatus(status, t('Echec du chargement : ', 'Loading failed: ') + (err && err.message ? err.message : err), 'error');
    }
  }

  var AUTOSAVE_DELAY_MS = 3000;

  var AUTOSAVE_MAX_WAIT_MS = 20000;

  var unsavedChanges = false;
  var unsavedSince = 0;

  function markUnsaved() {
    if (!unsavedChanges) unsavedSince = Date.now();
    unsavedChanges = true;
  }

  var saving = null;
  var saveQueued = null;

  var autosaveTimer = null;

  var autosaveSignedOut = false;

  var opening = false;

  function markSavedInGui() {
    var store = guiStore();

    if (!store) return;
    store.dispatch({ type: 'scratch-gui/project-changed/SET_PROJECT_CHANGED', changed: false });
  }

  function scheduleAutosave(ui) {
    clearTimeout(autosaveTimer);

    if (reviewing || autosaveSignedOut || opening || !unsavedChanges) return;
    var ceiling = unsavedSince + AUTOSAVE_MAX_WAIT_MS - Date.now();
    var delay = Math.max(0, Math.min(AUTOSAVE_DELAY_MS, ceiling));
    autosaveTimer = setTimeout(function () { requestSave(ui, 'auto'); }, delay);
  }

  function requestSave(ui, trigger) {
    clearTimeout(autosaveTimer);

    if (reviewing || opening) return;

    if (saving) {
      if (saveQueued !== 'manual') saveQueued = trigger;

      return;
    }

    saving = saveOnce(ui, trigger).then(function () {
      saving = null;
      var next = saveQueued;
      saveQueued = null;

      if (next === 'manual' || (next && unsavedChanges)) requestSave(ui, next);
      else scheduleAutosave(ui);
    });
  }

  async function saveOnce(ui, trigger) {
    var status = ui.status;
    var vm = window.ScratchVM;

    if (!vm) {
      setStatus(status, t('Editeur pas encore prêt', 'Editor not ready yet'), 'error');

      return;
    }

    if (trigger === 'manual') setStatus(status, t('Sauvegarde…', 'Saving…'), 'progress');
    unsavedChanges = false;
    var loadsAtStart = foreignLoads;
    var projectId = currentProjectId;

    try {
      var blob = await vm.saveProjectSb3();

      if (!(blob instanceof Blob)) {
        throw new Error('vm.saveProjectSb3() did not return a Blob');
      }

      var form = new FormData();
      form.append('file', blob, 'project.sb3');
      form.append('title', readTitle());

      if (projectId) form.append('projectId', projectId);

      var res = await fetch(SAVE_URL, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });

      if (res.status === 401) {
        markUnsaved();
        autosaveSignedOut = true;
        setStatus(status, t('Connecte-toi sur Codaquest pour sauvegarder', 'Sign in to Codaquest to save'), 'error');
        setTarget(null);

        return;
      }

      if (!res.ok) {
        var msg = t('Erreur ', 'Error ') + res.status;

        try {
          var body = await res.json();

          if (body && body.error) msg = body.error;
        } catch (e) {
          console.warn('Could not read the failed save response', e);
        }

        throw new Error(msg);
      }

      var json = await res.json();
      var sameCanvas = loadsAtStart === foreignLoads;

      if (sameCanvas && json && json.id) {
        setTarget(json.id);
      }

      autosaveSignedOut = false;

      if (sameCanvas && !unsavedChanges) markSavedInGui();

      var message = json && json.forked ? t('Sauvegardé dans un nouveau projet', 'Saved in a new project')
        : trigger === 'auto' ? t('Sauvegardé automatiquement', 'Saved automatically')
        : t('Sauvegardé dans Mes projets', 'Saved in My projects');

      setStatus(status, message, 'ok');
    } catch (err) {
      markUnsaved();
      setStatus(status, t('Echec : ', 'Failed: ') + (err && err.message ? err.message : err), 'error');
    } finally {
      clearStatusLater(status);
    }
  }

  function watchForChanges(vm, ui) {
    if (!vm) return;
    vm.on('PROJECT_CHANGED', function () {
      if (opening) return;

      if (reviewing) {
        markSavedInGui();

        return;
      }

      markUnsaved();
      scheduleAutosave(ui);
    });
    vm.runtime.on('PROJECT_LOADED', function () {
      unsavedChanges = false;
      clearTimeout(autosaveTimer);
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden' && unsavedChanges && !autosaveSignedOut) {
        requestSave(ui, 'auto');
      }
    });
    window.addEventListener('focus', function () {
      if (!autosaveSignedOut) return;
      autosaveSignedOut = false;

      if (unsavedChanges) requestSave(ui, 'auto');
    });
  }

  function idle() {
    return saving ? saving.then(idle) : Promise.resolve();
  }

  function saveForCheck(ui) {
    if (reviewing || opening || !window.ScratchVM) return Promise.resolve(false);

    if (unsavedChanges) requestSave(ui, 'manual');

    return idle().then(function () { return !unsavedChanges; });
  }

  function answerCodabox(ui) {
    if (window.parent === window) return;
    window.addEventListener('message', function (event) {
      if (event.origin !== LMS_ORIGIN || event.source !== window.parent) return;
      var data = event.data;

      if (!data || data.type !== 'cq:save-now' || !data.request) return;
      saveForCheck(ui).then(function (saved) {
        window.parent.postMessage({ type: 'cq:save-done', request: data.request, saved: saved }, LMS_ORIGIN);
      });
    });
    window.parent.postMessage({ type: 'cq:bridge-ready' }, LMS_ORIGIN);
  }

  function mountStatus() {
    var existing = document.getElementById('cq-save-status');

    if (existing) return { status: existing };

    var style = document.createElement('style');
    style.textContent =
      '#cq-save-wrap{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:99999;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}' +
      '#cq-save-status{font-size:13px;padding:4px 10px;border-radius:6px;background:#fff;color:#333;box-shadow:0 1px 3px rgba(0,0,0,.1);max-width:320px;}' +
      '#cq-save-status:empty{display:none;}' +
      '#cq-save-status[data-kind="ok"]{background:#e8f6ee;color:#1a7f37;}' +
      '#cq-save-status[data-kind="error"]{background:#fdecea;color:#a3261a;}' +
      '#cq-save-status[data-kind="progress"]{background:#eef4ff;color:#1d4ed8;}' +
      '#cq-save-status[data-kind="review"]{background:#fff4d6;color:#7a4b00;}';
    document.head.appendChild(style);

    var wrap = document.createElement('div');
    wrap.id = 'cq-save-wrap';
    var status = document.createElement('div');
    status.id = 'cq-save-status';
    wrap.appendChild(status);
    document.body.appendChild(wrap);
    hideInFullScreen(wrap);

    return { status: status };
  }

  function hideInFullScreen(node) {
    var tries = 0;

    var iv = setInterval(function () {
      var store = guiStore();

      if (!store && tries++ < 200) return;
      clearInterval(iv);

      if (!store) return;

      var sync = function () {
        var mode = store.getState().scratchGui.mode;
        node.style.display = mode && mode.isFullScreen ? 'none' : '';
      };

      store.subscribe(sync);
      sync();
    }, 100);
  }

  function boot() {
    var ui = mountStatus();
    waitForVM().then(function (vm) {
      forgetTargetOnForeignLoad(vm);
      watchForChanges(vm, ui);
      answerCodabox(ui);
    });
    var review = requestedReview();

    if (review) {
      reviewing = true;
      openReview(review, ui.status);

      return;
    }

    var projectId = requestedProjectId();

    if (projectId) {
      openProject(projectId, ui.status);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
