/**
 * cq-bridge.js — "Save to Codaquest" + "open a saved Codaquest project" for
 * scratch.codaquest.com.
 *
 * Drop into the scratch-gui fork at `static/cq-bridge.js` and load it from
 * `src/playground/index.ejs` just before </body>:
 *
 *   <script src="<%= htmlWebpackPlugin.options.publicPath %>cq-bridge.js"></script>
 *
 * Requires the fork to expose the scratch-vm instance on `window.ScratchVM`.
 * The fork does that in `src/reducers/vm.js`, beside the singleton the reducer
 * hands out:
 *
 *   const defaultVM = new VM();
 *   defaultVM.attachStorage(storage);
 *   if (typeof window !== 'undefined') window.ScratchVM = defaultVM;
 *
 * That runs at MODULE LOAD, so window.ScratchVM exists long before the GUI has
 * loaded any project into it. Hence waitForFirstProject() below.
 *
 * What this does:
 *   - SAVE. There is no save button: AUTOSAVE below is the only way in. A save
 *     asks scratch-vm for an .sb3 zip blob and POSTs it to the LMS at
 *     https://codabox.codaquest.com/api/projects/scratch-save with
 *     credentials: 'include'. The .codaquest.com Supabase session cookie is
 *     sent automatically because both subdomains share the registrable domain.
 *     Remembers the LMS-returned project id, in memory and mirrored into the
 *     URL, so subsequent saves update the same row instead of creating
 *     duplicates and a reload comes back to the same project.
 *   - OPEN. When the page is loaded as `/?cq_project=<id>` (which is what every
 *     "Ouvrir" link in Mes projets now points at), fetches that project's saved
 *     .sb3 back from the LMS and loads it into the VM before the child touches
 *     anything.
 *   - AUTOSAVE. Runs the same save a few seconds after every edit and when the
 *     tab is hidden, so closing the tab loses at most the last few seconds.
 *     Needs `window.__SCRATCHGUI_STORE__` (src/lib/app-state-hoc.jsx) to clear
 *     scratch-gui's "leave this page?" prompt once the work is saved.
 *   - REVIEW. When the page is loaded as `/?cq_review=<id>&cq_t=<token>`, which
 *     is what a teacher or an admin gets when they open a child's project,
 *     loads that project from its signed playback address and never saves.
 *     See `reviewing`.
 *
 * Why OPEN has to exist: scratch-gui always boots on the stock empty project.
 * Saving worked end to end, but nothing could ever load a project back in, so a
 * child who saved their game and came back landed in a blank editor with none
 * of their work in it. The project was never lost. The editor was simply never
 * told which one to open.
 *
 * The same fact had a second, nastier consequence, which is why the write
 * target is no longer remembered across page loads. See `currentProjectId`.
 */

(function () {
  'use strict';

  var LMS_ORIGIN = 'https://codabox.codaquest.com';
  var SAVE_URL = LMS_ORIGIN + '/api/projects/scratch-save';
  // Retired. Read once on boot only to delete it, see clearLegacyProjectId().
  var LEGACY_STORAGE_KEY = 'cq_scratch_project_id';
  // Must match SCRATCH_EDITOR_PROJECT_PARAM in the LMS (lib/scratch-editor.ts).
  var PROJECT_PARAM = 'cq_project';
  // Must match SCRATCH_EDITOR_REVIEW_PARAM and SCRATCH_EDITOR_TOKEN_PARAM in the LMS.
  var REVIEW_PARAM = 'cq_review';
  var TOKEN_PARAM = 'cq_t';

  /**
   * True when the editor shows somebody else's project for review: a teacher
   * deciding on a child's exercise, or an admin opening a child's project.
   *
   * The adult must be able to look at the blocks, and even move them to try
   * something, without any of it reaching a project. Opening on `cq_project`
   * instead would hand the save lane a target: the server lets an admin write
   * a child's project, so the first autosave would overwrite the child's work,
   * and a teacher's would land in a new project of their own. So review loads
   * through the playback token, never adopts a target, and every save path
   * below returns before it starts.
   */
  var reviewing = false;

  /**
   * Which project the canvas on screen belongs to, and the single most important
   * variable in this file. Write it only through setTarget().
   *
   * It is only ever set from something that happened in front of the child: a
   * project we loaded into the VM, or a project the server just created for a
   * save they made. Null means "I do not know what this canvas belongs to", and
   * the only safe thing to do with an unknown canvas is let the server make a
   * NEW project for it. A duplicate row is an annoyance. An overwritten row is
   * lost work.
   *
   * What it is NOT is a memory of the last project this browser touched. That
   * is how it used to work, as a localStorage id that outlived the tab, and it
   * is a way to destroy a child's work: scratch-gui boots on the stock EMPTY
   * project, so a kid who opened the editor the next day and pressed Save out
   * of habit overwrote yesterday's game with a blank canvas. Same project row,
   * same R2 key, real .sb3 replaced by an empty one, and nothing in the LMS
   * could tell that apart from a legitimate save. There is a project in
   * production right now holding nothing but the 41 KB stock empty project.
   *
   * The distinction is what the canvas is showing. A saved id is durable
   * because the URL mirrors it (see setProjectParam), so a reload reopens the
   * project AND the canvas comes back with it. The two never separate.
   */
  var currentProjectId = null;

  /**
   * True only while WE are the ones calling vm.loadProject, so the watcher
   * below can tell our load apart from everyone else's.
   */
  var loadingOurProject = false;

  /**
   * Delete the retired key so an id left by the previous version of this file
   * cannot be picked up by anything later.
   */
  function clearLegacyProjectId() {
    try { localStorage.removeItem(LEGACY_STORAGE_KEY); } catch (e) { /* private mode */ }
  }

  /**
   * Let go of the project as soon as anything else loads a different one.
   *
   * scratch-gui can replace the VM's project without reloading the page:
   * "Fichier > Nouveau" and "Charger depuis ton ordinateur" both call
   * vm.loadProject. Holding on to the id across that is the localStorage bug
   * again in miniature. Open your game, pick New, press Save, and the blank
   * canvas lands on top of the game.
   *
   * Every load routes through runtime.handleProjectLoaded(), which emits
   * PROJECT_LOADED, so one listener covers all of them including ones added
   * later. Ours is the only load allowed to keep the id.
   */
  function forgetTargetOnForeignLoad(vm) {
    var runtime = vm && vm.runtime;
    if (!runtime || typeof runtime.on !== 'function') return;
    runtime.on('PROJECT_LOADED', function () {
      if (loadingOurProject) return;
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

  // ── Wait for scratch-vm to be available ─────────────────────────────────

  function waitForVM() {
    return new Promise(function (resolve) {
      var tries = 0;
      var iv = setInterval(function () {
        var vm = window.ScratchVM;
        if (vm && typeof vm.saveProjectSb3 === 'function' && typeof vm.loadProject === 'function') {
          clearInterval(iv);
          resolve(vm);
        } else if (tries++ > 200) {
          clearInterval(iv);
          resolve(null);
        }
      }, 100);
    });
  }

  /**
   * Wait until scratch-gui has finished loading its OWN default project.
   *
   * window.ScratchVM exists the moment the VM is constructed, which is BEFORE
   * the GUI loads the stock empty project into it. Loading ours at that point
   * is a race we lose about as often as we win: the GUI's own load lands second
   * and replaces the child's game with the empty canvas, which looks exactly
   * like the bug this whole lane exists to fix. The runtime having targets is
   * the observable "the default project is in" signal.
   */
  function waitForFirstProject(vm) {
    return new Promise(function (resolve) {
      var tries = 0;
      var iv = setInterval(function () {
        var runtime = vm && vm.runtime;
        if (runtime && runtime.targets && runtime.targets.length > 0) {
          clearInterval(iv);
          resolve(true);
        } else if (tries++ > 200) {
          // 20s. Load anyway rather than leaving the child staring at a spinner.
          clearInterval(iv);
          resolve(false);
        }
      }, 100);
    });
  }

  // ── Project title — read from the GUI's redux store, fall back gracefully ─

  function guiStore() {
    var store = window.__SCRATCHGUI_STORE__ || window.ReduxStore;
    return store && typeof store.getState === 'function' ? store : null;
  }

  /** The child reads the status pill in the editor's language: French unless it is English. */
  function t(fr, en) {
    try {
      var store = guiStore();
      if (store && store.getState().locales.locale === 'en') return en;
    } catch (e) { /* French */ }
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
    } catch (e) { /* fall through */ }
    var input = titleInput();
    if (input && input.value) return input.value;
    return 'Projet Scratch';
  }

  /**
   * Best-effort: name the loaded project after its LMS title.
   *
   * Cosmetic only, and deliberately not fatal. The LMS title is authoritative
   * anyway (its save endpoint keeps a name the child set there rather than
   * letting an auto-save revert it), so a fork that exposes neither the store
   * nor a title input just shows the default and everything else still works.
   */
  function writeTitle(title) {
    if (!title) return;
    try {
      var store = guiStore();
      if (store && typeof store.dispatch === 'function') {
        store.dispatch({ type: 'scratch-gui/project-title/SET_PROJECT_TITLE', title: title });
      }
    } catch (e) { /* fall through to the DOM */ }
    var input = titleInput();
    if (!input) return;
    try {
      // React owns this input, so assigning .value directly is swallowed on the
      // next render. Go through the native setter and fire the event React
      // actually listens for.
      var setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value'
      );
      if (setter && setter.set) setter.set.call(input, title);
      else input.value = title;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) { /* cosmetic */ }
  }

  // ── Status pill ─────────────────────────────────────────────────────────

  function setStatus(node, msg, kind) {
    if (!node) return;
    node.textContent = msg;
    node.dataset.kind = kind || 'idle';
  }

  /** Clear a transient message after a beat, but never step on an error. */
  function clearStatusLater(node) {
    if (!node) return;
    setTimeout(function () {
      if (node.dataset.kind !== 'error') setStatus(node, '', 'idle');
    }, 4000);
  }

  // ── Which project did the LMS send us to? ───────────────────────────────

  function requestedProjectId() {
    try {
      var fromQuery = new URL(window.location.href).searchParams.get(PROJECT_PARAM);
      if (fromQuery) return fromQuery;
      // scratch-gui uses the hash for its own project ids, so accept a hash
      // form too for anything that cannot carry a query string.
      var hash = window.location.hash || '';
      var m = hash.match(new RegExp('[#&]' + PROJECT_PARAM + '=([^&]+)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) {
      return null;
    }
  }

  /** The project and playback token of a review link, or null. */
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

  /**
   * Keep the URL naming whatever currentProjectId names, or nothing.
   *
   * That invariant is the whole point: the address bar is the only part of this
   * that survives a reload, so it is what decides where a child lands when they
   * press F5, restore a tab, or reopen the browser. Mirroring the write target
   * means they come back to the project they were on, still attached to it.
   *
   * An earlier version DELETED the parameter after opening, on the theory that
   * a refresh would otherwise reload the saved .sb3 over newer work. That
   * reasoning does not survive contact with what a reload actually does: it
   * throws away the VM's in-memory project regardless, so there is no newer
   * work left to protect. All the deletion bought was a child who refreshed
   * landing in a blank editor whose next save forked a duplicate row.
   *
   * Writes the query form and clears the hash form, which we only ever read.
   */
  function setProjectParam(projectId) {
    try {
      var url = new URL(window.location.href);
      var before = url.href;
      if (projectId) url.searchParams.set(PROJECT_PARAM, projectId);
      else url.searchParams.delete(PROJECT_PARAM);
      var hash = url.hash.replace(
        new RegExp('([#&])' + PROJECT_PARAM + '=[^&]*(&|$)'),
        '$1'
      );
      url.hash = hash === '#' ? '' : hash;
      if (url.href === before) return;
      window.history.replaceState(null, '', url.toString());
    } catch (e) { /* cosmetic */ }
  }

  /** The one place currentProjectId changes, so the URL can never drift from it. */
  function setTarget(projectId) {
    currentProjectId = projectId || null;
    setProjectParam(currentProjectId);
  }

  // ── Open flow ───────────────────────────────────────────────────────────

  async function openProject(projectId, status) {
    await openWith(projectId, status, fileUrl(projectId), 'include');
  }

  /**
   * Load a child's project for review. The playback address is signed and
   * answers any origin, so it needs no cookie, which is also what lets a
   * teacher who is not an admin read it.
   */
  async function openReview(review, status) {
    await openWith(review.projectId, status, reviewUrl(review.projectId, review.token), 'omit');
  }

  async function openWith(projectId, status, url, credentials) {
    // The canvas on screen is still the stock empty project until the load
    // lands. Saving it would not overwrite anything (currentProjectId is null
    // until then) but it would litter Mes projets with a blank duplicate, so
    // nothing is saved while `opening` holds.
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
      // The playback token lives ten minutes, so a review tab reloaded later
      // asks for a fresh link rather than claiming the project is gone.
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
      // Bail rather than load into a VM that never initialised. If the GUI's
      // own default-project load is still coming, it lands AFTER ours and
      // leaves an empty canvas pointed at a real project: the next save then
      // overwrites the child's game with it.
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
        // Stays on screen, so the adult never takes a change for a saved one.
        setStatus(status, t('Lecture seule : rien n\'est sauvegardé', 'Read only: nothing is saved'), 'review');
        return;
      }
      // Only adopt the id once the project is actually IN the editor. Adopting
      // it earlier would point the next save at a project the child never got
      // to see, and overwrite it with an empty canvas.
      setTarget(projectId);
      var title = res.headers.get('X-Codaquest-Project-Title');
      writeTitle(title ? decodeURIComponent(title) : '');
      setStatus(status, t('Projet chargé', 'Project loaded'), 'ok');
      clearStatusLater(status);
    } catch (err) {
      setStatus(status, t('Echec du chargement : ', 'Loading failed: ') + (err && err.message ? err.message : err), 'error');
    }
  }

  // ── Save flow ───────────────────────────────────────────────────────────

  /**
   * How long after the child's last edit the autosave fires. Short, because a
   * tab can close at any moment and nothing sent from a closing page can carry
   * a whole project: keepalive fetch and sendBeacon both cap the body at 64 KB,
   * and an .sb3 is bigger than that. So the work has to be saved WHILE the
   * page is alive, a few seconds after each change and again when the tab is
   * hidden, never "on the way out".
   */
  var AUTOSAVE_DELAY_MS = 3000;

  /**
   * The longest an edit waits while the child keeps editing. The delay above
   * restarts on every edit, so without a ceiling a child who never pauses for
   * three seconds would never be saved. 20s keeps a busy session near three
   * saves a minute, well inside the LMS's 60 per minute for project-save.
   */
  var AUTOSAVE_MAX_WAIT_MS = 20000;

  /**
   * True from the child's first edit until a save that started after it
   * succeeds. Set only by the VM's PROJECT_CHANGED, which fires for edits and
   * never for loads, so opening a project or "Fichier > Nouveau" is not work to
   * save.
   */
  var unsavedChanges = false;
  var unsavedSince = 0;

  function markUnsaved() {
    if (!unsavedChanges) unsavedSince = Date.now();
    unsavedChanges = true;
  }

  /**
   * The save in flight, so two saves can never race. Two concurrent first
   * saves on an unattached canvas would each create a project row, and two
   * concurrent updates can land out of order and leave the older canvas on top.
   */
  var saving = null;
  var saveQueued = null;

  var autosaveTimer = null;

  /**
   * Set when a save answers 401. Autosaving again would only repeat the same
   * refusal after every edit, so it waits until a save the child asked for
   * succeeds, which means they have signed in.
   */
  var autosaveSignedOut = false;

  /** True while openProject is replacing the canvas. Nothing is saved then. */
  var opening = false;

  /**
   * Tell scratch-gui the project on screen is saved, so its "leave this page?"
   * prompt only fires for work that is not. Only when nothing changed since the
   * save started: an edit made during the upload is still unsaved.
   */
  function markSavedInGui() {
    var store = guiStore();
    if (!store || typeof store.dispatch !== 'function') return;
    store.dispatch({ type: 'scratch-gui/project-changed/SET_PROJECT_CHANGED', changed: false });
  }

  function scheduleAutosave(ui) {
    clearTimeout(autosaveTimer);
    if (reviewing || autosaveSignedOut || opening || !unsavedChanges) return;
    var ceiling = unsavedSince + AUTOSAVE_MAX_WAIT_MS - Date.now();
    var delay = Math.max(0, Math.min(AUTOSAVE_DELAY_MS, ceiling));
    autosaveTimer = setTimeout(function () { requestSave(ui, 'auto'); }, delay);
  }

  /**
   * The one way into a save. A request that arrives while one is running waits
   * for it and then runs again only if there is still something to save, or if
   * the child pressed the button, so their click always gets its own answer.
   */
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

  /** Never rejects: every failure ends on the status pill and leaves the work marked unsaved. */
  async function saveOnce(ui, trigger) {
    var status = ui.status;
    var vm = window.ScratchVM;
    if (!vm) {
      setStatus(status, t('Editeur pas encore prêt', 'Editor not ready yet'), 'error');
      return;
    }
    if (trigger === 'manual') setStatus(status, t('Sauvegarde…', 'Saving…'), 'progress');
    // Cleared BEFORE the snapshot, so an edit made while this save is uploading
    // sets it again and is saved by the next one instead of being lost.
    unsavedChanges = false;

    try {
      // saveProjectSb3 returns a Promise<Blob> in scratch-vm 0.2+.
      var blob = await vm.saveProjectSb3();
      if (!(blob instanceof Blob)) {
        throw new Error('vm.saveProjectSb3() did not return a Blob');
      }
      var form = new FormData();
      form.append('file', blob, 'project.sb3');
      form.append('title', readTitle());
      // Empty on a fresh editor session, so the server creates a new project
      // rather than this blank canvas landing on top of an older one.
      if (currentProjectId) form.append('projectId', currentProjectId);

      var res = await fetch(SAVE_URL, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      if (res.status === 401) {
        markUnsaved();
        autosaveSignedOut = true;
        setStatus(status, t('Connecte-toi sur Codaquest pour sauvegarder', 'Sign in to Codaquest to save'), 'error');
        // The user may have switched accounts, so this canvas no longer belongs
        // to whoever signs in next.
        setTarget(null);
        return;
      }
      if (!res.ok) {
        var msg = t('Erreur ', 'Error ') + res.status;
        try { var body = await res.json(); if (body && body.error) msg = body.error; } catch (e) { /* ignore */ }
        throw new Error(msg);
      }
      var json = await res.json();
      if (json && json.id) {
        // Including on a fork: the id changed, so the URL has to change with it
        // or a reload sends the child back to the project they no longer own.
        setTarget(json.id);
      }
      autosaveSignedOut = false;
      if (!unsavedChanges) markSavedInGui();
      // `forked: true` means the id we sent was not writable (deleted, someone
      // else's, not a Scratch project) and the work landed in a NEW project.
      // Say so, otherwise the child looks for their changes in the old one.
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

  /**
   * Save the child's work without them asking: a few seconds after they stop
   * editing, and at once when the tab is hidden (switching tabs, minimising,
   * and the first step of closing it). A load of any kind replaces the canvas,
   * so whatever was pending belonged to a project that is no longer on screen.
   */
  function watchForChanges(vm, ui) {
    if (!vm || typeof vm.on !== 'function') return;
    vm.on('PROJECT_CHANGED', function () {
      if (opening) return;
      // Nothing in review is ever saved, so leaving must not ask about it.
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
    // With no save button, coming back to the tab is the retry after a 401: the
    // child has most likely just signed in to Codabox in another tab.
    window.addEventListener('focus', function () {
      if (!autosaveSignedOut) return;
      autosaveSignedOut = false;
      if (unsavedChanges) requestSave(ui, 'auto');
    });
  }

  // ── The Codabox page around the editor ──────────────────────────────────
  // Codabox shows the editor in a frame beside a Scratch exercise. Its
  // "Valider" check reads the project the server holds, and an edit reaches
  // the server only a few seconds after it is made, so a check pressed sooner
  // judged the copy before it. Before each check Codabox now asks the editor
  // to save, and waits for this answer. Only Codabox's own origin may ask, and
  // the editor says it can be asked only once its VM is there, so an older
  // Codabox, or a page that never asks, waits for nothing.

  /** Resolves once no save is running or queued behind the one that is. */
  function idle() {
    return saving ? saving.then(idle) : Promise.resolve();
  }

  /** True when the server now holds the project as it is on screen. */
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
      if (!data || data.type !== 'cq:save-now' || typeof data.request !== 'string') return;
      saveForCheck(ui).then(function (saved) {
        window.parent.postMessage({ type: 'cq:save-done', request: data.request, saved: saved }, LMS_ORIGIN);
      });
    });
    window.parent.postMessage({ type: 'cq:bridge-ready' }, LMS_ORIGIN);
  }

  // ── UI: status pill ─────────────────────────────────────────────────────
  // The editor has no menu bar, so the pill floats over the top of the page,
  // centred between the tabs and the stage buttons. It stays out of full screen.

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
      if (!store || typeof store.subscribe !== 'function') return;
      var sync = function () {
        var mode = store.getState().scratchGui.mode;
        node.style.display = mode && mode.isFullScreen ? 'none' : '';
      };
      store.subscribe(sync);
      sync();
    }, 100);
  }

  // ── Boot ────────────────────────────────────────────────────────────────

  function boot() {
    clearLegacyProjectId();
    var ui = mountStatus();
    // Warms up the VM reference, attaches the watcher that drops our write
    // target the moment scratch-gui loads something else into the editor, and
    // starts autosaving the child's edits.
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
    // Otherwise this session starts unattached, so the first save creates a new
    // project and later saves in the same session update it.
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
