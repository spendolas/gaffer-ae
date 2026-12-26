(function () {
  var cs = new CSInterface();
  // Pure update-check logic (panel/update-state.js, loaded before this file).
  var UpdateState = window.GafferUpdateState;
  // Pure daemon-launch decisions (panel/daemon-launch.js, loaded before this file).
  var Launch = window.GafferLaunch;

  // Single source of truth for the install links. The daemon can run Claude
  // Code from the Claude desktop app or from a standalone CLI, so the
  // no-Claude modal offers both; the sign-in caption's "Claude Code" link opens
  // that modal. The docs URL is kept for a direct "how to install" link.
  // Mirrors INSTALL_LINKS in panel/daemon/claude-binary.js.
  var CLAUDE_CODE_DOCS_URL = 'https://code.claude.com/docs/en/quickstart#step-1-install-claude-code';
  var CLAUDE_APP_URL = 'https://claude.com/download';
  var CLAUDE_CODE_URL = 'https://claude.ai/code';
  function openExternal(url) {
    try { cs.openURLInDefaultBrowser(url); } catch (e) { /* no host bridge */ }
  }
  function openClaudeCodeDocs() { openExternal(CLAUDE_CODE_DOCS_URL); }
  function openClaudeAppDownload() { openExternal(CLAUDE_APP_URL); }
  function openClaudeCodeDownload() { openExternal(CLAUDE_CODE_URL); }

  // SVG icon helper — GafferIcons comes from icons.js (generated from Figma)
  function icon(name, cls) {
    var span = document.createElement('span');
    span.className = 'gicon' + (cls ? ' ' + cls : '');
    span.innerHTML = (typeof GafferIcons !== 'undefined' && GafferIcons[name]) || '';
    return span;
  }
  // Open keyed toasts by key (showKeyedToast). Set up here, before anything
  // that could show one (showLaunchError runs during startup).
  var keyedToasts = {};
  var ws = null;
  var reconnectDelay = 1000;
  var maxDelay = 30000;
  var WS_URL = 'ws://127.0.0.1:9823';
  // The daemon connection is authenticated (bridge-auth.js): `ws` is only ever
  // the socket whose daemon has proved it knows the per-start token.
  var BridgeAuth = window.GafferBridgeAuth;
  var bridgeRetry = BridgeAuth ? BridgeAuth.createRetryPolicy() : null;

  // DOM elements
  var ledEl = document.getElementById('led');
  var statusWrapEl = document.getElementById('statusWrap');
  var lastJsxEl = document.getElementById('lastJsx');
  var lastResultEl = document.getElementById('lastResult');
  var chatMessagesEl = document.getElementById('chatMessages');
  var chatInputEl = document.getElementById('chatInput');
  var chatInputRowEl = document.querySelector('.chat-input-row');
  var chatPlaceholderEl = document.getElementById('chatPlaceholder');
  var sendBtnEl = document.getElementById('sendBtn');
  var stopBtnEl = document.getElementById('stopBtn');
  var clearBtnEl = document.getElementById('clearBtn');
  // Model/variant/effort selects live in the Settings modal (the source of
  // truth); the modal drives currentModel/currentVariant/currentEffort directly.
  var modelSelectBtnEl = document.getElementById('setModelBtn');
  var modelSelectLabelEl = document.getElementById('setModelLabel');
  var modelSelectPopupEl = document.getElementById('setModelPopup');
  var moreLabelEl = document.getElementById('moreLabel');
  var moreChevronEl = document.getElementById('moreChevron');
  var mcpListEl = document.getElementById('mcpList');
  // Version now lives in the Settings modal (#setVersion is the source of truth);
  // loadVersion/detectDevInstall write straight to it.
  var versionTextEl = document.getElementById('setVersion');
  var updateBannerEl = document.getElementById('updateBanner');
  var updateTextEl = document.getElementById('updateText');
  var updateBtnEl = document.getElementById('updateBtn');
  var forceStopUpdateBtnEl = document.getElementById('forceStopUpdateBtn');
  var dismissUpdateBtnEl = document.getElementById('dismissUpdateBtn');
  var pastePreviewRowEl = document.getElementById('pastePreviewRow');
  var dropOverlayEl = document.getElementById('dropOverlay');
  var lightboxEl = document.getElementById('imgLightbox');
  var lightboxImgEl = lightboxEl ? lightboxEl.querySelector('img') : null;
  var alertModalEl = document.getElementById('alertModal');
  var alertModalTitleEl = document.getElementById('alertModalTitle');
  var alertModalBodyEl = document.getElementById('alertModalBody');
  var alertModalOkEl = document.getElementById('alertModalOk');
  var alertModalCancelEl = document.getElementById('alertModalCancel');
  var alertModalHeaderEl = document.getElementById('alertModalHeader');
  var alertModalHeaderTitleEl = document.getElementById('alertModalHeaderTitle');
  var alertModalDismissEl = document.getElementById('alertModalDismiss');
  var alertModalDontShowEl = document.getElementById('alertModalDontShow');
  var alertModalDontShowInputEl = document.getElementById('alertModalDontShowInput');
  var alertModalDontShowLabelEl = document.getElementById('alertModalDontShowLabel');

  // Full-screen takeover fade — fade-in-up on open, fade-out-down on close.
  // Elements keep the `hidden` attr (display:none) semantics; tkShow/tkHide wrap
  // it so the CSS transition (.tk-anim / .tk-card) plays. On close we hold the
  // element visible for the exit transition, then set hidden.
  function tkShow(el) {
    if (!el) return;
    el.hidden = false;
    el.classList.remove('tk-closing');
    void el.offsetWidth; // commit the closed state so adding tk-open transitions
    el.classList.add('tk-open');
  }
  function tkHide(el) {
    if (!el || el.hidden || el.classList.contains('tk-closing')) return;
    el.classList.remove('tk-open');
    el.classList.add('tk-closing');
    var done = function () {
      el.hidden = true;
      el.classList.remove('tk-closing');
    };
    var t = setTimeout(done, 240); // fallback if transitionend doesn't fire
    el.addEventListener('transitionend', function h(ev) {
      if (ev.target !== el) return; // the backdrop's own opacity transition
      clearTimeout(t);
      el.removeEventListener('transitionend', h);
      done();
    });
  }
  function tkOpen(el) { return el && !el.hidden && !el.classList.contains('tk-closing'); }
  // Dismiss a takeover only on a genuine click IN the void: the press AND the
  // release must both land on `el` itself (the backdrop), not its card. A plain
  // 'click' listener misfires here — the DOM fires click on the nearest common
  // ancestor of mousedown/mouseup, so a press inside the card that drifts onto
  // the backdrop resolves its click to the backdrop and would dismiss. Gating on
  // the mousedown target (tracked via both pointerdown and mousedown for CEP's
  // Chromium 99, which emits only MouseEvents for real HID) fixes that.
  // anyTarget=false (modals): press AND release must both land on the backdrop
  // itself. anyTarget=true (lightbox): a genuine click on any one element (image
  // or void) closes, but a drag that starts on one element and releases on
  // another does not — so image-click-to-close survives while drag-dismiss dies.
  function dismissOnBackdrop(el, closeFn, anyTarget) {
    if (!el) return;
    var downTarget = null;
    function markDown(e) { downTarget = e.target; }
    el.addEventListener('pointerdown', markDown);
    el.addEventListener('mousedown', markDown);
    el.addEventListener('click', function (e) {
      var sameTarget = downTarget === e.target;
      var ok = anyTarget ? sameTarget : (sameTarget && e.target === el);
      downTarget = null;
      if (ok) closeFn(e);
    });
  }

  // Chat state
  var currentSessionId = null;
  // Set by clearChat(); rides the very next chat send as newConversation:true so
  // the daemon unconditionally drops its held session (Clear chat is otherwise
  // cosmetic — the daemon keeps the old session and silently resumes it).
  var pendingNewConversation = false;
  var chatBusy = false;
  var authLoggedIn = null; // null = unknown/indeterminate, true/false once daemon reports
  var claudeAvailable = null; // null = unknown; false = daemon can't find the Claude CLI
  var authPendingTimedOut = false; // defense-in-depth: see armAuthPendingTimeout below
  var chatHistory = []; // { role: 'user'|'assistant', text: string }
  // Default to Opus, Latest — pinning to an older version turned out not to
  // be cheaper, so there's no cost reason to hold back from whatever's
  // current. Settings still refreshes this against the account's real
  // availability once that response arrives.
  var currentModel = 'sonnet'; // default for new installs: Sonnet, Latest, Medium
  var currentVariant = 'standard'; // 'standard' | pinned full id
  var currentEffort = 'medium'; // low | medium | high | xhigh | max
  // Discovery reads the Claude Code credential silently (open-ACL Keychain item
  // / creds file) — no OS prompt ever fires, so there's no first-visit "Allow"
  // gate on any platform. States: pending (blank, spinner deferred) | loading
  // (spinner) | ready | retry. 'pending' is the open-window before we know
  // whether the daemon served a fresh disk cache (fast, no spinner) or must do
  // a live /v1/models fetch (slow, spinner after ~120ms) — see requestModelCatalog.
  var modelDiscoveryState = 'pending';
  var modelDiscoveryReason = null; // diagnostic only; retry copy stays generic
  var autoCheckUpdates = true;
  // Unlike autoCheckUpdates above, this is NOT panel-local
  // chat-state — it round-trips through the daemon (get_share_usage_stats /
  // set_share_usage_stats), which is the actual source of truth
  // (the per-install config file, see daemon/config-path.js). This local var
  // just mirrors the last known reply
  // so the checkbox has something to show before the first reply lands.
  var shareUsageStats = true;
  var dismissedUpdateVersion = null;
  var availableUpdateVersion = null; // independent of whether its banner was dismissed
  var enabledMcps = []; // server IDs (from `claude mcp list`) user enabled for chat
  var availableMcps = []; // [{id, displayName, status}]
  var mcpUsage = {}; // { id: { count, last } } — sends count, enables stamp recency
  var mcpListError = null; // daemon-reported error from last list_mcps
  var pendingAuthId = null; // server id with an mcp login flow in flight
  var pendingImages = []; // [{path, dataUrl, name}] — staged for next send
  var PASTE_PREFIX = 'gaffer-paste-';
  var MAX_PASTE_FILES = 10;
  var THUMB_MAX_EDGE = 512;

  // AE host info — getHostEnvironment may return either a JSON string or
  // an already-parsed object depending on CEP version.
  var hostEnv = (function () {
    try {
      var raw = cs.getHostEnvironment();
      if (typeof raw === 'string') return JSON.parse(raw);
      if (raw && typeof raw === 'object') return raw;
      return {};
    } catch (e) { return {}; }
  })();
  var rawVer = hostEnv.appVersion || '';
  var aeVersion = rawVer ? String(rawVer).split('x')[0] : 'unknown';
  console.log('Gaffer: AE version =', aeVersion, 'host =', hostEnv.appName);

  // Panel bg follows the AE UI theme (brightness slider) instead of the
  // fixed design token, so Gaffer matches native panels.
  function applyHostSkin() {
    try {
      var raw = cs.getHostEnvironment();
      var env = typeof raw === 'string' ? JSON.parse(raw) : raw;
      var c = env && env.appSkinInfo && env.appSkinInfo.panelBackgroundColor && env.appSkinInfo.panelBackgroundColor.color;
      if (!c) return;
      var triplet = Math.round(c.red) + ', ' + Math.round(c.green) + ', ' + Math.round(c.blue);
      document.documentElement.style.setProperty('--color-bg-panel', 'rgb(' + triplet + ')');
      // fader's transparent knot tracks the same color at alpha 0
      document.documentElement.style.setProperty('--color-bg-panel-0', 'rgba(' + triplet + ', 0)');
    } catch (e) { /* keep token fallback */ }
  }
  applyHostSkin();
  cs.addEventListener(CSInterface.THEME_COLOR_CHANGED_EVENT, applyHostSkin);

  // Chat scrolls behind the input area by half its height — keep the
  // --input-h var in sync as the textarea grows / paste row toggles.
  (function () {
    var area = document.querySelector('.chat-input-area');
    var row = document.querySelector('.chat-input-row');
    if (!area || !row) return;
    function syncInputH() {
      document.documentElement.style.setProperty('--input-h', area.offsetHeight + 'px');
      document.documentElement.style.setProperty('--row-h', row.offsetHeight + 'px');
    }
    syncInputH();
    if (typeof ResizeObserver !== 'undefined') {
      var ro = new ResizeObserver(syncInputH);
      ro.observe(area);
      ro.observe(row);
    }
  })();

  // Daemon auto-start state
  var daemonStartAttempted = false;
  var wasConnected = false;

  // ── Status ──

  var statusText = 'Starting...'; // what the star's colour means, for the hover label and popup

  function setStatus(state, text) {
    ledEl.className = 'led' + (state === 'connected' ? ' connected' : state === 'starting' ? ' starting' : '');
    statusText = text || state;
    renderUsage(); // the popup repeats the star and its status in words
    // Figma InputRow state matrix: offline shows a bare panel-colored
    // button + "Gaffer" placeholder; connected shows the italic prompt.
    var offline = state !== 'connected';
    chatInputEl.classList.toggle('offline', offline);
    if (chatInputRowEl) chatInputRowEl.classList.toggle('offline', offline);
    sendBtnEl.classList.toggle('offline', offline);
    // Custom placeholder span (behind the textarea), not the native attribute.
    if (chatPlaceholderEl) chatPlaceholderEl.textContent = offline ? 'Gaffer' : 'Ask Gaffer...';
    updateChatEnabled();
  }

  // ── Claude usage: ring around the status star, details in a popup ──
  // The rules and geometry are pure and live in usage-state.js.

  var usageData = null;   // last usage the daemon sent, null = none
  var usagePopupEl = document.getElementById('usagePopup');
  var SVG_NS = 'http://www.w3.org/2000/svg';

  // Updates paths in place, so a colour change fades instead of snapping.
  function drawRing(svg, spec, v) {
    var p = GafferUsage.ringPaths(spec, v);
    if (!svg.firstChild) {
      ['track', 'fill', 'marker-gap', 'marker'].forEach(function (cls) {
        ['fiveHour', 'weekly'].forEach(function (half) {
          var el = document.createElementNS(SVG_NS, 'path');
          el.setAttribute('data-half', half);
          el.setAttribute('data-part', cls);
          svg.appendChild(el);
        });
      });
    }
    for (var i = 0; i < svg.childNodes.length; i++) {
      var el = svg.childNodes[i];
      var part = el.getAttribute('data-part'), half = p[el.getAttribute('data-half')];
      el.setAttribute('d', half[part === 'marker-gap' ? 'marker' : part] || '');
      el.setAttribute('class', part + (part === 'fill' && half.state !== 'ok' ? ' ' + half.state : ''));
    }
  }

  function usageView() { return GafferUsage.view(usageData, Date.now()); }

  function usagePopupOpen() { return !!usagePopupEl && usagePopupEl.classList.contains('visible'); }

  function connectionText() {
    if (ledEl.classList.contains('connected')) return 'After Effects connected';
    if (ledEl.classList.contains('starting')) return 'After Effects starting';
    return 'After Effects disconnected';
  }

  function renderUsage() {
    if (typeof GafferUsage === 'undefined' || !usagePopupEl) return;
    var v = usageView();
    var set = function (id, text) { document.getElementById(id).textContent = text; };
    drawRing(document.getElementById('usageMini'), GafferUsage.MINI, v);
    drawRing(document.getElementById('usageLarge'), GafferUsage.LARGE, v);
    set('usagePlan', v.plan);
    set('usageMessage', v.message);
    document.getElementById('usageBody').hidden = !v.hasData;
    document.getElementById('usageKey').hidden = !(v.fiveHour && v.fiveHour.elapsed != null) && !(v.weekly && v.weekly.elapsed != null);
    set('usagePct5h', v.fiveHour ? v.fiveHour.percent : '-');
    set('usageReset5h', v.fiveHour ? v.fiveHour.resets : '-');
    set('usagePctWeek', v.weekly ? v.weekly.percent : '-');
    set('usageResetWeek', v.weekly ? v.weekly.resets : '-');
    set('usageAge', v.age);
    set('usageConn', connectionText());
    document.getElementById('usageDialStar').className = ledEl.className;
    document.getElementById('usageConnStar').className = ledEl.className;
  }

  // Which limit windows were already announced survives a panel reload.
  function warnNearLimit() {
    if (typeof GafferUsage === 'undefined') return;
    var seen = null;
    try { seen = JSON.parse(localStorage.getItem('gafferLimitWarned')); } catch (e) { /* none */ }
    var near = GafferUsage.nearLimit(usageData, Date.now(), seen);
    if (!near.toasts.length) return;
    try { localStorage.setItem('gafferLimitWarned', JSON.stringify(near.seen)); } catch (e) { /* private mode */ }
    near.toasts.forEach(function (text) { showToast('warning', text, { duration: 10000 }); });
  }

  // The daemon answers from memory when its last read is under a minute old.
  function requestUsage() {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'usage_limits' })); } catch (e) { /* ignore */ }
    }
  }

  function toggleUsagePopup(open) {
    if (!usagePopupEl || open === usagePopupOpen()) return;
    renderUsage();
    usagePopupEl.classList.toggle('visible', open);
    statusWrapEl.classList.toggle('open', open);
    statusWrapEl.setAttribute('aria-expanded', String(open));
    if (open) {
      // Sit just above the bar, wherever the MCP drawer has pushed it.
      usagePopupEl.style.bottom = (window.innerHeight - statusWrapEl.getBoundingClientRect().top + 4) + 'px';
      requestUsage();
    }
  }

  if (statusWrapEl && usagePopupEl) {
    // A mouse click must not take focus: a later key press (Escape) would then
    // mark the button as keyboard-focused.
    statusWrapEl.addEventListener('mousedown', function (e) { e.preventDefault(); });
    statusWrapEl.addEventListener('click', function (e) {
      e.preventDefault(); // inside <summary>
      toggleUsagePopup(!usagePopupOpen());
    });
    document.addEventListener('mousedown', function (e) {
      if (!usagePopupEl.contains(e.target) && !statusWrapEl.contains(e.target)) toggleUsagePopup(false);
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') toggleUsagePopup(false); });
    window.addEventListener('resize', function () { toggleUsagePopup(false); });
    window.addEventListener('focus', requestUsage);
    setInterval(requestUsage, 5 * 60000);
    // Times and pace move on by themselves between reads.
    setInterval(renderUsage, 30000);
  }

  // Chat input/send are enabled only once both the daemon is connected AND
  // (per Task 6 auth wiring) the user is not known to be signed out — an
  // indeterminate authLoggedIn (null, before the first auth_status reply)
  // must NOT lock the chat out.
  function updateChatEnabled() {
    var connected = ledEl.classList.contains('connected');
    var ok = connected && authLoggedIn !== false && !signingOut;
    var hasContent = chatInputEl.value.trim().length > 0 || replyQuotes.length > 0;
    // Custom placeholder shows only while the field is truly empty (matches
    // native placeholder semantics: any character, incl. a space, hides it).
    if (chatInputRowEl) chatInputRowEl.classList.toggle('empty', chatInputEl.value.length === 0);
    chatInputEl.disabled = !ok;                             // input: connected+auth only — preserve type-ahead while busy
    sendBtnEl.disabled = !ok || chatBusy || !hasContent;   // nothing to send = disabled (Figma send State=Disabled @ .4)
    sendBtnEl.classList.toggle('typed', hasContent);       // kept in sync as the "has content" style hook
    // NOTE: the composer's own centered/bottom-aligned text state is NOT
    // driven by hasContent — it's driven by whether the field has actually
    // wrapped to 2+ lines (see .wrapped, toggled in resizeChatInput). A
    // single typed line stays centered exactly like the placeholder.
  }

  // ── Auth ──

  var lastAuth = {}; // last auth_status payload — feeds the Settings CLI card

  // Account / API — SCAFFOLD ONLY. No real key is ever stored/handled here;
  // `key` is a static masked placeholder for visual review. status:
  // 'nokey' (no key added yet) | 'disconnected' (key present, not connected) |
  // 'connected' (key present, connected). Defaults to 'nokey' to match the
  // already-parity-verified default render (see renderApi() for the 3 states).
  var apiState = { status: 'nokey', key: 'sk-ant-…4f2a', provider: 'Bedrock' };
  // Internal preview only: the API settings scaffold is hidden in shipping UI.
  // Enable it in a development panel with:
  //   localStorage.setItem('gafferDevApiSettings', '1')
  // The audit flag also reveals it for the parity-capture harness.
  try {
    var apiSettingsItem = document.getElementById('setApiSettingsItem');
    if (apiSettingsItem) {
      apiSettingsItem.hidden = localStorage.getItem('gafferDevApiSettings') !== '1'
        && localStorage.getItem('gafferAudit') !== '1';
    }
  } catch (e) { /* localStorage blocked → keep the internal card hidden */ }
  function renderApi() {
    var keyEl = document.getElementById('setApiKey');
    var metaEl = document.getElementById('setApiMeta');
    var connectBtn = document.getElementById('setApiConnectBtn');
    var forgetBtn = document.getElementById('setApiForgetBtn');
    if (!keyEl || !metaEl || !connectBtn || !forgetBtn) return;
    if (apiState.status === 'nokey') {
      keyEl.textContent = 'Bring your API key';
      metaEl.textContent = 'From the Anthropic console';
      metaEl.classList.add('dim'); // Multiline subtitle role, #777 — see .item-sub.dim
      // Icon-only, Purpose=Default (grey) button — Figma 516:42191, Icon=Ethernet (516:44855).
      connectBtn.className = 'icon-btn';
      connectBtn.title = 'Add key';
      connectBtn.textContent = '';
      connectBtn.appendChild(icon('ethernet'));
      forgetBtn.hidden = true;
    } else {
      keyEl.textContent = apiState.key;
      metaEl.textContent = apiState.provider ? 'API • ' + apiState.provider : 'API';
      metaEl.classList.remove('dim'); // Secondary label role here, base #666 is correct
      // Connect = Purpose=Informed (blue); Disconnect = Purpose=Default (grey) — Figma 516:43487.
      connectBtn.className = apiState.status === 'connected' ? 'text-btn' : 'text-btn informed';
      connectBtn.removeAttribute('title');
      connectBtn.textContent = apiState.status === 'connected' ? 'Disconnect' : 'Connect';
      forgetBtn.hidden = false;
    }
  }
  // The full-panel takeover overlay is a TRI-STATE, mirroring the .account-slot
  // cross-fade: the persisted chat must never render as a definitive "signed in
  // and working" view while auth is still unknown (the flash-of-wrong-state
  // anti-pattern — a fresh Windows box painted a working chat, then flipped to
  // the gate once the daemon reported the CLI missing). Cover the chat until the
  // daemon confirms BOTH a valid auth session AND that Claude Code is available;
  // only then reveal chat, else show the sign-in gate.
  var authSpinnerAllowed = false;
  var authSpinnerTimer = null;
  function armAuthSpinnerDefer() {
    if (authSpinnerTimer || authSpinnerAllowed) return; // already waiting / already shown
    authSpinnerTimer = setTimeout(function () {
      authSpinnerTimer = null;
      authSpinnerAllowed = true;
      applyAuthGate();
    }, 200); // grace: a fast auth resolve reveals chat with no spinner flash
  }
  function clearAuthSpinnerDefer() {
    if (authSpinnerTimer) { clearTimeout(authSpinnerTimer); authSpinnerTimer = null; }
    authSpinnerAllowed = false;
  }
  // Defense-in-depth: authLoggedIn can in principle stay null forever — not just
  // from a slow reply, but from a daemon-side read that can never resolve either
  // way (an unreadable/corrupt credential file, a permissions error, anything
  // that isn't a clean true/false). Without this, that reads as "still checking"
  // forever and the chat cover never lifts. 8s is generous next to the normal
  // reply time (single-digit ms, no subprocess) but still short enough that a
  // real user isn't left staring at a blank panel. Timing out just falls back to
  // the ordinary sign-in gate — clicking Sign in always recovers a real session
  // regardless of why the automatic check couldn't.
  var AUTH_PENDING_TIMEOUT_MS = 8000;
  var authPendingTimeoutTimer = null;
  function armAuthPendingTimeout() {
    if (authPendingTimeoutTimer || authPendingTimedOut) return;
    authPendingTimeoutTimer = setTimeout(function () {
      authPendingTimeoutTimer = null;
      authPendingTimedOut = true;
      applyAuthGate();
    }, AUTH_PENDING_TIMEOUT_MS);
  }
  function clearAuthPendingTimeout() {
    if (authPendingTimeoutTimer) { clearTimeout(authPendingTimeoutTimer); authPendingTimeoutTimer = null; }
    authPendingTimedOut = false;
  }
  // Signing out takes the CLI a few seconds. The chat stays covered until the
  // daemon reports the outcome (an auth_status marked signOut); any other
  // auth_status in between still reads the old sign-in and is ignored.
  var signingOut = false;
  var signOutTimer = null;
  var signOutUnconfirmed = false; // next resolved status tells whether it worked
  var signInConfirming = false;   // a sign-in finished; the next status confirms it
  function startSignOut() {
    if (!ws || ws.readyState !== 1) { showToast('error', SIGN_OUT_FAILED); return; }
    signingOut = true;
    clearTimeout(signOutTimer);
    // Longer than the daemon's own limits (15s logout, then a status check).
    signOutTimer = setTimeout(function () {
      abandonSignOut();
      sendWs({ type: 'auth_status' });
    }, 40000);
    // Cover at once, before Settings closes, so the chat never shows through.
    var card = document.getElementById('signInCard');
    card.classList.add('instant');
    applyAuthGate();
    void card.offsetWidth;
    card.classList.remove('instant');
    updateChatEnabled();
    sendWs({ type: 'sign_out' });
  }
  // The outcome never came (timeout, or the daemon went away): back to "unknown"
  // so the next auth_status decides.
  function abandonSignOut() {
    if (!signingOut) return;
    clearTimeout(signOutTimer);
    signingOut = false;
    signOutUnconfirmed = true;
    authLoggedIn = null;
    applyAuthGate();
  }
  var SIGN_OUT_FAILED = 'Couldn’t sign out. Please try again.';

  function applyAuthGate() {
    var card = document.getElementById('signInCard');
    if (!card) return;
    var modal = card.querySelector('.signin-modal');
    var pending = document.getElementById('signInPending');
    // claudeAvailable may be absent on older daemons -> treat missing (null) as
    // non-blocking so a working install is never gated behind a flag it never sends.
    var signedIn = authLoggedIn === true && claudeAvailable !== false;
    var blocked = authLoggedIn === false || claudeAvailable === false || authPendingTimedOut;
    var isPending = !signedIn && !blocked; // authLoggedIn still unknown (null), and not yet timed out
    document.getElementById('signOutLabel').hidden = !signingOut;
    if (signingOut) {
      card.hidden = false;
      card.classList.add('visible');
      if (modal) modal.hidden = true;
      if (pending) pending.hidden = false;
      return;
    }
    card.hidden = false;
    card.classList.toggle('visible', !signedIn); // cover the chat unless confirmed signed-in
    if (modal) modal.hidden = !blocked;          // sign-in gate once actually blocked OR timed out
    // Spinner deferred past the grace window; blank opaque cover holds until then.
    if (pending) pending.hidden = !(isPending && authSpinnerAllowed);
    if (isPending) { armAuthSpinnerDefer(); armAuthPendingTimeout(); }
  }
  function renderAuth(s) {
    if (signingOut) {
      if (!s || !s.signOut) return;
      clearTimeout(signOutTimer);
      signingOut = false;
      signOutUnconfirmed = true;
    }
    lastAuth = s || {};
    authLoggedIn = (typeof s.loggedIn === 'boolean') ? s.loggedIn : null;
    if (typeof s.claudeAvailable === 'boolean') claudeAvailable = s.claudeAvailable;
    // Auth resolved (or moved back to unknown): cancel any pending spinner-defer
    // so a fast reply never trips a late spinner, and a later unknown window
    // re-arms fresh.
    if (authLoggedIn === true || authLoggedIn === false) { clearAccountSpinnerDefer(); clearAuthSpinnerDefer(); clearAuthPendingTimeout(); }
    applyAuthGate();
    if (authLoggedIn !== null) {
      if (authLoggedIn && signOutUnconfirmed) showToast('error', SIGN_OUT_FAILED);
      else if (authLoggedIn && signInConfirming) showToast('success', 'Signed in');
      signOutUnconfirmed = signInConfirming = false;
    }
    // The account identity now lives in the Settings modal's CLI card (fed from
    // lastAuth via syncSettings); refresh it if the modal is open.
    if (typeof settingsModalEl !== 'undefined' && settingsModalEl && tkOpen(settingsModalEl)) syncSettings();
    updateChatEnabled();
  }

  // ── Daemon auto-start ──
  //
  // Zero-dependency install (spec section 4): the daemon is <ext>/daemon/
  // daemon.mjs run by the bundled runtime <ext>/daemon/runtime/node(.exe).
  // The decisions (stamp check, first-run hash, exec bit, dev/system-node
  // probe, Windows path normalisation, env cleaning) live in the pure
  // GafferLaunch module; this file only does the I/O.

  var daemonLaunchError = null; // notice text while the launch is refused
  // Its code (runtime-damaged, runtime-missing, runtime-blocked, launch-failed):
  // Settings offers Repair while it is set (GafferUpdateState.isRepairableLaunchError).
  var daemonLaunchCode = null;
  // When the panel itself last killed the daemon (forceStopDaemonPort): a
  // SIGKILL it caused is never reported as Gatekeeper (gatekeeperKilled).
  var daemonKilledByPanelAt = 0;
  // Swap-window waits (GafferLaunch retry 'runtime-swapping': another panel's
  // updater is between its runtime renames). Bounded: after SWAP_RETRY_MAX
  // tries SWAP_RETRY_MS apart the launch resolves as before.
  var swapRetries = 0;
  var SWAP_RETRY_MAX = 6;
  var SWAP_RETRY_MS = 5000;

  function daemonLogPath() {
    return process.platform === 'win32'
      ? (process.env.TEMP || 'C:\\Windows\\Temp') + '\\gaffer-daemon.log'
      : '/tmp/gaffer-daemon.log';
  }

  function appendDaemonLog(fs, lines) {
    if (!lines || !lines.length) return;
    var stamp = new Date().toISOString();
    var text = '';
    for (var i = 0; i < lines.length; i++) text += stamp + ' Gaffer panel: ' + lines[i] + '\n';
    try { fs.appendFileSync(daemonLogPath(), text); } catch (e) { /* ignore */ }
  }

  // sha256 of a file, read in chunks so the 90 to 125 MB runtime is never held
  // in memory at once. Only called on a stamp-less first run.
  function sha256FileSync(fs, crypto, p) {
    var h = crypto.createHash('sha256');
    var fd = fs.openSync(p, 'r');
    try {
      var buf = require('buffer').Buffer.alloc(4 * 1024 * 1024); // CEP may not expose a global Buffer
      var n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(n === buf.length ? buf : buf.subarray(0, n));
    } finally { fs.closeSync(fd); }
    return h.digest('hex');
  }

  // Dev install = the panel is symlinked out of a git checkout
  // (GafferLaunch.isDevCheckout: <ext>/../.git through the kernel on macOS,
  // the realpath's parent on Windows), done synchronously because the launch
  // decision cannot wait for evalScript. A Windows dev install then runs its
  // live sources (index.js), never a stale gitignored daemon.mjs.
  function isDevCheckoutSync(fs, extPath) {
    return Launch.isDevCheckout(fs, extPath, process.platform);
  }

  function readRuntimePins(fs, daemonDir) {
    try { return JSON.parse(String(fs.readFileSync(daemonDir + '/runtime-pins.json', 'utf8'))); }
    catch (e) { return null; }
  }

  // launch = { bin, args, cwd } from Launch.resolveDaemonLaunch. Spawn shape
  // per spec: detached, log opened in append mode for stdout and stderr,
  // no console window on Windows, cleaned env. Returns the ChildProcess, or
  // null when the spawn threw (the notice is already showing).
  function launchDaemon(cp, fs, launch) {
    var env = Launch.cleanDaemonEnv(process.env, process.platform);
    var fd = fs.openSync(daemonLogPath(), 'a');
    var child;
    // A spawn that fails at exec never starts the daemon. Without a notice
    // the panel would sit on "Disconnected" with no Repair offered and
    // nothing retrying. Node reports it two ways: a synchronous throw for
    // errnos libuv cannot name (ENOEXEC, macOS EBADARCH: an x64 runtime on
    // Apple Silicon without Rosetta), or an 'error' event with no 'exit' and
    // no pid (EACCES, ENOENT).
    function spawnFailed(e) {
      var code = Launch.spawnFailureCode(e, launch.kind);
      appendDaemonLog(fs, ['daemon not launched: err:' + code + ' (' + ((e && e.code) || 'error') + ' ' + ((e && e.message) || e) + ')']);
      showLaunchError(code);
    }
    try {
      child = cp.spawn(launch.bin, launch.args, {
        cwd: launch.cwd,
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        env: env,
      });
    } catch (e) {
      console.error('Gaffer: daemon spawn threw', e);
      spawnFailed(e);
      return null;
    } finally {
      try { fs.closeSync(fd); } catch (e) { /* the child keeps its own handle */ }
    }
    child.on('error', function (e) {
      console.error('Gaffer: daemon spawn error', e);
      if (child.pid) return; // a later error on a running child (kill, ipc) is not a launch failure
      spawnFailed(e);
    });
    // Gatekeeper refusing the runtime kills it at exec (SIGKILL / 137). An
    // exit listener holds no stdio and does not keep the daemon tied to the
    // panel; any other exit keeps today's behaviour. A kill the panel made
    // (Force stop, or an updater it started) is not Gatekeeper.
    var launchedAt = Date.now();
    child.on('exit', function (code, signal) {
      if (!Launch.gatekeeperKilled({ platform: process.platform, kind: launch.kind, code: code, signal: signal, elapsedMs: Date.now() - launchedAt,
        panelKilled: daemonKilledByPanelAt >= launchedAt || !!window.__gafferUpdating })) return;
      appendDaemonLog(fs, ['daemon not running: err:runtime-blocked (runtime killed ' + (signal || 'exit ' + code) + ' ' + (Date.now() - launchedAt) + ' ms after launch, macOS Gatekeeper)']);
      showLaunchError('runtime-blocked');
    });
    child.unref();
    return child;
  }

  function showLaunchError(code) {
    daemonLaunchError = Launch.launchNotice(code);
    daemonLaunchCode = code;
    console.error('Gaffer: daemon not launched: ' + code);
    setStatus('disconnected', daemonLaunchError);
    try { showKeyedToast(UpdateState.launchErrorToast(code, daemonLaunchError)); } catch (e) { /* ignore */ }
    try { syncSettingsUpdateButton(); } catch (e) { /* ignore */ } // offers Repair
  }

  // Another panel's updater is swapping the runtime (resolveDaemonLaunch
  // retry, or err:runtime-updating from start.sh / start.ps1 on the
  // ExtendScript route): not an error, try again shortly (the "Starting
  // daemon..." status stays up). Bounded by swapRetries / SWAP_RETRY_MAX.
  function scheduleSwapRetry() {
    swapRetries++;
    setTimeout(function () {
      daemonStartAttempted = false;
      if (window.__gafferUpdating || (ws && ws.readyState === 1)) return; // ours is updating, or a daemon came up
      startDaemon();
    }, SWAP_RETRY_MS);
  }

  // Returns 'started', 'refused' (a notice is showing or about to),
  // 'retry' (swap window, a retry is scheduled), or false only when
  // CEP Node integration or GafferLaunch is unavailable (then the ExtendScript
  // route runs). Any other failure is refused with a notice: falling through
  // to the launcher scripts could bypass a runtime verdict.
  function spawnViaNode() {
    // Direct Node spawn — works on Apple Silicon AE where system.callSystem
    // silently fails.
    if (typeof require === 'undefined' || !Launch) return false;
    var cp, fs, crypto;
    try {
      cp = require('child_process');
      fs = require('fs');
      crypto = require('crypto');
    } catch (e) {
      console.error('Gaffer: CEP Node modules unavailable, using the ExtendScript route:', e);
      return false;
    }
    try {
      var extPath = cs.getSystemPath(SystemPath.EXTENSION);
      var daemonDir = extPath + '/daemon';
      var launch = Launch.resolveDaemonLaunch({
        daemonDir: daemonDir,
        platform: process.platform,
        fs: fs,
        pins: readRuntimePins(fs, daemonDir),
        env: process.env,
        detectDev: function () { return isDevCheckoutSync(fs, extPath); },
        hashFile: function (p) { return sha256FileSync(fs, crypto, p); },
        swapWaitExpired: swapRetries >= SWAP_RETRY_MAX,
      });
      appendDaemonLog(fs, launch.notes);
      if (launch.retry) {
        scheduleSwapRetry();
        return 'retry';
      }
      swapRetries = 0;
      if (launch.error) {
        // Never fall through to the ExtendScript route: its launcher would
        // reach the same verdict, and a damaged runtime must not be bypassed.
        appendDaemonLog(fs, ['daemon not launched: err:' + launch.error + (launch.reason ? ' (' + launch.reason + ')' : '')]);
        showLaunchError(launch.error);
        return 'refused';
      }
      appendDaemonLog(fs, ['launching daemon via ' + launch.kind + ': ' + launch.bin + ' ' + launch.args.join(' ') + ' (cwd ' + launch.cwd + ')']);
      var child = launchDaemon(cp, fs, launch);
      if (!child || !child.pid) {
        // The spawn failed at exec: the notice is showing already (a throw)
        // or its 'error' event shows it on the next tick. Not started.
        console.error('Gaffer: daemon spawn failed, bin=' + launch.bin);
        return 'refused';
      }
      console.log('Gaffer: daemon spawned, pid=' + child.pid + ' ' + launch.kind + ' bin=' + launch.bin);
      return 'started';
    } catch (e) {
      console.error('Gaffer: spawnViaNode failed:', e);
      appendDaemonLog(fs, ['daemon not launched: err:launch-failed (' + (e && e.message ? e.message : e) + ')']);
      showLaunchError('launch-failed');
      return 'refused';
    }
  }

  function spawnViaExtendScript() {
    // Fallback for CEP contexts without Node integration.
    var extPath = cs.getSystemPath(SystemPath.EXTENSION);
    // Once the bounded swap wait is over, the launcher skips its swap-window
    // rule (resolveDaemonLaunch's swapWaitExpired), so a stranded runtime.old
    // or runtime.new never blocks the launch forever.
    var arg = (Launch && swapRetries >= SWAP_RETRY_MAX) ? ' ' + Launch.SWAP_WAIT_EXPIRED_ARG : '';
    var jsx = '(function() {'
      + 'var isWin = $.os.indexOf("Windows") !== -1;'
      + 'var dir = "' + extPath.replace(/\\/g, '/') + '/daemon";'
      + 'if (isWin) {'
      // -NoProfile: a user profile could re-introduce NODE_OPTIONS or change
      // the PATH that start.ps1's system-node search sees. powershell -File
      // accepts the forward slashes.
      + '  return system.callSystem("powershell -NoProfile -ExecutionPolicy Bypass -File \\"" + dir + "/start.ps1\\"' + arg + '");'
      + '} else {'
      + '  return system.callSystem("bash \\"" + dir + "/start.sh\\"' + arg + '");'
      + '}'
      + '})()';
    cs.evalScript(jsx, function (result) {
      console.log('Gaffer: daemon spawn via ExtendScript: ' + result);
      // Launcher contract: pid:<N> runtime|node, or err:<code>
      // (GafferLaunch.parseLauncherOutput).
      var out;
      if (Launch) {
        out = Launch.parseLauncherOutput(result);
      } else {
        var m = String(result).match(/err:(runtime-damaged|runtime-missing|launch-failed|launch-usage)/);
        out = m ? { error: m[1] === 'launch-usage' ? 'launch-failed' : m[1] } : {};
      }
      if (out.retry) {
        // err:runtime-updating: an updater is swapping the runtime, no
        // user-facing error, the same bounded retry as the Node route.
        scheduleSwapRetry();
        return;
      }
      swapRetries = 0;
      if (out.error) showLaunchError(out.error);
    });
  }

  function startDaemon() {
    if (daemonStartAttempted) return;
    daemonStartAttempted = true;
    daemonLaunchError = null;
    daemonLaunchCode = null;
    // Shown first: a stamp-less first run hashes the runtime synchronously
    // (up to about 3 s). A refused launch replaces it with its notice.
    setStatus('starting', 'Starting daemon...');

    // Prefer Node spawn (works on Apple Silicon). Fall back to ExtendScript
    // system.callSystem only if CEP Node integration isn't available.
    var res = spawnViaNode();
    if (res === 'refused' || res === 'retry') return;
    if (!res) spawnViaExtendScript();
  }

  // ── WebSocket ──

  // ── Reply sounds — synthesized 'gaffer' cues, no asset files ──
  // Lamp-on = relay click + warm tungsten bloom (reply ready).
  // Breaker-trip = dull click + downward whump (error).
  var soundEnabled = false; // off by default; persisted in chat-history.json
  var textScale = 1; // chat reading-surface scale (A-/A+ stepper); persisted
  var TEXT_MIN = 0.8, TEXT_MAX = 1.6, TEXT_STEP = 0.1;
  var audioCtx = null;
  function ac() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }
  function noiseBurst(ctx, seconds) {
    var buf = ctx.createBuffer(1, Math.max(1, Math.floor(ctx.sampleRate * seconds)), ctx.sampleRate);
    var d = buf.getChannelData(0);
    for (var i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    var src = ctx.createBufferSource();
    src.buffer = buf;
    return src;
  }
  function playSqueakClean() {
    // SQUEAK: two friction chirps ("e-EEK") — pitch glide + fast shallow
    // vibrato + slight tremolo through a resonant band.
    var ctx = ac();
    var t = ctx.currentTime + 0.01;
    var out = ctx.createGain();
    out.gain.value = 0.42;
    out.connect(ctx.destination);
    function chirp(t0, dur, f0, f1, amp) {
      var osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(f0, t0);
      osc.frequency.exponentialRampToValueAtTime(f1, t0 + dur * 0.7);
      osc.frequency.linearRampToValueAtTime(f1 * 0.92, t0 + dur);
      var vib = ctx.createOscillator();
      vib.type = 'sine';
      vib.frequency.value = 34;
      var vibGain = ctx.createGain();
      vibGain.gain.value = f0 * 0.035;
      vib.connect(vibGain); vibGain.connect(osc.frequency);
      var bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 1300; bp.Q.value = 2.2;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(amp, t0 + 0.02);
      g.gain.setValueAtTime(amp, t0 + dur - 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      var trem = ctx.createOscillator();
      trem.type = 'sine'; trem.frequency.value = 26;
      var tremGain = ctx.createGain();
      tremGain.gain.value = amp * 0.3;
      trem.connect(tremGain); tremGain.connect(g.gain);
      osc.connect(bp); bp.connect(g); g.connect(out);
      osc.start(t0); osc.stop(t0 + dur + 0.02);
      vib.start(t0); vib.stop(t0 + dur + 0.02);
      trem.start(t0); trem.stop(t0 + dur + 0.02);
    }
    chirp(t, 0.09, 820, 1150, 0.16);
    chirp(t + 0.13, 0.2, 980, 1600, 0.2);
  }

  function playCreakTurning() {
    // TURNING CREAK: creak = SLOW stick-slip (you hear individual grabs),
    // squeak = fast. Slip pulses at ~70-170/s, rate rising with the turn
    // and sagging at the stop, ringing low inharmonic metal modes.
    var ctx = ac();
    var t = ctx.currentTime + 0.01;
    var out = ctx.createGain();
    out.gain.value = 0.5;
    out.connect(ctx.destination);
    var dur = 0.55;
    // slip source: saw at grab-rate -> waveshaped into sharp pulses
    var drive = ctx.createOscillator();
    drive.type = 'sawtooth';
    drive.frequency.setValueAtTime(70, t);
    drive.frequency.linearRampToValueAtTime(170, t + dur * 0.6); // turn speeds up
    drive.frequency.linearRampToValueAtTime(90, t + dur);        // eases to a stop
    var jit = noiseBurst(ctx, dur + 0.1);
    var jitLp = ctx.createBiquadFilter();
    jitLp.type = 'lowpass'; jitLp.frequency.value = 12;
    var jitG = ctx.createGain();
    jitG.gain.value = 26; // grabs are uneven
    jit.connect(jitLp); jitLp.connect(jitG); jitG.connect(drive.frequency);
    jit.start(t);
    var shaper = ctx.createWaveShaper();
    var curve = new Float32Array(1024);
    for (var i = 0; i < 1024; i++) {
      var x = i / 1023;
      curve[i] = x > 0.6 ? (x - 0.6) / 0.4 : 0; // wider slip pulse = audible energy
    }
    shaper.curve = curve;
    // makeup gain — sparse pulses through high-Q bands lose ~20dB
    // (measured offline: this lands peak ~0.33)
    var makeup = ctx.createGain();
    makeup.gain.value = 10;
    shaper.connect(makeup);
    // low metal body
    var modes = [[480, 8, 1.0], [1150, 12, 0.6], [2100, 16, 0.28]];
    var env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(0.55, t + 0.06);
    env.gain.setValueAtTime(0.5, t + dur - 0.08);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.08);
    env.connect(out);
    for (var m = 0; m < modes.length; m++) {
      var res = ctx.createBiquadFilter();
      res.type = 'bandpass';
      res.frequency.value = modes[m][0];
      res.Q.value = modes[m][1];
      var mg = ctx.createGain();
      mg.gain.value = modes[m][2];
      makeup.connect(res); res.connect(mg); mg.connect(env);
    }
    drive.connect(shaper);
    drive.start(t); drive.stop(t + dur + 0.05);
  }

  var WALKIE_VARIANTS = {
    a: { band: [1500, 0.6], close: 0.24, bed: 0,
         blips: [[0.035, 1560, 0.07, 0.5], [0.125, 1170, 0.09, 0.45]] },
    b: { band: [1100, 1.0], close: 0.27, bed: 0.05,
         blips: [[0.04, 1250, 0.08, 0.5], [0.14, 940, 0.1, 0.45]] },
    c: { band: [1800, 0.7], close: 0.14, bed: 0,
         blips: [[0.03, 1760, 0.06, 0.5]] },
    // d = the sign-off: c's dry radio voice but the blip steps DOWN and out,
    // so disabling reads as the inverse of c's single up-chirp.
    d: { band: [1500, 0.7], close: 0.16, bed: 0,
         blips: [[0.03, 1500, 0.05, 0.5], [0.085, 1000, 0.07, 0.42]] },
  };
  function playWalkie(variant, gainScale) {
    // WALKIE: on-set radio "copy that" — squelch opens (tiny noise puff),
    // talk-permit chirp in radio band, squelch closes.
    var v = WALKIE_VARIANTS[variant] || WALKIE_VARIANTS.a;
    var ctx = ac();
    var t = ctx.currentTime + 0.01;
    var out = ctx.createGain();
    out.gain.value = 0.4 * (gainScale || 1);
    out.connect(ctx.destination);
    // radio voicing: everything through a band-limited channel
    var radio = ctx.createBiquadFilter();
    radio.type = 'bandpass'; radio.frequency.value = v.band[0]; radio.Q.value = v.band[1];
    radio.connect(out);
    function squelch(t0, amp) {
      var n = noiseBurst(ctx, 0.03);
      var hp = ctx.createBiquadFilter();
      hp.type = 'highpass'; hp.frequency.value = 1200;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(amp, t0 + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.03);
      n.connect(hp); hp.connect(g); g.connect(radio);
      n.start(t0);
    }
    function blip(t0, freq, dur, amp) {
      var osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(amp, t0 + 0.008);
      g.gain.setValueAtTime(amp, t0 + dur - 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g); g.connect(radio);
      osc.start(t0); osc.stop(t0 + dur + 0.01);
    }
    // static bed while the channel is open (v.bed = 0 disables)
    if (v.bed) {
      var bed = noiseBurst(ctx, v.close + 0.03);
      var bedLp = ctx.createBiquadFilter();
      bedLp.type = 'lowpass'; bedLp.frequency.value = 3000;
      var bedG = ctx.createGain();
      bedG.gain.setValueAtTime(0.0001, t);
      bedG.gain.linearRampToValueAtTime(v.bed, t + 0.01);
      bedG.gain.setValueAtTime(v.bed, t + v.close);
      bedG.gain.exponentialRampToValueAtTime(0.0001, t + v.close + 0.03);
      bed.connect(bedLp); bedLp.connect(bedG); bedG.connect(radio);
      bed.start(t);
    }
    squelch(t, 0.5); // channel opens
    for (var b = 0; b < v.blips.length; b++) {
      blip(t + v.blips[b][0], v.blips[b][1], v.blips[b][2], v.blips[b][3]);
    }
    squelch(t + v.close, 0.35); // channel closes
  }

  function playBreakerTrip() {
    var ctx = ac();
    var t = ctx.currentTime + 0.01;
    var out = ctx.createGain();
    out.gain.value = 0.5;
    out.connect(ctx.destination);
    // dull contact click (+ a quieter bounce)
    for (var c = 0; c < 2; c++) {
      var click = noiseBurst(ctx, 0.01);
      var lpc = ctx.createBiquadFilter();
      lpc.type = 'lowpass'; lpc.frequency.value = 900;
      var cg = ctx.createGain();
      var ct = t + c * 0.055;
      cg.gain.setValueAtTime(c === 0 ? 0.45 : 0.18, ct);
      cg.gain.exponentialRampToValueAtTime(0.001, ct + 0.014);
      click.connect(lpc); lpc.connect(cg); cg.connect(out);
      click.start(ct);
    }
    // power-down whump — falling sine, closing filter
    var osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(150, t + 0.01);
    osc.frequency.exponentialRampToValueAtTime(60, t + 0.2);
    var lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(600, t + 0.01);
    lp.frequency.exponentialRampToValueAtTime(120, t + 0.22);
    var g = ctx.createGain();
    g.gain.setValueAtTime(0.32, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(lp); lp.connect(g); g.connect(out);
    osc.start(t + 0.01); osc.stop(t + 0.3);
  }
  // Walkie rolls: A carries the cue, B answers once every 4th play so the
  // radio doesn't wear a groove in your ear.
  var walkiePlays = 0;
  function playWalkieRolling() {
    walkiePlays++;
    playWalkie(walkiePlays % 4 === 0 ? 'b' : 'a');
  }
  var SOUND_CANDIDATES = [
    { id: 'walkie', label: 'Walkie', play: playWalkieRolling },
    { id: 'creak', label: 'Drunk Gaffer', play: playCreakTurning },
    { id: 'squeak', label: 'Hot Points', play: playSqueakClean },
  ];
  var soundVariant = 'squeak'; // Hot Points — default cue; persisted selection
  // quiet radio tick for MCP tile enable/disable — direct interaction
  // feedback, so it plays regardless of panel focus (still respects the
  // Sound toggle)
  function playMcpTick(on) {
    if (!soundEnabled) return;
    // key-up (c) when enabling, sign-off (d) when disabling
    try { playWalkie(on ? 'c' : 'd', 0.11); } catch (e) { /* audio unavailable */ }
  }
  function playSelectedCue() {
    var c = SOUND_CANDIDATES[0];
    for (var i = 0; i < SOUND_CANDIDATES.length; i++) if (SOUND_CANDIDATES[i].id === soundVariant) c = SOUND_CANDIDATES[i];
    c.play();
  }
  // unattended cap: after 3 cues with zero user activity the panel goes
  // quiet — nobody's machine squeaks all night. Any focus/click/keypress
  // re-arms it.
  var unattendedCues = 0;
  window.addEventListener('focus', function () { unattendedCues = 0; });
  document.addEventListener('pointerdown', function () { unattendedCues = 0; });
  document.addEventListener('keydown', function () { unattendedCues = 0; });
  // Honest caret: the field should look "ready to type" only when the panel
  // actually OWNS the keyboard, which is NOT the same as document.hasFocus().
  // Verified in AE: after an OS app-switch back (Cmd+Tab to AE), hasFocus()
  // reports true and the field stays activeElement, but AE keeps the keyboard
  // until you CLICK the panel — typed keys never reach the webview (zero
  // keydowns captured; they fire AE tool shortcuts instead). registerKeyEvents-
  // Interest doesn't work in CEP 12, so panel JS cannot reclaim the keyboard.
  // So we gate the caret on real keyboard ownership: a genuine pointerdown or
  // keydown that reaches the webview proves the keyboard is ours; losing window
  // focus clears it, and a mere return does NOT restore it (only a click/keys
  // that actually arrive do). That keeps the caret honest — hidden after an
  // app-switch, cueing "click to type", instead of a false ready cue. We toggle
  // body.window-blurred (CSS hides the caret) rather than blurring the field.
  var hasKeyboard = false;
  var lastFocusedAt = 0;
  try { if (document.hasFocus()) { hasKeyboard = true; lastFocusedAt = Date.now(); } } catch (e) { /* leave false */ }
  function syncCaret() { document.body.classList.toggle('window-blurred', !hasKeyboard); }
  // Real input reaching the webview = the panel owns the keyboard. (After an
  // app-switch these never fire until the user clicks in — exactly the signal.)
  // CEP's Chromium 99 delivers real MouseEvents (mousedown) + touch for HID
  // input, NOT PointerEvents, so mousedown/touchstart are the load-bearing ones;
  // pointerdown is kept for completeness. keydown covers keyboard-first focus.
  function claimKeyboard() { hasKeyboard = true; lastFocusedAt = Date.now(); syncCaret(); }
  ['mousedown', 'touchstart', 'pointerdown', 'keydown'].forEach(function (evt) {
    document.addEventListener(evt, claimKeyboard, true);
  });
  // Surrender the keyboard only on SUSTAINED focus loss. The first click into an
  // inactive panel fires a focus->mousedown->blur->focus flurry in ~10ms (the
  // window 'blur' event is spurious mid-handshake), so clearing on 'blur' wiped
  // the ownership the click just set (caret needed a second click). Instead a
  // poll clears it only after hasFocus() has stayed false past a short grace,
  // which the 10ms flurry never reaches but a real click-out / app-switch does.
  // The poll is also the only reliable signal for an app-switch, which fires no
  // blur/visibilitychange at all (panel stays visible, just unfocused).
  var BLUR_GRACE_MS = 250;
  setInterval(function () {
    var focused = true;
    try { focused = document.hasFocus(); } catch (e) { /* assume focused */ }
    var now = Date.now();
    if (focused) lastFocusedAt = now;
    else if (hasKeyboard && now - lastFocusedAt > BLUR_GRACE_MS) hasKeyboard = false;
    syncCaret();
  }, 120);
  syncCaret(); // seed from real state
  function playReplySound(kind) {
    if (!soundEnabled) return;
    // the cue exists for when you're elsewhere — silent while focused
    try { if (document.hasFocus()) return; } catch (e) { /* play anyway */ }
    if (unattendedCues >= 3) return;
    unattendedCues++;
    try { kind === 'error' ? playBreakerTrip() : playSelectedCue(); } catch (e) { /* audio unavailable */ }
  }
  // preview hook (drawer toggle + tuning sessions) — bypasses the focus
  // gate but still respects the Sound toggle
  window.__gafferSound = function (kind) {
    if (!soundEnabled) return;
    try {
      if (kind === 'error') { playBreakerTrip(); return; }
      for (var i = 0; i < SOUND_CANDIDATES.length; i++) {
        if (SOUND_CANDIDATES[i].id === kind) { SOUND_CANDIDATES[i].play(); return; }
      }
      playSelectedCue();
    } catch (e) {}
  };

  // ── Chat persistence (via ExtendScript file I/O) ──

  // Scope history by AE version so two AE instances' panels no longer overwrite
  // each other's transcript in the shared extension folder (multi-panel isolation;
  // the daemon keys chat state by the same aeVersion). The legacy single file is
  // read once as a fallback so upgrading users don't lose their history — new
  // saves always go to the scoped file.
  var chatFilePath = cs.getSystemPath(SystemPath.EXTENSION) + '/chat-history-'
    + String(aeVersion).replace(/[^a-zA-Z0-9._-]/g, '_') + '.json';
  var legacyChatFilePath = cs.getSystemPath(SystemPath.EXTENSION) + '/chat-history.json';

  function saveChat() {
    var data = JSON.stringify({
      messages: chatHistory,
      sessionId: currentSessionId,
      model: currentModel,
      variant: currentVariant,
      effort: currentEffort,
      autoCheckUpdates: autoCheckUpdates,
      soundEnabled: soundEnabled,
      soundVariant: soundVariant,
      textScale: textScale,
      dismissedUpdateVersion: dismissedUpdateVersion,
      enabledMcps: enabledMcps,
      mcpUsage: mcpUsage,
      tileState: tileState,
    });
    // Prefer Node fs — handles large payloads (image dataUrls) reliably.
    // Fall back to ExtendScript File I/O for legacy CEP without mixed-context.
    if (typeof require !== 'undefined') {
      try {
        require('node:fs').writeFileSync(chatFilePath, data, 'utf8');
        return;
      } catch (e) { /* fall through */ }
    }
    var escaped = data.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    var jsx = "(function() {"
      + "var f = new File('" + chatFilePath.replace(/'/g, "\\'") + "');"
      + "f.open('w'); f.write('" + escaped + "'); f.close();"
      + "return 'ok';"
      + "})()";
    cs.evalScript(jsx);
  }

  function restoreChat(onRestored) {
    // Node-backed CEP restores synchronously, but the legacy ExtendScript
    // route is asynchronous. Both must report completion so we can enable
    // text-scale animation only after the saved scale and transcript have
    // reached their first stable layout.
    var restored = false;
    function finishRestore() {
      if (restored) return;
      restored = true;
      syncEmptyState();
      if (typeof onRestored === 'function') onRestored();
    }
    function applyData(data) {
        // Restore settings (text size, sound, model, ...) even with no chat
        // history — they must not depend on messages existing.
        if (!data) return;
        currentSessionId = data.sessionId || null;
        chatHistory = data.messages || [];
        if (data.model) {
          currentModel = data.model;
          updateModelSelect();
          // Restoring a model must re-resolve the per-model effort list —
          // otherwise the dot count stays whatever the pre-restore default
          // was until the next 'models' message happens to arrive.
          applyEffortsForModel();
        }
        // (Legacy modelDiscoveryIntroduced/Consent markers are ignored now —
        // there's no first-visit gate; discovery always starts at 'loading'.)
        if (data.variant) {
          // migrate the short-lived 'latest' naming, and the removed 1M
          // toggle — a saved '1m' collapses to 'standard', a saved pinned
          // id loses its old '[1m]' suffix (that model's real window is
          // used automatically now, no per-conversation opt-in).
          currentVariant = data.variant === 'latest' || data.variant === '1m' ? 'standard'
            : data.variant.replace(/\[1m\]$/, '');
          updateVariantSelect();
        }
        if (data.effort) {
          currentEffort = data.effort;
        }
        // Always (re)render once model/effort restore is settled, even if
        // data.model/data.effort were both absent — keeps the dot count and
        // active dot consistent with currentModel/currentEffort as restored.
        renderEffort();
        if (typeof data.autoCheckUpdates === 'boolean') {
          autoCheckUpdates = data.autoCheckUpdates;
          var acEl = document.getElementById('setAutoCheck'); if (acEl) acEl.checked = autoCheckUpdates;
        }
        if (typeof data.soundEnabled === 'boolean') {
          soundEnabled = data.soundEnabled;
          var soEl = document.getElementById('setSoundOn'); if (soEl) soEl.checked = soundEnabled;
        }
        if (typeof data.soundVariant === 'string') {
          soundVariant = data.soundVariant;
          if (soundVariant.indexOf('walkie') === 0) soundVariant = 'walkie';
          if (soundVariant === 'barn-door' || soundVariant === 'tape' || soundVariant === 'c47' || soundVariant === 'scrim') soundVariant = 'squeak';
          soundSelect.update();
        }
        if (typeof data.textScale === 'number') {
          textScale = data.textScale;
          applyTextScale();
        }
        if (typeof data.dismissedUpdateVersion === 'string' && data.dismissedUpdateVersion) {
          // Remember only WHICH banner the user dismissed, so a completed check
          // can keep that banner suppressed. Do NOT resurrect availability from
          // it: the Update CTA must appear only after a fresh check confirms a
          // newer release (unknown != update-available, same rule as the
          // account card / model discovery). Seeding availableUpdateVersion here
          // flashed the Settings Update CTA on every reload until the async
          // check (or dev-detect) resolved. The commit-keyed field that
          // pre-0.11 panels saved is ignored on purpose.
          dismissedUpdateVersion = data.dismissedUpdateVersion;
        }
        if (Array.isArray(data.enabledMcps)) {
          enabledMcps = data.enabledMcps.slice();
        }
        if (data.mcpUsage && typeof data.mcpUsage === 'object') {
          mcpUsage = data.mcpUsage;
        }
        if (data.tileState && typeof data.tileState === 'object') {
          tileState = {
            last: Array.isArray(data.tileState.last) ? data.tileState.last.filter(function (x) { return typeof x === 'string'; }).slice(0, 8) : [],
            used: (data.tileState.used && typeof data.tileState.used === 'object') ? data.tileState.used : {}
          };
        }
        for (var i = 0; i < chatHistory.length; i++) {
          var msg = chatHistory[i];
          if (msg.role === 'user') {
            chatMessagesEl.appendChild(buildUserMessageEl(msg.text, msg.images, msg.quotes));
          } else {
            var div = document.createElement('div');
            div.className = 'chat-msg assistant';
    div.setAttribute('data-fig', '176:931'); // Bubble role=assistant
            var textSpan = document.createElement('span');
            textSpan.className = 'msg-text';
            textSpan.dataset.raw = msg.text;
            textSpan.innerHTML = renderMarkdown(msg.text);
            div.appendChild(textSpan);
            addCopyButton(div);
            chatMessagesEl.appendChild(div);
          }
        }
        scrollToBottom();
        pinBottomThroughImageLoads(); // images load after this; re-pin as they do
    }

    // Prefer Node fs — handles large payloads (image dataUrls) reliably.
    if (typeof require !== 'undefined') {
      try {
        var fs = require('node:fs');
        // Scoped file wins; else migrate once from the legacy shared file.
        var readPath = fs.existsSync(chatFilePath) ? chatFilePath
          : (fs.existsSync(legacyChatFilePath) ? legacyChatFilePath : null);
        if (readPath) {
          var raw = fs.readFileSync(readPath, 'utf8');
          if (raw) applyData(JSON.parse(raw));
        }
        finishRestore();
        return;
      } catch (e) { /* fall through to ExtendScript */ }
    }

    var jsx = "(function() {"
      + "var f = new File('" + chatFilePath.replace(/'/g, "\\'") + "');"
      + "if (!f.exists) f = new File('" + legacyChatFilePath.replace(/'/g, "\\'") + "');"
      + "if (!f.exists) return '';"
      + "f.open('r'); var d = f.read(); f.close();"
      + "return d;"
      + "})()";
    cs.evalScript(jsx, function (result) {
      if (!result || result === 'undefined' || result === 'EvalScript_ErrMessage') {
        finishRestore();
        return;
      }
      try {
        applyData(JSON.parse(result));
      } catch (e) { /* corrupt data, ignore */ }
      finishRestore();
    });
  }

  function truncate(str, len) {
    if (!str) return '';
    return str.length > len ? str.substring(0, len) + '...' : str;
  }

  // Swap the copy icon for a check for 1.5s
  function copyFeedback(btn) {
    btn.innerHTML = '';
    btn.appendChild(icon('check'));
    setTimeout(function () {
      btn.innerHTML = '';
      btn.appendChild(icon('copy'));
    }, 1500);
  }

  function evalScriptAsync(code) {
    return new Promise(function (resolve) {
      cs.evalScript(code, function (result) {
        if (result === 'EvalScript_ErrMessage') {
          resolve({ ok: false, error: 'EvalScript error', line: null });
        } else {
          resolve(result);
        }
      });
    });
  }

  function handleMessage(evt) {
    try {
      var msg = JSON.parse(evt.data);

      // ── Typed messages (chat protocol) ──
      if (msg.type === 'chat_chunk') {
        appendChatChunk(msg.text);
        return;
      }
      if (msg.type === 'chat_result') {
        // Final full result — only use if no chunks were streamed
        var el = document.getElementById('currentResponse');
        if (el && el.textContent === '') {
          el.textContent = msg.text;
        }
        return;
      }
      if (msg.type === 'chat_tool_use') {
        showToolStatus(msg.tool, msg.status, msg.id);
        return;
      }
      if (msg.type === 'chat_done') {
        finalizeChatResponse(msg.sessionId);
        return;
      }
      if (msg.type === 'chat_error') {
        showChatError(msg.error, msg.limit);
        return;
      }
      if (msg.type === 'chat_event') {
        // runJSXLoop progress folds onto the running tool pill (tooltip), not a
        // separate chat item. Everything else is a normal chat notice.
        if (msg.event === 'jsx_loop_progress') { updateLoopProgress(msg.message); return; }
        // The summarise-and-restart fallback resets the daemon's session (the
        // event carries sessionId: null); drop our copy of the id so we stop
        // echoing the dead one back, and save it so a reload does not bring it
        // back. The daemon refuses it too, but keep the panel's state honest. An
        // in-place compaction keeps the same session and sends no sessionId.
        if (msg.event === 'compacted' && msg.sessionId === null) { currentSessionId = null; saveChat(); }
        showChatNotice(msg.message || msg.event);
        return;
      }
      if (msg.type === 'daemon_reloading') {
        // Dev auto-reload: the daemon is stepping aside for updated code; the
        // onclose handler relaunches it and we reconnect. Surfaced as a neutral
        // toast (refresh action icon) rather than a chat notice.
        showToast('neutral', msg.message || 'Reloading Gaffer for updated code…', { actionIcon: 'refresh', actionTitle: 'Reloading' });
        return;
      }
      if (msg.type === 'models') {
        // Fresh daemon response for a Settings-open request. Options only
        // become visible after a successful live response; no historical
        // model list is kept as an entitlement fallback.
        applyModelOptions(msg);
        return;
      }
      if (msg.type === 'mcps') {
        // carry icons over from the previous list so a refresh never
        // regresses a tile to its monogram fallback
        var prev = {};
        availableMcps.forEach(function (s) { prev[s.id] = s; });
        (msg.servers || []).forEach(function (s) {
          var p = prev[s.id];
          if (p && !s.icon && p.icon) s.icon = p.icon;
        });
        availableMcps = msg.servers || [];
        mcpListError = msg.error || null;
        renderMcpList();
        return;
      }
      if (msg.type === 'mcp_auth_done') {
        pendingAuthId = null;
        if (!msg.ok) showChatNotice('MCP auth failed: ' + (msg.error || 'unknown error'));
        requestMcpList(); // status may have changed either way
        return;
      }
      if (msg.type === 'mcp_icons') {
        // background favicon fetches — merge and re-render
        availableMcps.forEach(function (s) {
          if (msg.icons && msg.icons[s.id]) s.icon = msg.icons[s.id];
        });
        renderMcpList();
        return;
      }
      if (msg.type === 'auth_status') { renderAuth(msg); return; }
      if (msg.type === 'usage_limits') { usageData = msg.usage || null; renderUsage(); warnNearLimit(); return; }
      if (msg.type === 'share_usage_stats') {
        shareUsageStats = !!msg.enabled;
        var suEl = document.getElementById('setShareUsageStats');
        if (suEl) suEl.checked = shareUsageStats;
        return;
      }
      if (msg.type === 'sign_in_started') {
        document.getElementById('signInProgress').hidden = false;
        document.getElementById('signInError').hidden = true;
        var sic = document.getElementById('signInClaude'); if (sic) sic.disabled = true;
        var sico = document.getElementById('signInConsole'); if (sico) sico.disabled = true;
        return;
      }
      if (msg.type === 'sign_in_done') {
        document.getElementById('signInProgress').hidden = true;
        var sic2 = document.getElementById('signInClaude'); if (sic2) sic2.disabled = false;
        var sico2 = document.getElementById('signInConsole'); if (sico2) sico2.disabled = false;
        signInConfirming = !!msg.ok;
        signOutUnconfirmed = false;
        if (!msg.ok) { var e = document.getElementById('signInError'); e.hidden = false;
          e.textContent = msg.error === 'timeout' ? 'Sign-in timed out — try again.'
            : msg.error === 'cancelled' ? '' : ('Sign-in failed: ' + (msg.error || 'unknown')); }
        return;
      }

      // ── Legacy: JSX execution request (no type field) ──
      if (!msg.id || !msg.code) return;
      // Debug rows hidden by default (user decision) — enable with
      // localStorage.setItem('gafferDebug', '1') in the panel console.
      var debugRows = false;
      try { debugRows = localStorage.getItem('gafferDebug') === '1'; } catch (e) {}
      lastJsxEl.textContent = truncate(msg.code, 80);
      lastJsxEl.hidden = !debugRows;

      evalScriptAsync(msg.code).then(function (result) {
        lastResultEl.textContent = truncate(typeof result === 'string' ? result : JSON.stringify(result), 80);
        lastResultEl.hidden = !debugRows;
        var response;
        if (typeof result === 'object' && result.ok === false) {
          response = JSON.stringify({ id: msg.id, ok: false, error: result.error, line: result.line });
        } else {
          response = JSON.stringify({ id: msg.id, result: result });
        }
        ws.send(response);
      });
    } catch (e) {
      console.error('Gaffer: message handler error', e);
    }
  }

  // The daemon writes <user data>/Gaffer/bridge-token on every start; read it
  // fresh on every connection attempt so a restarted daemon is picked up.
  // Node fs first, CEP's own file API when Node integration is missing (the
  // ExtendScript-launched daemon route).
  function readBridgeToken() {
    if (!BridgeAuth) return null;
    var path;
    try { path = BridgeAuth.tokenPath(cs.getSystemPath(SystemPath.USER_DATA)); } catch (e) { return null; }
    try {
      // Read through one open file handle so the ownership check and the read
      // are about the same file.
      var fs = require('fs');
      var fd = fs.openSync(path, 'r');
      try {
        var st = fs.fstatSync(fd);
        if (!BridgeAuth.tokenFileTrusted(st, typeof process.getuid === 'function' ? process.getuid() : undefined, process.platform)) return null;
        var tok = BridgeAuth.parseToken(fs.readFileSync(fd, 'utf8'));
        if (tok) return tok;
      } finally { fs.closeSync(fd); }
    } catch (e) { /* no Node integration, or no file: try CEP's API */ }
    try {
      var r = window.cep && window.cep.fs && window.cep.fs.readFile(path);
      if (r && r.err === 0) return BridgeAuth.parseToken(r.data);
    } catch (e) { /* fall through */ }
    return null;
  }

  function randomNonceHex() {
    var bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }

  // The daemon proved itself: the connection is live. This is everything the
  // old onopen did, now gated on the proof.
  // Drop the "reload / repair" notice once a connection is trusted again.
  function clearBridgeNotice() {
    if (daemonLaunchCode !== 'bridge-auth' && daemonLaunchCode !== 'bridge-old-daemon') return;
    daemonLaunchCode = null;
    daemonLaunchError = null;
    try { if (keyedToasts.daemon) keyedToasts.daemon.dismiss(); } catch (e) { /* already gone */ }
    try { syncSettingsUpdateButton(); } catch (e) { /* ignore */ }
  }

  function onBridgeTrusted(sock) {
    ws = sock;
    if (bridgeRetry) bridgeRetry.onTrusted();
    clearBridgeNotice();
    console.log('Gaffer: connected to daemon as AE ' + aeVersion);
    // Register with daemon so it can route by AE version
    try {
      ws.send(JSON.stringify({ type: 'register', aeVersion: aeVersion }));
    } catch (e) { /* ignore */ }
    setStatus('connected', 'Connected');
    wasConnected = true;
    reconnectDelay = 1000;
    requestMcpList();
    // Fetch auth on connect so the account card, the model-section gate, and
    // the sign-in overlay all reflect the real CLI session (otherwise lastAuth
    // stays empty and the card is stuck on "Signed out" even when logged in).
    // This runs `claude auth status --json` via the CLI binary, which reads
    // its own credential (no Keychain prompt observed) — distinct from the
    // daemon reading the credential directly for model discovery, which is
    // still deferred behind the explicit Settings "Allow".
    abandonSignOut(); // a new connection never hears the end of an old sign-out
    try { ws.send(JSON.stringify({ type: 'auth_status' })); } catch (e) { /* ignore */ }
    requestUsage();
    // The empty state shows the Settings model control, which stays hidden until
    // the catalog arrives: ask once per connect instead of waiting for Settings.
    emptyCatalogAsked = false;
    requestEmptyCatalog();
  }

  function connect() {
    var sock;
    try {
      sock = new WebSocket(WS_URL);
    } catch (e) {
      console.error('Gaffer: WebSocket constructor error', e);
      scheduleReconnect();
      return;
    }
    var hs = BridgeAuth ? BridgeAuth.createHandshake({ token: readBridgeToken(), randomHex: randomNonceHex }) : null;
    var opened = false;
    var timer = null;
    var authFailed = false;

    function failHandshake(reason) {
      if (authFailed) return;
      authFailed = true;
      clearTimeout(timer);
      console.warn('Gaffer: daemon connection not authenticated (' + reason + ')');
      try { sock.close(); } catch (e) { /* ignore */ }
    }

    sock.onopen = function () {
      opened = true;
      // Not connected yet: nothing is sent or shown until the daemon proves it
      // knows the token. A listener that cannot (or an older daemon without
      // authentication) never answers, so give it a short deadline.
      timer = setTimeout(function () { if (!(hs && hs.state() === 'trusted')) failHandshake('timeout'); },
        BridgeAuth ? BridgeAuth.HANDSHAKE_TIMEOUT_MS : 3000);
    };

    sock.onmessage = function (evt) {
      if (!hs || authFailed) return;
      var r;
      try { r = hs.handle(evt.data); } catch (e) { failHandshake('error'); return; }
      if (r.send) { try { sock.send(r.send); } catch (e) { /* ignore */ } }
      if (r.failed) { failHandshake(r.failed); return; }
      if (r.trusted) { clearTimeout(timer); onBridgeTrusted(sock); }
      if (r.deliver !== null) handleMessage({ data: r.deliver });
    };

    sock.onclose = function () {
      clearTimeout(timer);
      var wasTrusted = !!(hs && hs.state() === 'trusted');
      // Only a connection that opened and never got trusted counts as an
      // authentication failure (a refused connection just means no daemon yet).
      if (opened && !wasTrusted && !window.__gafferUpdating) {
        var verdict = bridgeRetry ? bridgeRetry.onAuthFailure() : { reread: false, giveUp: true };
        if (verdict.giveUp) {
          // Two failures in a row with a freshly read token: say what to do
          // (an older daemon still running gets its own message) and keep
          // trying slowly, so it recovers by itself once the cause is fixed.
          showLaunchError(BridgeAuth.giveUpCode(hs.state()));
          setTimeout(function () { connect(); }, BridgeAuth.SLOW_RETRY_MS);
          return;
        }
        scheduleReconnect(); // reads the token file again
        return;
      }
      console.log('Gaffer: disconnected from daemon');
      setStatus('disconnected', daemonLaunchError || 'Disconnected');
      // If daemon crashed after being connected, allow restart
      if (wasConnected) {
        daemonStartAttempted = false;
        wasConnected = false;
      }
      // never respawn the daemon while an update is replacing its files —
      // a half-copied daemon grabs the port and locks node_modules
      if (!daemonStartAttempted && !window.__gafferUpdating) startDaemon();
      scheduleReconnect();
    };

    sock.onerror = function () {
      // onclose fires after onerror
    };
  }

  function scheduleReconnect() {
    setTimeout(function () {
      reconnectDelay = Math.min(reconnectDelay * 2, maxDelay);
      connect();
    }, reconnectDelay);
  }

  // ── Image paste/drop ──

  function tmpDir() {
    try { return require('os').tmpdir(); } catch (e) {}
    return process && process.platform === 'win32'
      ? (process.env.TEMP || 'C:\\Windows\\Temp')
      : '/tmp';
  }

  function joinPath(dir, name) {
    try { return require('path').join(dir, name); } catch (e) {}
    var sep = process && process.platform === 'win32' ? '\\' : '/';
    return dir.replace(/[\\\/]+$/, '') + sep + name;
  }

  function pruneOldPastes() {
    try {
      var fs = require('node:fs');
      var dir = tmpDir();
      var entries = fs.readdirSync(dir)
        .filter(function (f) { return f.indexOf(PASTE_PREFIX) === 0; })
        .sort();
      while (entries.length > MAX_PASTE_FILES) {
        var oldest = entries.shift();
        try { fs.unlinkSync(joinPath(dir, oldest)); } catch (e) {}
      }
    } catch (e) { /* ignore */ }
  }

  function makeThumbnail(blob, maxEdge, cb) {
    var url = URL.createObjectURL(blob);
    var img = new Image();
    img.onload = function () {
      var w = img.width, h = img.height;
      var scale = Math.min(1, maxEdge / Math.max(w, h));
      var cw = Math.max(1, Math.round(w * scale));
      var ch = Math.max(1, Math.round(h * scale));
      var canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
      var dataUrl;
      try { dataUrl = canvas.toDataURL('image/jpeg', 0.7); }
      catch (e) { dataUrl = canvas.toDataURL('image/png'); }
      URL.revokeObjectURL(url);
      cb(dataUrl);
    };
    img.onerror = function () { URL.revokeObjectURL(url); cb(null); };
    img.src = url;
  }

  function extForMime(mime) {
    if (mime === 'image/jpeg') return 'jpg';
    if (mime === 'image/gif') return 'gif';
    if (mime === 'image/webp') return 'webp';
    return 'png';
  }

  function handleImageBlob(blob) {
    if (!blob) return;
    if (typeof require === 'undefined') {
      console.warn('Gaffer: require unavailable, cannot save pasted image');
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var fs = require('node:fs');
        var bytes = new Uint8Array(reader.result);
        var ext = extForMime(blob.type);
        var fname = PASTE_PREFIX + Date.now() + '-' + Math.floor(Math.random() * 1000) + '.' + ext;
        var p = joinPath(tmpDir(), fname);
        fs.writeFileSync(p, Buffer.from(bytes));
        makeThumbnail(blob, THUMB_MAX_EDGE, function (dataUrl) {
          pendingImages.push({ path: p, dataUrl: dataUrl || '', name: blob.name || ('paste.' + ext) });
          renderPendingImages();
          pruneOldPastes();
        });
      } catch (e) {
        console.error('Gaffer: handleImageBlob failed', e);
      }
    };
    reader.readAsArrayBuffer(blob);
  }

  function renderPendingImages() {
    if (!pastePreviewRowEl) return;
    pastePreviewRowEl.innerHTML = '';
    for (var i = 0; i < pendingImages.length; i++) {
      (function (idx, item) {
        var chip = document.createElement('div');
        chip.className = 'paste-chip';
        chip.title = item.name || 'image';
        // Figma itemReverseZIndex: earlier chip's overhanging X paints
        // above the next chip
        chip.style.zIndex = String(MAX_PASTE_FILES - idx);
        var img = document.createElement('img');
        if (isImageDataUrl(item.dataUrl)) img.src = item.dataUrl;
        img.addEventListener('click', function () { openLightbox(item.dataUrl); });
        var x = icon('close', 'paste-chip-x');
        x.addEventListener('click', function (e) {
          e.stopPropagation();
          pendingImages.splice(idx, 1);
          renderPendingImages();
        });
        chip.appendChild(img);
        chip.appendChild(x);
        pastePreviewRowEl.appendChild(chip);
      })(i, pendingImages[i]);
    }
  }

  function openLightbox(dataUrl) {
    if (!lightboxEl || !lightboxImgEl || !isImageDataUrl(dataUrl)) return;
    lightboxImgEl.src = dataUrl;
    tkShow(lightboxEl);
  }

  function closeLightbox() {
    if (!lightboxEl || !lightboxImgEl) return;
    tkHide(lightboxEl); // src is overwritten on next open; keep it for the fade-out
  }

  if (lightboxEl) {
    dismissOnBackdrop(lightboxEl, closeLightbox, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && tkOpen(lightboxEl)) closeLightbox();
    });
  }

  // In-panel replacement for native alert() — native OS alerts look out of
  // place inside the panel chrome. showModal(message, opts) sets the text,
  // unhides the modal, and resolves via opts.onClose when dismissed (OK
  // click, backdrop click, or Esc). opts: { title, okLabel, onClose }.
  var alertModalOnClose = null;
  var alertModalOnConfirm = null;
  var alertModalOnOk = null; // single-button action: runs on the OK button only, not on backdrop/Esc
  var alertModalOnCancel = null; // secondary-button action: runs on the Cancel button only, not on backdrop/Esc
  var alertModalDontShowKey = null; // active "don't show again" key; suppressed only when the user proceeds

  // Per-modal "don't show again" — suppressed keys persist in localStorage so a
  // later showModal({ dontShowAgain: { key } }) skips the dialog and proceeds.
  function readSuppressedModals() {
    try { return JSON.parse(localStorage.getItem('gafferSuppressedModals') || '[]') || []; } catch (e) { return []; }
  }
  function isModalSuppressed(key) { return readSuppressedModals().indexOf(key) !== -1; }
  function suppressModal(key) {
    try {
      var a = readSuppressedModals();
      if (a.indexOf(key) === -1) { a.push(key); localStorage.setItem('gafferSuppressedModals', JSON.stringify(a)); }
    } catch (e) { /* storage blocked → just don't persist */ }
  }
  function clearSuppressedModals() { try { localStorage.removeItem('gafferSuppressedModals'); } catch (e) {} }
  function hasSuppressedModals() { return readSuppressedModals().length > 0; }

  // Bind the last two words with a non-breaking space so a single word can never
  // hang alone on the final line (a "widow"). Ch99 has no text-wrap:balance/pretty,
  // so this is the only reliable widow guard for modal body copy.
  function noWidow(s) {
    s = String(s == null ? '' : s);
    var i = s.replace(/\s+$/, '').lastIndexOf(' ');
    return i === -1 ? s : s.slice(0, i) + ' ' + s.slice(i + 1);
  }

  function showModal(message, opts) {
    opts = opts || {};
    if (!alertModalEl || !alertModalBodyEl || !alertModalOkEl) {
      // Should never happen, but never silently swallow a message the
      // caller needed the user to see.
      window.alert(message);
      if (typeof opts.onClose === 'function') opts.onClose();
      return;
    }
    // "Don't show again" opt-out: a previously-suppressed dialog skips straight
    // to its proceed action (onConfirm/onOk) without ever showing.
    var dsa = opts.dontShowAgain && opts.dontShowAgain.key ? opts.dontShowAgain : null;
    if (dsa && isModalSuppressed(dsa.key)) {
      var proceed = typeof opts.onConfirm === 'function' ? opts.onConfirm
        : (typeof opts.onOk === 'function' ? opts.onOk : null);
      if (proceed) proceed();
      return;
    }
    // Title lives in the header row when dismissible, else in the message block.
    // The X close button is a separate opt-in ({ closable: true }) — off by
    // default, so modals don't get an X unless they ask for one.
    var dismissible = !!opts.dismissible;
    if (alertModalHeaderEl) {
      alertModalHeaderEl.hidden = !dismissible;
      if (dismissible && alertModalHeaderTitleEl) alertModalHeaderTitleEl.textContent = opts.title || '';
    }
    if (alertModalDismissEl) alertModalDismissEl.hidden = !opts.closable;
    if (alertModalTitleEl) {
      if (opts.title && !dismissible) {
        alertModalTitleEl.textContent = opts.title;
        alertModalTitleEl.hidden = false;
      } else {
        alertModalTitleEl.hidden = true;
      }
    }
    alertModalBodyEl.textContent = noWidow(message);
    // "Don't show again" checkbox row — reset unchecked each show.
    alertModalDontShowKey = dsa ? dsa.key : null;
    if (alertModalDontShowEl) {
      if (dsa) {
        if (alertModalDontShowInputEl) alertModalDontShowInputEl.checked = false;
        if (alertModalDontShowLabelEl && dsa.label) alertModalDontShowLabelEl.textContent = dsa.label;
        alertModalDontShowEl.hidden = false;
      } else {
        alertModalDontShowEl.hidden = true;
      }
    }
    alertModalOnClose = typeof opts.onClose === 'function' ? opts.onClose : null;
    alertModalOnConfirm = typeof opts.onConfirm === 'function' ? opts.onConfirm : null;
    alertModalOnOk = typeof opts.onOk === 'function' ? opts.onOk : null;
    alertModalOnCancel = typeof opts.onCancel === 'function' ? opts.onCancel : null;
    if (alertModalOnConfirm) {
      // Confirm mode: Cancel (neutral) + a confirm action (danger-styled for destructive ops like Clear chat).
      alertModalOkEl.textContent = opts.confirmLabel || 'Confirm';
      alertModalOkEl.classList.toggle('danger', !!opts.danger);
      if (alertModalCancelEl) { alertModalCancelEl.textContent = opts.cancelLabel || 'Cancel'; alertModalCancelEl.hidden = false; }
    } else {
      // Single-button mode: an optional onOk action (e.g. "Learn how" -> docs)
      // that fires only on the button, so backdrop/Esc just dismiss.
      alertModalOkEl.textContent = opts.okLabel || 'OK';
      alertModalOkEl.classList.remove('danger');
      if (alertModalCancelEl) alertModalCancelEl.hidden = true;
    }
    tkShow(alertModalEl);
  }

  function hideModal() {
    if (!tkOpen(alertModalEl)) return;
    tkHide(alertModalEl);
    var cb = alertModalOnClose;
    alertModalOnClose = null;
    if (cb) cb();
  }

  // Edge case: no Claude on this machine (neither the desktop app's Claude Code
  // nor a standalone CLI). Reuses the ModalFullScreen (Figma no-CLI modal
  // 524:7807) in its two-button layout. The Cancel slot renders on the LEFT
  // and holds the desktop app button (the design's first button); the OK
  // slot on the right holds the Claude Code download.
  function showNoCliModal() {
    showModal(
      'Gaffer needs Claude to work. Install the Claude desktop app or Claude Code, then reopen this panel.',
      {
        title: 'Missing pieces',
        // The Cancel slot renders on the left, the OK slot on the right; the
        // Figma frame puts the app button first, so the slots are swapped.
        cancelLabel: 'Get Claude app', onCancel: openClaudeAppDownload,
        confirmLabel: 'Get Claude Code', onConfirm: openClaudeCodeDownload
      }
    );
  }

  if (alertModalEl && alertModalOkEl) {
    // Populate the optional elements' icons once (X dismiss, checkbox check).
    if (alertModalDismissEl) { alertModalDismissEl.innerHTML = ''; alertModalDismissEl.appendChild(icon('close')); }
    var alertCbIconEl = alertModalDontShowEl && alertModalDontShowEl.querySelector('.alert-checkbox .gicon');
    if (alertCbIconEl && typeof GafferIcons !== 'undefined') alertCbIconEl.innerHTML = GafferIcons.check || '';
    // Dismiss = drop pending actions; only proceeding (OK/confirm) can suppress.
    function dismissAlert() { alertModalOnConfirm = null; alertModalOnOk = null; alertModalOnCancel = null; alertModalDontShowKey = null; hideModal(); }
    alertModalOkEl.addEventListener('click', function () {
      var f = alertModalOnConfirm || alertModalOnOk; // capture before hideModal clears state
      // Persist the opt-out only when the user actually proceeds with the box ticked.
      if (alertModalDontShowKey && alertModalDontShowInputEl && alertModalDontShowInputEl.checked) suppressModal(alertModalDontShowKey);
      alertModalOnConfirm = null; alertModalOnOk = null; alertModalOnCancel = null; alertModalDontShowKey = null;
      hideModal();
      if (f) f(); // confirm/onOk action runs after the modal is dismissed
    });
    if (alertModalCancelEl) alertModalCancelEl.addEventListener('click', function () {
      var f = alertModalOnCancel; // optional secondary action (e.g. a second install link); plain dismiss otherwise
      dismissAlert();
      if (f) f();
    });
    if (alertModalDismissEl) alertModalDismissEl.addEventListener('click', dismissAlert); // header X = cancel/dismiss
    dismissOnBackdrop(alertModalEl, dismissAlert); // void click = cancel/dismiss only
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && tkOpen(alertModalEl)) dismissAlert();
    });
  }

  // Paste — best-effort. AE may intercept Cmd+V at app level; in that
  // case the event never fires. Drag-drop is the reliable path.
  chatInputEl.addEventListener('paste', function (e) {
    var items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    var consumed = false;
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file' && items[i].type.indexOf('image/') === 0) {
        handleImageBlob(items[i].getAsFile());
        consumed = true;
      }
    }
    if (consumed) e.preventDefault();
  });

  // Drag-drop on whole panel. Counter-based to avoid flicker on child boundaries.
  var dragDepth = 0;

  function isFileDrag(e) {
    if (!e.dataTransfer) return false;
    var t = e.dataTransfer.types;
    if (!t) return false;
    for (var i = 0; i < t.length; i++) if (t[i] === 'Files') return true;
    return false;
  }

  document.addEventListener('dragenter', function (e) {
    if (!isFileDrag(e)) return;
    dragDepth++;
    if (dropOverlayEl) dropOverlayEl.classList.add('visible');
  });
  document.addEventListener('dragleave', function (e) {
    if (!isFileDrag(e)) return;
    dragDepth--;
    if (dragDepth <= 0) {
      dragDepth = 0;
      if (dropOverlayEl) dropOverlayEl.classList.remove('visible');
    }
  });
  // Every drag over and drop on the panel is cancelled, not only file drags:
  // otherwise a link dragged out of a chat reply and dropped on the panel would
  // load that page into the panel frame. Dragging a link out is blocked too.
  document.addEventListener('dragover', function (e) {
    e.preventDefault();
  });
  document.addEventListener('dragstart', function (e) {
    var t = e.target;
    if (t && typeof t.closest === 'function' && t.closest('a')) e.preventDefault();
  });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    if (!isFileDrag(e)) return;
    dragDepth = 0;
    if (dropOverlayEl) dropOverlayEl.classList.remove('visible');
    var files = e.dataTransfer.files;
    for (var i = 0; i < files.length; i++) {
      if (files[i].type.indexOf('image/') === 0) handleImageBlob(files[i]);
    }
  });

  // ── Chat UI ──

  // ── Empty state (Figma 824:23927): four prompt tiles + the Settings Models block ──
  // Tiles come from the bundled prompts/tiles.json (curated list, edit there).
  // Each new empty chat shows slots.utility + slots.creative of them. Clicking a
  // tile only fills the composer; the user decides whether to send.
  var tilesConfig = { slots: { utility: 1, creative: 3 }, tiles: [] };
  var pickedTiles = [];
  var tileState = { last: [], used: {} }; // saved with the chat state: recent ids shown, click counts
  var emptyTilesGridEl = null;

  // Tile text is data, not trusted: check every field, drop what is wrong.
  function cleanTiles(raw) {
    var out = { slots: { utility: 1, creative: 3 }, tiles: [] };
    if (!raw || typeof raw !== 'object') return out;
    if (raw.slots && typeof raw.slots === 'object') {
      ['utility', 'creative'].forEach(function (k) {
        var n = raw.slots[k];
        if (typeof n === 'number' && n >= 0 && n <= 4) out.slots[k] = Math.floor(n);
      });
    }
    var seen = {};
    (Array.isArray(raw.tiles) ? raw.tiles : []).forEach(function (t) {
      if (!t || typeof t !== 'object' || t.enabled === false) return;
      if (typeof t.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(t.id) || seen[t.id]) return;
      if (typeof t.title !== 'string' || !t.title || t.title.length > 40) return;
      if (typeof t.result !== 'string' || t.result.length > 80) return;
      if (typeof t.prompt !== 'string' || !t.prompt || t.prompt.length > 2000) return;
      seen[t.id] = true;
      out.tiles.push({
        id: t.id, title: t.title, result: t.result, prompt: t.prompt,
        icon: (typeof t.icon === 'string' && typeof GafferIcons !== 'undefined' && GafferIcons[t.icon]) ? t.icon : 'layers',
        kind: t.kind === 'utility' ? 'utility' : 'creative',
        weight: (typeof t.weight === 'number' && t.weight > 0 && t.weight <= 10) ? t.weight : 1
      });
    });
    return out;
  }

  // Weighted pick without repeats; avoids tiles shown in the last two chats
  // when enough others remain, and shows clicked tiles less.
  function pickTiles() {
    var picked = [];
    ['utility', 'creative'].forEach(function (kind) {
      var want = tilesConfig.slots[kind] || 0;
      var pool = tilesConfig.tiles.filter(function (t) { return t.kind === kind; });
      var fresh = pool.filter(function (t) { return tileState.last.indexOf(t.id) < 0; });
      if (fresh.length >= want) pool = fresh;
      for (var n = 0; n < want && pool.length; n++) {
        var weights = pool.map(function (t) { return t.weight / (1 + (tileState.used[t.id] || 0)); });
        var total = weights.reduce(function (a, b) { return a + b; }, 0);
        var r = Math.random() * total, i = 0;
        while (i < pool.length - 1 && r >= weights[i]) { r -= weights[i]; i++; }
        picked.push(pool[i]);
        pool.splice(i, 1);
      }
    });
    pickedTiles = picked;
    tileState.last = picked.map(function (t) { return t.id; }).concat(tileState.last).slice(0, 8);
    saveChat();
    renderEmptyTiles();
  }

  function loadTiles() {
    function apply(text) {
      try { tilesConfig = cleanTiles(JSON.parse(text)); } catch (e) { tilesConfig = cleanTiles(null); }
      pickTiles();
    }
    var path = cs.getSystemPath(SystemPath.EXTENSION) + '/prompts/tiles.json';
    if (typeof require !== 'undefined') {
      try { apply(require('node:fs').readFileSync(path, 'utf8')); return; } catch (e) { /* fall through */ }
    }
    var jsx = "(function(){var f=new File('" + path.replace(/'/g, "\\'") + "');if(!f.exists)return '';f.open('r');var d=f.read();f.close();return d;})()";
    cs.evalScript(jsx, function (result) { apply(result && result !== 'undefined' ? result : ''); });
  }

  var EMPTY_TILE_REST = { icon: '824:23891', text: '824:23892', title: '824:23893', result: '824:23894' };
  var EMPTY_TILE_FIG = [
    { tile: '824:24666', inst: 'I824:24666', part: EMPTY_TILE_REST },
    { tile: '824:24673', inst: 'I824:24673', part: { icon: '824:23898', text: '824:23899', title: '824:23900', result: '824:23901' } },
    { tile: '824:24681', inst: 'I824:24681', part: EMPTY_TILE_REST },
    { tile: '824:24688', inst: 'I824:24688', part: EMPTY_TILE_REST }
  ];
  var emptyStateEl = null;
  var emptyModelsEl = null;
  // The real Settings Models control (gate + selects + effort slider) is moved
  // here while the empty state shows and back to Settings otherwise, so there
  // is one set of controls, one value and no duplicated ids.
  var modelSlotEl = document.querySelector('.model-slot');
  var modelSlotHome = modelSlotEl ? { parent: modelSlotEl.parentNode, next: modelSlotEl.nextSibling } : null;
  var modelLabelEl = modelSlotEl ? modelSlotEl.querySelector('.models-grid > .item-title') : null;

  function fillComposerFromTile(it) {
    tileState.used[it.id] = (tileState.used[it.id] || 0) + 1;
    saveChat();
    chatInputEl.value = it.prompt;
    chatInputEl.dispatchEvent(new Event('input'));
    // A tile only places its prompt in the composer: nothing is sent for the
    // user, so exploring the panel never spends their tokens.
    resizeChatInput();
    chatInputEl.focus();
    chatInputEl.setSelectionRange(chatInputEl.value.length, chatInputEl.value.length);
  }

  function renderEmptyTiles() {
    if (!emptyTilesGridEl) return;
    while (emptyTilesGridEl.firstChild) emptyTilesGridEl.removeChild(emptyTilesGridEl.firstChild);
    pickedTiles.forEach(function (it, i) {
      // Figma anchors by grid position: each slot carries its own outer corner
      // (824:24666 / 24673 / 24681 / 24688). Slot 2 is drawn hovered in Figma,
      // so its resting fill reads as a mismatch in diff-parity by design.
      var a = EMPTY_TILE_FIG[i] || EMPTY_TILE_FIG[0];
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'empty-tile';
      b.setAttribute('data-fig', a.tile);
      b.title = it.prompt;
      var ic = icon(it.icon, 'empty-tile-icon');
      ic.setAttribute('data-fig', a.inst + ';' + a.part.icon);
      var text = document.createElement('span');
      text.className = 'empty-tile-text';
      text.setAttribute('data-fig', a.inst + ';' + a.part.text);
      var t = document.createElement('span');
      t.className = 'empty-tile-title';
      t.setAttribute('data-fig', a.inst + ';' + a.part.title);
      t.textContent = it.title;
      var r = document.createElement('span');
      r.className = 'empty-tile-result';
      r.setAttribute('data-fig', a.inst + ';' + a.part.result);
      r.textContent = it.result;
      text.appendChild(t);
      text.appendChild(r);
      b.appendChild(ic);
      b.appendChild(text);
      b.addEventListener('click', function () { fillComposerFromTile(it); });
      emptyTilesGridEl.appendChild(b);
    });
  }

  function buildEmptyState() {
    var root = document.createElement('div');
    root.className = 'empty-state';
    root.setAttribute('data-fig', '824:23931'); // EmptyState frame inside cell 824:23927
    var grid = document.createElement('div');
    grid.className = 'empty-tiles';
    grid.setAttribute('data-fig', '824:24664');
    emptyTilesGridEl = grid;
    renderEmptyTiles();
    root.appendChild(grid);
    emptyModelsEl = document.createElement('div');
    emptyModelsEl.className = 'empty-models';
    emptyModelsEl.setAttribute('data-fig', '824:26080');
    var cap = document.createElement('div');
    cap.className = 'empty-models-caption';
    cap.setAttribute('data-fig', '824:26081');
    cap.textContent = 'Start new chats with this model:';
    emptyModelsEl.appendChild(cap);
    root.appendChild(emptyModelsEl);
    return root;
  }

  // The model control's data-fig anchors name the Settings instance
  // (I484:27883;...). While it sits in the empty state, point them at the empty
  // state's instance (I824:24695;...) so parity diffs it against that design.
  function reanchorModelSlot(from, to) {
    if (!modelSlotEl) return;
    var els = modelSlotEl.querySelectorAll('[data-fig^="' + from + '"]');
    for (var i = 0; i < els.length; i++) {
      els[i].setAttribute('data-fig', to + els[i].getAttribute('data-fig').substring(from.length));
    }
  }

  // Put the Settings Models block back where it lives in the Settings modal.
  function restoreModelSlot() {
    if (!modelSlotEl || !modelSlotHome || modelSlotEl.parentNode === modelSlotHome.parent) return;
    modelSlotHome.parent.insertBefore(modelSlotEl, modelSlotHome.next);
    if (modelLabelEl) modelLabelEl.textContent = 'Models';
    reanchorModelSlot('I824:24695;', 'I484:27883;');
  }

  // Show the empty state only while the transcript has no messages.
  function syncEmptyState() {
    if (!emptyStateEl) emptyStateEl = buildEmptyState();
    var hasMessages = chatMessagesEl.children.length > (emptyStateEl.parentNode === chatMessagesEl ? 1 : 0);
    var settingsOpen = settingsModalEl && !settingsModalEl.hidden;
    if (hasMessages) {
      if (emptyStateEl.parentNode) emptyStateEl.parentNode.removeChild(emptyStateEl);
      restoreModelSlot();
      return;
    }
    if (emptyStateEl.parentNode !== chatMessagesEl) chatMessagesEl.appendChild(emptyStateEl);
    if (settingsOpen) { restoreModelSlot(); return; }
    if (modelSlotEl && modelSlotEl.parentNode !== emptyModelsEl) {
      emptyModelsEl.appendChild(modelSlotEl);
      if (modelLabelEl) modelLabelEl.textContent = 'Model';
      reanchorModelSlot('I484:27883;', 'I824:24695;');
    }
    requestEmptyCatalog();
  }

  // Ask the daemon for the model catalog once per connection while the empty
  // state shows its model block and the catalog is not loaded yet. Reuses
  // requestModelCatalog (spinner delay, retry, safety net) as Settings does.
  var emptyCatalogAsked = false;
  function requestEmptyCatalog() {
    if (emptyCatalogAsked || modelDiscoveryState === 'ready') return;
    if (!emptyStateEl || emptyStateEl.parentNode !== chatMessagesEl) return;
    if (!modelSlotEl || modelSlotEl.parentNode !== emptyModelsEl) return;
    if (!ws || ws.readyState !== 1) return;
    emptyCatalogAsked = true;
    requestModelCatalog();
  }

  function sendChatMessage() {
    var text = chatInputEl.value.trim();
    if (!ws || ws.readyState !== 1 || chatBusy) return;
    if (authLoggedIn === false) return; // defense-in-depth: signed-out users can never send
    if (!text && pendingImages.length === 0 && replyQuotes.length === 0) return;

    // Staged reply quotes: stored structurally on the message (styled cards in
    // the log) and sent to the agent inside a <quoted_context> tag ahead of the
    // instruction. The bubble text itself is just what the user typed.
    var quotes = stagedQuotesData();
    var quoteTag = buildQuoteTag();
    var body = text;
    var agentText = quoteTag ? (quoteTag + (text ? '\n\n' + text : '')) : text;

    var imgs = pendingImages.slice();
    var imgPrefix = imgs.map(function (p) { return '[image: ' + p.path + ']'; }).join('\n');
    var fullMessage = imgPrefix ? (imgPrefix + (agentText ? '\n' + agentText : '')) : agentText;

    // every send counts one use for each enabled server (drives tile order)
    enabledMcps.forEach(function (id) {
      var u = mcpUsage[id] || { count: 0, last: 0 };
      u.count++;
      u.last = Date.now();
      mcpUsage[id] = u;
    });
    appendUserMessage(body, imgs, quotes);
    ws.send(JSON.stringify({
      type: 'chat',
      message: fullMessage,
      sessionId: currentSessionId,
      // pinned version = full model id; alias otherwise
      model: currentVariant.indexOf('id:') === 0 ? currentVariant.slice(3) : currentModel,
      effort: discoveredEfforts.length ? currentEffort : null,
      aeVersion: aeVersion,
      enabledMcps: enabledMcps,
      newConversation: pendingNewConversation,
    }));
    pendingNewConversation = false;
    chatInputEl.value = '';
    resizeChatInput(); // collapse to one (scaled) line
    sendBtnEl.classList.remove('typed');
    clearReplyQuotes();
    pendingImages = [];
    renderPendingImages();
    setChatBusy(true);
    startAssistantMessage();
  }

  // Shared user-bubble builder (live send + history reload use the same DOM).
  // Order inside the black bubble: quoted context (styled reply cards) on top,
  // then images, then the typed text — a reply-preview pattern.
  function buildUserMessageEl(text, images, quotes) {
    var div = document.createElement('div');
    div.className = 'chat-msg user';
    div.setAttribute('data-fig', '176:928'); // Bubble role=user
    if (quotes && quotes.length) {
      div.classList.add('has-quotes');
      var qc = document.createElement('div');
      qc.className = 'msg-quotes';
      quotes.forEach(function (q) { qc.appendChild(buildQuoteRow(q, null)); }); // no × — committed
      div.appendChild(qc);
    }
    if (images && images.length) {
      div.classList.add('has-images');
      var row = document.createElement('div');
      row.className = 'bubble-images-row';
      images.forEach(function (item) {
        var img = document.createElement('img');
        img.className = 'bubble-image';
        if (isImageDataUrl(item.dataUrl)) img.src = item.dataUrl;
        img.alt = item.name || 'image';
        img.addEventListener('click', function () { openLightbox(item.dataUrl); });
        row.appendChild(img);
      });
      div.appendChild(row);
    }
    if (text) {
      var t = document.createElement('div');
      t.textContent = text;
      div.appendChild(t);
    }
    return div;
  }

  function appendUserMessage(text, images, quotes) {
    chatMessagesEl.appendChild(buildUserMessageEl(text, images, quotes));
    syncEmptyState();
    var entry = { role: 'user', text: text, timestamp: new Date().toISOString() };
    if (images && images.length) {
      entry.images = images.map(function (i) { return { dataUrl: i.dataUrl, name: i.name }; });
    }
    if (quotes && quotes.length) {
      entry.quotes = quotes.map(function (q) { return { html: q.html, text: q.text }; });
    }
    chatHistory.push(entry);
    saveChat();
    scrollToBottom();
  }

  function setChatBusy(busy) {
    chatBusy = busy;
    updateChatEnabled();
    sendBtnEl.style.display = busy ? 'none' : 'block';
    stopBtnEl.style.display = busy ? 'block' : 'none';
  }

  function addCopyButton(div) {
    var copyBtn = document.createElement('button');
    copyBtn.className = 'icon-btn copy-btn';
    copyBtn.title = 'Copy';
    copyBtn.appendChild(icon('copy'));
    copyBtn.addEventListener('click', function () {
      var textEl = div.querySelector('.msg-text');
      // Prefer raw markdown source; fall back to rendered text
      var text = textEl && textEl.dataset && textEl.dataset.raw
        ? textEl.dataset.raw
        : (textEl ? textEl.textContent.trim() : div.textContent.trim());
      if (copyToClipboard(text)) {
        copyFeedback(copyBtn);
      } else {
        // async API as backup; never shell out (pbcopy is mac-only and
        // callSystem failures raise a modal AE warning on Windows)
        try {
          navigator.clipboard.writeText(text).then(function () { copyFeedback(copyBtn); });
        } catch (e) { /* give up quietly */ }
      }
    });
    div.appendChild(copyBtn);
  }

  // Synchronous CEF-safe copy — execCommand works in CEP on both OSes
  // without clipboard permissions or window focus requirements.
  function copyToClipboard(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* fall through */ }
    ta.remove();
    return ok;
  }

  // Floating selection CTA — copy or reply-to the highlighted text inside a
  // chat message. Distinct from the per-bubble copy button (which grabs the
  // whole message's raw markdown); this copies exactly what's selected.
  var selectionCta = null, selCopyBtn = null, selReplyBtn = null;
  var ctaDismissing = false; // freezes selection-driven auto-hide during a copy confirm

  function currentSelectionText() {
    var sel = window.getSelection && window.getSelection();
    return sel ? sel.toString().trim() : '';
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function isImageDataUrl(u) {
    return typeof SafeMarkdown !== 'undefined' && SafeMarkdown.isSafeImageDataUrl(u);
  }
  // Links in chat content never navigate the panel frame (it has Node access):
  // one delegated handler cancels every link click and hands http(s) targets to
  // the system browser.
  if (typeof SafeMarkdown !== 'undefined') SafeMarkdown.attachLinkHandler(document, openExternal);
  // Markup the panel keeps (reply quotes) goes through the same allowlist filter
  // as rendered chat; without the filter module it degrades to plain text.
  function safeHtml(html) {
    if (typeof SafeMarkdown === 'undefined') return escapeHtml(html == null ? '' : html);
    return SafeMarkdown.sanitizeHtml(html);
  }

  // Capture the selection as BOTH rendered HTML (preserves bold/code/links for
  // the styled quote) and plain text (what the agent receives). A selection that
  // spans multiple messages clones the chrome BETWEEN them too (copy buttons,
  // tool-status dashes, typing dots, message-bubble wrappers), so sanitise the
  // fragment down to content: drop the chrome elements and strip wrapper
  // identity (class/id/style/data-fig) so nothing re-styles as a bubble/button.
  var QUOTE_JUNK = 'button, svg, .copy-btn, .tool-pills-row, .tool-pill, .busy-pills,' +
    ' .typing-indicator, .selection-cta, .reply-quotes-pill, .reply-quote-x, script, style';
  function currentSelectionQuote() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var box = document.createElement('div');
    box.appendChild(sel.getRangeAt(0).cloneContents());
    var junk = box.querySelectorAll(QUOTE_JUNK);
    for (var i = junk.length - 1; i >= 0; i--) { if (junk[i].parentNode) junk[i].parentNode.removeChild(junk[i]); }
    var nodes = box.querySelectorAll('*');
    for (var j = 0; j < nodes.length; j++) {
      nodes[j].removeAttribute('class');
      nodes[j].removeAttribute('id');
      nodes[j].removeAttribute('style');
      nodes[j].removeAttribute('data-fig');
    }
    // text from the CLEANED fragment (excludes chrome/hidden pill labels)
    var text = (box.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return { html: safeHtml(box.innerHTML), text: text };
  }

  // Return the live selection only when it sits inside a chat bubble (so the
  // input field's own selection never triggers the CTA).
  function selectionInChat() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var el = sel.anchorNode;
    if (el && el.nodeType !== 1) el = el.parentNode;
    while (el && el !== document.body) {
      if (el.classList && el.classList.contains('chat-msg')) return sel;
      el = el.parentNode;
    }
    return null;
  }

  function buildSelectionCta() {
    selectionCta = document.createElement('div');
    selectionCta.className = 'selection-cta';
    selectionCta.setAttribute('data-fig', '507:40583'); // SelectedTextActions
    selCopyBtn = document.createElement('button');
    selCopyBtn.className = 'icon-btn hollow'; // Icon/Hollow (507:40563)
    selCopyBtn.setAttribute('data-fig', '507:40563');
    selCopyBtn.title = 'Copy selection';
    selCopyBtn.appendChild(icon('copy'));
    selReplyBtn = document.createElement('button');
    selReplyBtn.className = 'icon-btn hollow'; // Icon/Hollow (507:40567)
    selReplyBtn.setAttribute('data-fig', '507:40567');
    selReplyBtn.title = 'Reply to selection';
    selReplyBtn.appendChild(icon('reply'));
    selectionCta.appendChild(selCopyBtn);
    selectionCta.appendChild(selReplyBtn);
    document.body.appendChild(selectionCta);

    // mousedown + preventDefault: act before the browser clears the selection.
    selCopyBtn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      // Stop here: copyFeedback swaps the icon (innerHTML=''), detaching this
      // very e.target. If the event reached the document outside-click handler,
      // selectionCta.contains(detached target) would be false → instant hide.
      e.stopPropagation();
      var text = currentSelectionText();
      if (text) {
        // copyToClipboard selects a temp textarea → fires selectionchange,
        // which would auto-hide us instantly. Freeze the auto-hide across the
        // confirm window so the check reads, then run the out-animation.
        ctaDismissing = true;
        var ok = copyToClipboard(text);
        if (ok) copyFeedback(selCopyBtn); // swap to check (auto-restores to copy)
        setTimeout(function () { ctaDismissing = false; hideSelectionCta(); }, ok ? 500 : 0);
      } else {
        hideSelectionCta();
      }
    });
    selReplyBtn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      e.stopPropagation(); // clicks inside the CTA must not reach the outside-click handler
      var quote = currentSelectionQuote();
      if (quote) addReplyQuote(quote);
      hideSelectionCta();
    });
  }

  function positionSelectionCta() {
    var sel = selectionInChat();
    if (!sel || !currentSelectionText()) { hideSelectionCta(); return; }
    var rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { hideSelectionCta(); return; }
    if (!selectionCta) buildSelectionCta();
    var cw = selectionCta.offsetWidth, ch = selectionCta.offsetHeight; // display:flex → measurable
    var top = rect.top - ch - 6;             // above the selection
    if (top < 4) top = rect.bottom + 6;      // flip below if no room up top
    var left = rect.left + rect.width / 2 - cw / 2;
    left = Math.max(4, Math.min(left, window.innerWidth - cw - 4));
    selectionCta.style.top = top + 'px';
    selectionCta.style.left = left + 'px';
    selectionCta.classList.add('visible'); // position set first so it fades in in place
  }

  function hideSelectionCta() {
    if (selectionCta) selectionCta.classList.remove('visible');
  }

  // ── Reply quotes ──
  // Selected text is staged in a dedicated tray above the input (Figma
  // Cell: Replying). On send, each staged quote is prepended to the message
  // as a markdown blockquote — the agent gets the exact referent, same
  // routing as before (Gaffer pipes the message string to claude -p). The
  // tray rises from behind the pill on add and shrinks on remove.
  var replyQuotes = []; // [{ id, text }] — id keeps removal stable across renders
  var replyQuoteSeq = 0;
  var replyQuotesEl = document.getElementById('replyQuotes');

  function addReplyQuote(quote) {
    // Accept {html, text} (selection capture) or a bare string (audit hook /
    // programmatic). html preserves the styling; text is the agent-facing form.
    if (typeof quote === 'string') quote = { html: escapeHtml(quote), text: quote };
    if (!quote || !quote.text) return;
    replyQuotes.push({ id: ++replyQuoteSeq, html: quote.html || escapeHtml(quote.text), text: quote.text });
    renderReplyQuotes();
    chatInputEl.focus(); // ready to type the reaction
  }

  // Build one styled quote row (wave rule + rendered HTML snippet). Shared by
  // the staging tray (dismissible) and the sent user message (static). onRemove
  // omitted → no × button (committed quotes in the chat log can't be unstaged).
  function buildQuoteRow(q, onRemove) {
    var row = document.createElement('div');
    row.className = 'reply-quote-row';
    row.setAttribute('data-fig', '428:3187'); // Quote Wrapper
    var wave = document.createElement('div');
    wave.className = 'reply-quote-wave';
    wave.setAttribute('data-fig', '428:3188'); // Wave
    var txt = document.createElement('div');
    // msg-text supplies the chat inline styling (code chips, bold, links);
    // reply-quote-text (later in the sheet) overrides size/color/clamp.
    txt.className = 'reply-quote-text msg-text';
    txt.setAttribute('data-fig', '428:3198'); // banner-text
    // Stored quote HTML (also from older saved chats) is filtered again on every build.
    txt.innerHTML = typeof q.html === 'string' && q.html ? safeHtml(q.html) : escapeHtml(q.text || ''); // styled snippet
    row.appendChild(wave);
    row.appendChild(txt);
    if (onRemove) {
      var x = document.createElement('button');
      x.className = 'reply-quote-x';
      x.setAttribute('data-fig', '428:3201'); // DismissBtn
      x.title = 'Remove quote';
      x.appendChild(icon('close'));
      x.addEventListener('click', function () { onRemove(); });
      row.appendChild(x);
    }
    return row;
  }

  function removeReplyQuote(id) {
    var idx = -1;
    for (var k = 0; k < replyQuotes.length; k++) { if (replyQuotes[k].id === id) { idx = k; break; } }
    if (idx === -1) return;
    var pill = replyQuotesEl.firstChild;
    var row = pill && pill.children[idx];
    // Last remaining quote (or no node) → collapse the whole tray.
    if (replyQuotes.length === 1 || !row) {
      replyQuotes.splice(idx, 1);
      renderReplyQuotes();
      return;
    }
    // Mid-list removal: collapse THIS row while siblings glide up. Two timelines
    // run in parallel and must share one curve or they visibly desync:
    //   (a) the row's own height/gap/opacity → 0
    //   (b) the tray's max-height → its measured resting height
    // Measure the tray target with the row out of layout (exact, no end-snap),
    // and LOCK the row to its real height before collapsing — otherwise it
    // animates from the 200px max-height clamp, whose visible collapse is
    // squeezed into the tail of the curve (a late jump) while the tray shrinks
    // evenly the whole time.
    row.style.display = 'none';
    var target = replyQuotesEl.scrollHeight;
    row.style.display = '';
    var startH = row.scrollHeight; // real row height, for a proportional collapse
    // Lock the row to its real height WITHOUT animating (transition off), commit
    // it, then collapse. Otherwise setting max-height off the 200px base clamp
    // starts its own 200→startH transition, and the following →0 runs from ~200
    // (back-loaded: the row sits still, then snaps at the tail — the visible jump).
    row.style.transition = 'none';
    row.style.maxHeight = startH + 'px';
    void row.offsetHeight; // commit the locked start with no transition
    row.style.transition = ''; // restore the CSS transition for the collapse
    row.classList.add('removing'); // opacity → 0
    row.style.maxHeight = '0px'; // height now collapses startH → 0 over the full curve
    // Eat the one 12px flex gap that disappears with this row (the gap above it,
    // or — for the first row — the gap below) so the content height tracks the
    // tray max-height exactly throughout: no clip, no end-snap.
    if (row.previousElementSibling) row.style.marginTop = '-12px';
    else row.style.marginBottom = '-12px';
    replyQuotesEl.style.maxHeight = target + 'px';
    // shrink the chat reserve to its FINAL value now (target = post-removal tray
    // height) so the padding transition animates the chat growing back in sync
    // with the row collapsing
    syncChatReserve(target);
    setTimeout(function () {
      var j = -1;
      for (var k = 0; k < replyQuotes.length; k++) { if (replyQuotes[k].id === id) { j = k; break; } }
      if (j === -1) return;
      replyQuotes.splice(j, 1);
      if (row.parentNode) row.parentNode.removeChild(row);
      replyQuotesEl.style.maxHeight = replyQuotesEl.scrollHeight + 'px';
      updateChatEnabled(); // recompute .typed + disabled from current content
      syncChatReserve();
    }, 200);
  }

  function clearReplyQuotes() {
    if (!replyQuotes.length) return;
    replyQuotes = [];
    renderReplyQuotes();
  }

  // The staged quotes carried to the agent, wrapped in a delimited tag so it can
  // tell the quoted material apart from the user's actual instruction. Plain text
  // (styling is display-only).
  function buildQuoteTag() {
    if (!replyQuotes.length) return '';
    var inner = replyQuotes.map(function (q) { return q.text; }).join('\n\n');
    return '<quoted_context>\n' + inner + '\n</quoted_context>';
  }
  // Structured snapshot of the staged quotes, stored on the sent message so the
  // chat log can re-render them styled (and tagged) on reload.
  function stagedQuotesData() {
    return replyQuotes.map(function (q) { return { html: q.html, text: q.text }; });
  }

  function renderReplyQuotes() {
    if (!replyQuotesEl) return;
    // staged quotes count as "typed" so the send button lights up
    updateChatEnabled(); // recompute .typed + disabled from current content
    if (replyQuotes.length === 0) {
      replyQuotesEl.style.maxHeight = '0px';
      replyQuotesEl.classList.remove('visible');
      // drop the rows only after the collapse so the shrink animates from
      // real content height, not an emptied box
      setTimeout(function () { if (replyQuotes.length === 0) replyQuotesEl.innerHTML = ''; }, 220);
      syncChatReserve();
      return;
    }
    replyQuotesEl.innerHTML = '';
    var pill = document.createElement('div');
    pill.className = 'reply-quotes-pill';
    pill.setAttribute('data-fig', '428:3186'); // Pill (canonical Reply Quote 428:3200)
    replyQuotes.forEach(function (q) {
      pill.appendChild(buildQuoteRow(q, function () { removeReplyQuote(q.id); }));
    });
    replyQuotesEl.appendChild(pill);
    replyQuotesEl.classList.add('visible');
    replyQuotesEl.style.maxHeight = replyQuotesEl.scrollHeight + 'px'; // animate to content
    syncChatReserve();
  }

  // Reserve chat scroll room for the EXTRA the reply tray covers beyond the
  // input pill. The chat's bottom padding is calc(34px + --reply-reserve): the
  // 34px base already clears the pill, so the reserve is only how far the tray's
  // top rises ABOVE that base line — NOT the whole chat-bottom→tray-top distance
  // (subtracting the base was missing, which over-reserved by 34px). Measured
  // from settled geometry (anchored bottom + pill content height) so it's right
  // even mid open/close animation. Padding grows only at the bottom → no jump.
  var CHAT_BASE_PAD = 34; // must match the 34px in .chat-messages padding-bottom
  // trayHeight optional: pass the FINAL height (e.g. a removal's measured target)
  // so the reserve jumps to its end value up front and the CSS padding-bottom
  // transition animates the chat's grow/shrink in step with the tray. Omit to
  // measure the current pill height (add / settle).
  function syncChatReserve(trayHeight) {
    var reserve = 0;
    var pill = replyQuotesEl && replyQuotesEl.firstChild;
    var h = trayHeight != null ? trayHeight : (pill ? pill.scrollHeight : 0);
    if (h > 0 && replyQuotes.length) {
      var trayBottom = replyQuotesEl.getBoundingClientRect().bottom; // anchored, stable
      var settledTop = trayBottom - h;                               // top when settled at h
      var chatBottom = chatMessagesEl.getBoundingClientRect().bottom;
      reserve = Math.max(0, Math.round(chatBottom - settledTop) - CHAT_BASE_PAD);
    }
    chatMessagesEl.style.setProperty('--reply-reserve', reserve + 'px');
  }

  // Re-pin the tray height after the quote text reflows (e.g. an A-/A+ text-size
  // change): --chat-text scales .reply-quote-text, so the fixed max-height set at
  // render time would otherwise clip the taller text or leave a gap.
  function refitReplyQuotes() {
    if (!replyQuotesEl || !replyQuotes.length) return;
    replyQuotesEl.style.maxHeight = replyQuotesEl.scrollHeight + 'px';
    syncChatReserve();
  }

  // Audit/test seam — panel-capture.mjs drives the REAL builders over CDP so the
  // parity capture reflects shipping DOM, not a hand-mirrored mock (mock drift
  // has burned us). Gated to dev use: exposed ONLY when localStorage.gafferAudit
  // === '1', which the capture tool sets and end-user installs never do — so no
  // test surface ships in normal use. (This project ships unsigned, so end users
  // also run with PlayerDebugMode on; that can't be the gate.)
  try {
    if (localStorage.getItem('gafferAudit') === '1') {
      window.__gaffer = window.__gaffer || {};
      window.__gaffer.addReplyQuote = addReplyQuote;
      window.__gaffer.clearReplyQuotes = clearReplyQuotes;
      window.__gaffer.currentSelectionQuote = currentSelectionQuote;
      window.__gaffer.showToast = showToast;
      window.__gaffer.openSettings = openSettings;
      // Account / API review hook — sets apiState.status + re-renders, so the 3
      // Figma states (nokey/disconnected/connected) can be captured without a
      // real key. See apiState/renderApi() above.
      window.__gaffer.setApiState = function (status) {
        if (status !== 'nokey' && status !== 'disconnected' && status !== 'connected') return;
        apiState.status = status;
        renderApi();
      };
      window.__gaffer.showModal = showModal;
      window.__gaffer.showNoCliModal = showNoCliModal;
      // Empty-state hooks: put the model control back before a capture wipes the
      // transcript, and rebuild the real empty state with chosen tiles (by id,
      // in order) so the capture matches the Figma frame's four.
      window.__gaffer.restoreModelSlot = restoreModelSlot;
      window.__gaffer.showEmptyState = function (ids) {
        if (ids && ids.length) {
          var chosen = [];
          for (var i = 0; i < ids.length; i++) {
            for (var j = 0; j < tilesConfig.tiles.length; j++) {
              if (tilesConfig.tiles[j].id === ids[i]) chosen.push(tilesConfig.tiles[j]);
            }
          }
          pickedTiles = chosen;
        }
        emptyStateEl = null;
        emptyTilesGridEl = null;
        syncEmptyState();
      };
      // Model/effort review hook — drives applyModelOptions() so parity capture
      // can force any discovered-catalog state (e.g. a no-effort model → the
      // "Not offered" effort row) without a live daemon round-trip.
      window.__gaffer.applyModelOptions = applyModelOptions;
      // Auth review hook — force the account card's state for parity capture:
      // renderAuth({}) = unknown (spinner), {loggedIn:true,...} = signed-in,
      // {loggedIn:false} = signed-out. No daemon round-trip.
      window.__gaffer.renderAuth = renderAuth;
      // Usage review hook: force any usage payload (null = no data) and the popup.
      window.__gaffer.setUsage = function (usage, open) { usageData = usage; renderUsage(); toggleUsagePopup(!!open); };
      // Update-CTA review hook: set the confirmed-available release version so
      // the update-available state can be captured without hitting the network.
      window.__gaffer.setUpdateAvailable = function (version) {
        availableUpdateVersion = version || null;
        syncSettingsUpdateButton();
      };
    }
  } catch (e) { /* localStorage blocked → no audit seam, which is the safe default */ }

  chatMessagesEl.addEventListener('mouseup', function () {
    setTimeout(positionSelectionCta, 0); // let the selection settle first
  });
  chatMessagesEl.addEventListener('scroll', hideSelectionCta);
  document.addEventListener('mousedown', function (e) {
    if (selectionCta && !selectionCta.contains(e.target)) hideSelectionCta();
  });
  document.addEventListener('selectionchange', function () {
    if (ctaDismissing) return; // mid copy-confirm — the temp-textarea copy clears the selection
    if (selectionCta && selectionCta.classList.contains('visible') && !currentSelectionText()) {
      hideSelectionCta();
    }
  });

  // Chat text is untrusted (model output, project content, saved history), so
  // it only ever reaches innerHTML through SafeMarkdown (panel/lib/safe-markdown.js).
  function renderMarkdown(text) {
    if (typeof SafeMarkdown === 'undefined') return escapeHtml(text == null ? '' : text);
    return SafeMarkdown.render(text);
  }

  function startAssistantMessage() {
    var div = document.createElement('div');
    div.className = 'chat-msg assistant';
    div.setAttribute('data-fig', '176:931'); // Bubble role=assistant
    div.id = 'currentResponse';
    // copy CTA arrives with the first text — nothing to copy before that
    var typing = document.createElement('span');
    typing.className = 'typing-indicator';
    typing.innerHTML = '<i></i><i></i><i></i>';
    div.appendChild(typing);
    chatMessagesEl.appendChild(div);
    scrollToBottom();
  }

  // Typing dots lifecycle: visible before the first output, hidden while
  // content flows, and BACK whenever the agent goes quiet mid-turn
  // (thinking, long tool runs) — any stream event resets the idle timer.
  var typingIdleTimer = null;
  function markStreamActivity() {
    var el = document.getElementById('currentResponse');
    if (el) {
      var t = el.querySelector('.typing-indicator');
      if (t) t.remove();
    }
    if (typingIdleTimer) clearTimeout(typingIdleTimer);
    typingIdleTimer = setTimeout(function () {
      typingIdleTimer = null;
      var cur = document.getElementById('currentResponse');
      if (!chatBusy || !cur) return;
      var t = document.createElement('span');
      t.className = 'typing-indicator';
      t.innerHTML = '<i></i><i></i><i></i>';
      cur.appendChild(t);
      scrollToBottom();
    }, 700);
  }
  function removeTyping(el) {
    if (typingIdleTimer) { clearTimeout(typingIdleTimer); typingIdleTimer = null; }
    var t = el && el.querySelector('.typing-indicator');
    if (t) t.remove();
  }

  function appendChatChunk(text) {
    var el = document.getElementById('currentResponse');
    if (!el) startAssistantMessage();
    el = document.getElementById('currentResponse');
    markStreamActivity();
    var textNode = el.querySelector('.msg-text');
    if (!textNode) {
      textNode = document.createElement('span');
      textNode.className = 'msg-text';
      textNode.dataset.raw = '';
      el.appendChild(textNode);
      if (!el.querySelector('.copy-btn')) addCopyButton(el);
    }
    // Accumulate raw markdown. Renders are throttled (a long reply re-renders
    // the whole text on every chunk); the last one always lands, so the final
    // DOM equals an unthrottled render.
    textNode.dataset.raw = (textNode.dataset.raw || '') + text;
    if (typeof SafeMarkdown === 'undefined') {
      textNode.textContent = textNode.dataset.raw;
    } else {
      if (!textNode._stream) {
        textNode._stream = SafeMarkdown.createStreamRenderer(function (html) {
          textNode.innerHTML = html;
          scrollToBottom();
        });
      }
      textNode._stream.push(textNode.dataset.raw);
    }
    scrollToBottom();
  }

  function showToolStatus(tool, status, id) {
    var el = document.getElementById('currentResponse');
    if (!el) return;
    // Pills live in a single row container inside the bubble (Figma
    // ToolPillsRow) — the bubble itself is a flex column with gap 12.
    var row = el.querySelector('.tool-pills-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'tool-pills-row';
      el.appendChild(row);
    }
    // Reuse existing pill for this tool call (dedupe running → done/error)
    var pill = null;
    if (id) {
      for (var pi = 0; pi < row.children.length; pi++) {
        if (row.children[pi].dataset.toolId === String(id)) { pill = row.children[pi]; break; }
      }
    }
    if (!pill) {
      pill = document.createElement('span');
      if (id) pill.dataset.toolId = id;
      // dash carries no visible label — tool name (or live loop progress) lives in the tooltip
      pill.addEventListener('mouseenter', function () { showMcpTooltip(pill, pill.dataset.progress || pill.textContent); });
      pill.addEventListener('mouseleave', hideMcpTooltip);
      row.appendChild(pill);
    }
    pill.className = 'tool-pill ' + status;
    pill.textContent = tool;
    markStreamActivity(); // dots return if the tool runs long
    scrollToBottom();
  }

  function finalizeChatResponse(sessionId) {
    currentSessionId = sessionId;
    var el = document.getElementById('currentResponse');
    removeTyping(el);
    if (el) {
      var msgText = el.querySelector('.msg-text');
      var rawText = msgText && msgText.dataset && msgText.dataset.raw
        ? msgText.dataset.raw.trim()
        : (msgText ? msgText.textContent.trim() : '');
      if (!rawText && !el.querySelector('.tool-pill')) {
        el.remove();
      } else {
        el.removeAttribute('id');
        if (rawText) {
          chatHistory.push({ role: 'assistant', text: rawText, timestamp: new Date().toISOString() });
          saveChat();
        }
      }
    }
    setChatBusy(false);
    playReplySound('done');
    chatInputEl.focus();
  }

  function showChatNotice(text) {
    if (!text) return;
    var notice = document.createElement('div');
    notice.className = 'chat-notice';
    notice.textContent = text;
    chatMessagesEl.appendChild(notice);
    scrollToBottom();
  }

  // runJSXLoop progress lands on the running tool pill's tooltip (the loop's
  // live count), so a long bake shows one pulsing dash instead of a stack of
  // chat notices. AE calls are serialized, so the loop is the most-recent
  // running pill; its final count stays in the tooltip after it turns green.
  function updateLoopProgress(message) {
    if (!message) return;
    var scope = document.getElementById('currentResponse');
    if (!scope) return;
    var running = scope.querySelectorAll('.tool-pill.running');
    var pill = running.length ? running[running.length - 1] : null;
    if (!pill) {
      var all = scope.querySelectorAll('.tool-pill');
      pill = all.length ? all[all.length - 1] : null;
    }
    if (!pill) return;
    pill.dataset.progress = message;
    if (mcpTooltipTile === pill) showMcpTooltip(pill, message); // live-refresh while hovering
  }

  // Toast — dark pill (Toast set 464:10032). `type` (info|success|warning|error|
  // neutral) selects only the head-icon glyph; the pill is uniform. Auto-dismisses
  // with pause-on-hover/focus (WCAG 2.2.1) plus a manual dismiss button.
  var TOAST_ICON = { info: 'galaxy', success: 'check', warning: 'flag', error: 'circleOff', neutral: 'book' };
  var TOAST_FIG = { info: '462:10030', success: '480:24373', warning: '480:24379', error: '480:24385', neutral: '480:24665' };
  function showToast(type, label, opts) {
    opts = opts || {};
    var stack = document.getElementById('toastStack');
    if (!stack) return null;
    var t = document.createElement('div');
    t.className = 'toast ' + (TOAST_ICON[type] ? type : 'neutral'); // type tint + head-icon glyph
    if (TOAST_FIG[type]) t.setAttribute('data-fig', TOAST_FIG[type]);
    t.appendChild(icon(TOAST_ICON[type] || 'book'));
    var lbl = document.createElement('span');
    lbl.className = 'toast-label';
    lbl.textContent = label || '';
    t.appendChild(lbl);
    var btn = document.createElement('button');
    btn.className = 'icon-btn hollow';
    btn.setAttribute('data-fig', '462:10028'); // Button (Icon/Hollow)
    btn.title = opts.actionTitle || 'Dismiss';
    btn.appendChild(icon(opts.actionIcon || 'close'));
    t.appendChild(btn);
    stack.appendChild(t);
    requestAnimationFrame(function () { t.classList.add('visible'); });

    var timer = null, life = opts.duration == null ? 6000 : opts.duration;
    function dismiss() {
      if (!t.parentNode) return;
      clearTimeout(timer);
      var stack = t.parentNode;
      // Capture the toasts below BEFORE this one leaves the flow.
      var movers = [];
      for (var s = t.nextElementSibling; s; s = s.nextElementSibling) {
        movers.push({ el: s, top: s.getBoundingClientRect().top });
      }
      // Detach the dismissing toast to <body> at fixed VIEWPORT coords, out of
      // the stack. The stack is a center-aligned hug-width column, so once this
      // toast leaves the flow the stack shrinks + its translateX(-50%) box
      // shifts; a toast pinned inside the stack would ride that shift sideways
      // (the "slide right"). Fixed on <body> is immune — it fades in place, no x.
      var r = t.getBoundingClientRect();
      document.body.appendChild(t); // removes from stack -> siblings reflow up now
      t.style.position = 'fixed';
      t.style.top = r.top + 'px';
      t.style.left = r.left + 'px';
      t.style.width = r.width + 'px';
      t.style.margin = '0';
      t.style.zIndex = '3999'; // just under the stack (4000): behind the staying toasts
      t.style.transition = 'opacity 0.28s ease, transform 0.28s ease'; // slower fade
      void t.offsetWidth; // commit the in-place state before animating
      t.classList.remove('visible'); // fade out — vertical drift only, no x/scale
      t.style.transform = 'translateY(4px)';
      // FLIP the siblings up on a soft ease-out, synced with the fade.
      var EASE = 'transform 0.32s cubic-bezier(0.22, 1, 0.36, 1)';
      movers.forEach(function (m) {
        var delta = m.top - m.el.getBoundingClientRect().top; // px it jumped up
        if (!delta) return;
        m.el.style.transition = 'none';
        m.el.style.transform = 'translateY(' + delta + 'px)';
        void m.el.offsetHeight; // commit the pre-slide position instantly
        m.el.style.transition = EASE;
        m.el.style.transform = ''; // -> settles to translateY(0), animated
        var clear = function () { m.el.style.transition = ''; m.el.style.transform = ''; m.el.removeEventListener('transitionend', clear); };
        m.el.addEventListener('transitionend', clear);
      });
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 320);
    }
    function arm() { if (life) timer = setTimeout(dismiss, life); }
    function pause() { clearTimeout(timer); }
    t.addEventListener('mouseenter', pause);
    t.addEventListener('mouseleave', arm);
    t.addEventListener('focusin', pause);
    t.addEventListener('focusout', arm);
    btn.addEventListener('click', function () { if (opts.onAction) opts.onAction(); dismiss(); });
    arm();
    return { el: t, dismiss: dismiss };
  }

  // A toast that replaces the previous one with the same key instead of
  // stacking under it. spec comes from GafferUpdateState (updateToast,
  // launchErrorToast): { key, type, text, duration, action }. action
  // 'settings' turns the toast's button into "Open Settings" (the welcome
  // screen covers the footer's Settings button while the daemon is down).
  function showKeyedToast(spec) {
    if (!spec) return null;
    var prev = keyedToasts[spec.key];
    if (prev) { try { prev.dismiss(); } catch (e) { /* already gone */ } }
    var opts = { duration: spec.duration };
    if (spec.action === 'settings') {
      opts.actionIcon = 'settings';
      opts.actionTitle = 'Open Settings';
      opts.onAction = function () { openSettings(); };
    }
    var handle = showToast(spec.type, spec.text, opts);
    keyedToasts[spec.key] = handle;
    return handle;
  }

  // Dev-only toast trigger: Cmd/Ctrl+Shift+T fires a demo toast, cycling
  // info -> success -> warning -> error -> neutral on repeat presses. Gated on a
  // localStorage flag so end users never trigger it; enable it (persists across
  // reloads) with:  localStorage.setItem('gafferDevToasts', '1')
  var DEMO_TOASTS = [
    ['info', 'Gaffer updated'],
    ['success', 'Added to render queue'],
    ['warning', 'Conversation compacted'],
    ['error', 'Render failed — check the output module'],
    ['neutral', 'Reloading Gaffer for updated code…']
  ];
  var demoToastIdx = 0;
  document.addEventListener('keydown', function (e) {
    if (!e.shiftKey || !(e.metaKey || e.ctrlKey)) return;
    if ((e.key || '').toLowerCase() !== 't') return;
    try { if (localStorage.getItem('gafferDevToasts') !== '1') return; } catch (_) { return; }
    e.preventDefault();
    var d = DEMO_TOASTS[demoToastIdx % DEMO_TOASTS.length];
    demoToastIdx++;
    showToast(d[0], d[1]);
  });

  // limit: set when Claude refused the turn because a usage limit is reached.
  function showChatError(error, limit) {
    var el = document.getElementById('currentResponse');
    if (!el) startAssistantMessage();
    el = document.getElementById('currentResponse');
    removeTyping(el);
    el.className += ' error';
    playReplySound('error');
    if (limit) error = GafferUsage.limitMessage(limit, Date.now());
    if (limit) el.textContent += (el.textContent ? '\n' : '') + error;
    else el.textContent += '\n[Error: ' + error + ']';
    el.removeAttribute('id');
    setChatBusy(false);
    // Errors abandon the current session — drop the saved id so a reload
    // doesn't resume a broken/bloated session and hit the same wall. A reached
    // limit breaks nothing: the conversation carries on after the reset.
    if (!limit) currentSessionId = null;
    saveChat();
  }

  function clearChat() {
    restoreModelSlot(); // take the Models block out before the wipe detaches it
    chatMessagesEl.innerHTML = '';
    emptyStateEl = null; // innerHTML wipe detached it; rebuilt by syncEmptyState
    emptyTilesGridEl = null;
    currentSessionId = null;
    // Tell the daemon, on the next send, to genuinely start fresh — nulling the
    // panel's currentSessionId alone doesn't reach the daemon's held session.
    pendingNewConversation = true;
    chatHistory = [];
    clearReplyQuotes();
    saveChat();
    if (chatBusy) startAssistantMessage();
    pickTiles(); // a new chat shows a fresh set
    syncEmptyState();
  }

  function stopChat() {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'chat_cancel' }));
    }
    finalizeChatResponse(currentSessionId);
  }

  function scrollToBottom() {
    chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  }
  // Re-pin to the bottom as transcript images load. The initial scrollToBottom()
  // after a restore runs before images have loaded, so it pins to a too-short
  // scrollHeight; when the images expand it the view ends up scrolled up
  // (measured: ~1.8k px of late image height left the panel ~230px above the
  // bottom). Each image's load re-pins, but only while we're still within that
  // image's own height of the bottom, so a deliberate scroll-up mid-load is not
  // yanked (after each re-pin the gap returns to ~0, so the next load's gap is
  // just that image's height).
  function pinBottomThroughImageLoads() {
    var imgs = chatMessagesEl.querySelectorAll('img');
    function repin() {
      var el = chatMessagesEl;
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= (this.offsetHeight || 0) + 64) {
        scrollToBottom();
      }
    }
    for (var i = 0; i < imgs.length; i++) {
      if (imgs[i].complete && imgs[i].naturalHeight) continue;
      imgs[i].addEventListener('load', repin);
      imgs[i].addEventListener('error', repin);
    }
  }

  // ── MCP server picker ──

  function requestMcpList(silent) {
    if (!ws || ws.readyState !== 1) return;
    // silent = background refresh: keep the current tiles on screen
    if (mcpListEl && !(silent && availableMcps.length)) {
      mcpListEl.innerHTML = '<span class="mcp-loading">loading…</span>';
      mcpFreshLoad = true;
    }
    ws.send(JSON.stringify({ type: 'list_mcps' }));
  }

  // Shared hover tooltip (CEF title tooltips are unreliable in panels).
  // Optional second line carries state detail (Connected / Click to
  // authorise / Error: <title> ...).
  var mcpTooltipEl = null;
  var mcpTooltipTile = null; // element the tooltip is currently anchored to (for live refresh)
  function showMcpTooltip(tile, text, detail) {
    hideMcpTooltip();
    mcpTooltipTile = tile;
    mcpTooltipEl = document.createElement('div');
    mcpTooltipEl.className = 'mcp-tooltip';
    var title = document.createElement('div');
    title.textContent = text;
    mcpTooltipEl.appendChild(title);
    if (detail) {
      var d = document.createElement('div');
      d.className = 'tip-detail';
      d.textContent = detail;
      mcpTooltipEl.appendChild(d);
    }
    document.body.appendChild(mcpTooltipEl);
    var r = tile.getBoundingClientRect();
    var tt = mcpTooltipEl.getBoundingClientRect();
    var left = Math.max(4, Math.min(r.left + r.width / 2 - tt.width / 2, innerWidth - tt.width - 4));
    mcpTooltipEl.style.left = left + 'px';
    mcpTooltipEl.style.top = (r.top - tt.height - 4) + 'px';
  }
  function hideMcpTooltip() {
    if (mcpTooltipEl) { mcpTooltipEl.remove(); mcpTooltipEl = null; }
    mcpTooltipTile = null;
  }

  // Tile state (audit §4.6): amber = needs auth, red = failed,
  // blue = enabled (in the chat allowlist), no fill = available.
  function mcpTileState(s) {
    var connected = s.status.indexOf('Connected') !== -1;
    if (!connected && s.status.indexOf('auth') !== -1) return 'auth';
    if (!connected) return 'failed';
    return enabledMcps.indexOf(s.id) !== -1 ? 'enabled' : 'available';
  }

  var mcpFreshLoad = true; // fade tiles in on first population only

  function renderMcpList() {
    if (!mcpListEl) return;
    hideMcpTooltip();
    mcpListEl.innerHTML = '';
    if (!availableMcps.length) {
      var empty = document.createElement('span');
      empty.className = mcpListError ? 'mcp-error' : 'mcp-loading';
      empty.textContent = mcpListError || 'none registered';
      if (mcpListError) empty.title = mcpListError;
      mcpListEl.appendChild(empty);
      return;
    }
    var RANK = { enabled: 0, available: 1, auth: 2, failed: 3 };
    var sorted = availableMcps.slice().sort(function (a, b) {
      var r = RANK[mcpTileState(a)] - RANK[mcpTileState(b)];
      if (r !== 0) return r;
      // within a state: most used, then most recent, then name
      var ua = mcpUsage[a.id] || { count: 0, last: 0 };
      var ub = mcpUsage[b.id] || { count: 0, last: 0 };
      if (ub.count !== ua.count) return ub.count - ua.count;
      if (ub.last !== ua.last) return ub.last - ua.last;
      return a.displayName.localeCompare(b.displayName);
    });
    var fade = mcpFreshLoad;
    mcpFreshLoad = false;
    sorted.forEach(function (s, i) {
      var tile = buildMcpTile(s);
      if (fade) {
        tile.classList.add('fade-in');
        tile.style.animationDelay = Math.min(i * 20, 400) + 'ms';
      }
      mcpListEl.appendChild(tile);
    });
  }

  function monogram(name) {
    var words = name.replace(/\(.*\)/, '').trim().split(/\s+/);
    if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
    // one word: two letters, 'Ab' style
    var w = words[0] || name;
    return w.slice(0, 1).toUpperCase() + w.slice(1, 2).toLowerCase();
  }

  function buildMcpTile(s) {
    var state = mcpTileState(s);
    var tile = document.createElement('button');
    tile.className = 'mcp-tile ' + state + (pendingAuthId === s.id ? ' authing' : '');
    tile.dataset.mcpId = s.id;
    tile.addEventListener('mouseenter', function () {
      var st = mcpTileState(s);
      var detail;
      if (pendingAuthId === s.id) detail = 'Authorising…';
      else if (st === 'enabled') detail = 'Connected';
      else if (st === 'available') detail = 'Available';
      else if (st === 'auth') detail = 'Click to authorise';
      else detail = 'Error: ' + String(s.status || 'unknown').replace(/^[^a-zA-Z]+/, '');
      showMcpTooltip(tile, s.displayName, detail);
    });
    tile.addEventListener('mouseleave', hideMcpTooltip);
    // Tiles are vector-or-monogram, nothing else: bundled/CDN brand SVGs
    // render via currentColor; anything without a vector gets the
    // two-letter monogram. (Favicon masking removed — bad experience.)
    // The icon comes from a remote server, so it is shown as an image mask
    // (a vector used as an image cannot run anything), never as inline markup.
    var iconUrl = (typeof SafeMarkdown !== 'undefined') ? SafeMarkdown.safeSvgIconDataUrl(s.icon) : null;
    if (iconUrl) {
      var span = document.createElement('span');
      span.className = 'gicon gicon-mask';
      span.style.webkitMaskImage = 'url("' + iconUrl + '")';
      tile.appendChild(span);
    } else {
      var mono = document.createElement('span');
      mono.className = 'monogram';
      mono.textContent = monogram(s.displayName);
      tile.appendChild(mono);
    }
    tile.addEventListener('click', function () {
      // state changes animate in place (CSS background transition);
      // sort order corrects on the next list refresh, not mid-click
      var st = mcpTileState(s);
      if (st === 'available' || st === 'enabled') {
        if (st === 'available') {
          enabledMcps.push(s.id);
          // enabling stamps recency so fresh picks pin left next refresh
          var u = mcpUsage[s.id] || { count: 0, last: 0 };
          u.last = Date.now();
          mcpUsage[s.id] = u;
        } else {
          enabledMcps = enabledMcps.filter(function (x) { return x !== s.id; });
        }
        saveChat();
        playMcpTick(st === 'available'); // 'available' → we just enabled it
        tile.classList.remove('enabled', 'available');
        tile.classList.add(mcpTileState(s));
      } else if (st === 'auth' && !pendingAuthId && ws && ws.readyState === 1) {
        pendingAuthId = s.id;
        ws.send(JSON.stringify({ type: 'auth_mcp', id: s.id }));
        tile.classList.add('authing');
      }
    });
    return tile;
  }

  // ── Version + update check ──

  var versionData = { version: 'dev', commit: null };
  var RELEASES_LATEST_URL = 'https://api.github.com/repos/spendolas/gaffer-ae/releases/latest';
  var RELEASE_CACHE_KEY = 'gafferReleaseCache';
  var isDevInstall = false; // panel dir lives inside a git checkout
  var lastUpdateCheckAt = 0;
  try { lastUpdateCheckAt = Number(localStorage.getItem('gafferLastUpdateCheckAt')) || 0; } catch (e) { /* ignore */ }

  function renderLastUpdateCheck() {
    var el = document.getElementById('setLastCheck');
    if (!el) return;
    if (!lastUpdateCheckAt) { el.textContent = 'Never'; return; }
    var age = Math.max(0, Date.now() - lastUpdateCheckAt);
    if (age < 60000) el.textContent = 'Just now';
    else if (age < 3600000) el.textContent = Math.floor(age / 60000) + 'm ago';
    else if (age < 86400000) el.textContent = Math.floor(age / 3600000) + 'h ago';
    else el.textContent = new Date(lastUpdateCheckAt).toLocaleDateString();
  }

  function markUpdateChecked() {
    lastUpdateCheckAt = Date.now();
    try { localStorage.setItem('gafferLastUpdateCheckAt', String(lastUpdateCheckAt)); } catch (e) { /* ignore */ }
    renderLastUpdateCheck();
  }

  // A dev install symlinks the panel out of a git repo — tarball updates
  // would clobber uncommitted work (update.sh refuses too; this is the UX
  // half). Kernel path resolution follows the symlink, so <ext>/../.git
  // hits the repo's .git. ExtendScript File objects collapse ".." textually,
  // hence callSystem instead.
  function detectDevInstall() {
    var extPath = cs.getSystemPath(SystemPath.EXTENSION);
    var p = extPath.replace(/'/g, "\\'");
    // One shell-out: confirm the repo AND read the live HEAD. Kernel path
    // resolution follows the symlink, so <ext>/.. is the repo root. Append
    // '+' when the working tree is dirty. Returns "dev:<hash>[+]" or "prod".
    var jsx = '(function(){'
      + 'if ($.os.indexOf("Windows") !== -1) return "prod";'
      + 'return system.callSystem("bash -c \'D=\\"' + p + '/..\\"; if test -d \\"$D/.git\\"; then h=$(git -C \\"$D\\" rev-parse --short HEAD 2>/dev/null); git -C \\"$D\\" diff --quiet 2>/dev/null || h=\\"$h+\\"; echo \\"dev:$h\\"; else echo prod; fi\'");'
      + '})()';
    cs.evalScript(jsx, function (result) {
      var s = String(result);
      isDevInstall = s.indexOf('dev') === 0;
      if (!isDevInstall) return;
      availableUpdateVersion = null;
      updateBannerEl.classList.remove('visible');
      syncSettingsUpdateButton();
      // Show the REAL git HEAD, not the frozen version.json commit.
      var m = s.match(/dev:([0-9a-f]{4,}\+?)/i);
      if (m && m[1]) {
        var base = versionTextEl.textContent.replace(/\s*\([0-9a-f]+\)/i, '');
        versionTextEl.textContent = base + ' (' + m[1] + ')';
        // Keep update state and the visible dev label on the same live HEAD.
        // The trailing + is a dirty-tree display marker, not part of the hash.
        versionData.commit = m[1].replace(/\+$/, '');
      }
      versionTextEl.textContent = versionTextEl.textContent + ' · dev';
      versionTextEl.title = 'Dev install — build number is the live git HEAD'
        + (m && m[1] && m[1].charAt(m[1].length - 1) === '+' ? ' (uncommitted changes present)' : '')
        + '. Update with git pull, not the panel updater.';
    });
  }

  function loadVersion() {
    var path = cs.getSystemPath(SystemPath.EXTENSION) + '/version.json';
    var jsx = "(function(){var f=new File('" + path.replace(/'/g, "\\'") + "');if(!f.exists)return '';f.open('r');var d=f.read();f.close();return d;})()";
    cs.evalScript(jsx, function (result) {
      if (result && result !== 'undefined') {
        try {
          versionData = JSON.parse(result);
          var label = 'v' + (versionData.version || 'dev');
          if (versionData.commit) label += ' (' + versionData.commit.substring(0, 7) + ')';
          versionTextEl.textContent = label;
          // An update remembered from a dismissed banner may since have been
          // installed outside this panel. Reconcile it against the local version.
          if (availableUpdateVersion && !UpdateState.isNewerVersion(availableUpdateVersion, versionData.version)) {
            availableUpdateVersion = null;
          }
          syncSettingsUpdateButton();
        } catch (e) { /* ignore */ }
      } else {
        versionTextEl.textContent = 'v(dev)';
      }
      detectDevInstall(); // after label is set — it appends to it
      // Post-update verdict: if we attempted an update just before this
      // reload and the local version did not reach the target, the script
      // failed, so say so. A commit-keyed attempt from a pre-0.11 panel is
      // cleared without a message (updateVerdict returns 'stale').
      try {
        var attempt = JSON.parse(localStorage.getItem('gafferUpdateAttempt') || 'null');
        var verdict = UpdateState.updateVerdict(attempt, versionData.version, Date.now());
        if (verdict !== 'none') localStorage.removeItem('gafferUpdateAttempt');
        if (verdict === 'failed') {
          showChatNotice('Update did not complete. The updater log has details: '
            + '%TEMP%\\gaffer-update.log (Windows) / /tmp/gaffer-update.log (macOS). '
            + 'You can also run the update script manually from the daemon folder.');
        }
      } catch (e) { /* ignore */ }
    });
  }

  function checkForUpdate(silent) {
    if (isDevInstall) {
      availableUpdateVersion = null;
      updateBannerEl.classList.remove('visible');
      syncSettingsUpdateButton();
      markUpdateChecked();
      if (!silent) showModal('Dev install (git checkout), the panel updater is disabled. Pull changes with git instead.');
      return;
    }
    // Ask GitHub for the latest published release. Revalidate with the ETag
    // from the last answer: a 304 does not count against the 60 per hour
    // unauthenticated limit. 403 / 429 (rate limit) and 404 (no release yet)
    // mean "no update info": leave the banner and CTA alone, and do not
    // record a check.
    var cache = null;
    try { cache = UpdateState.parseReleaseCache(localStorage.getItem(RELEASE_CACHE_KEY)); } catch (e) { cache = null; }
    var headers = { 'Accept': 'application/vnd.github+json' };
    if (cache) headers['If-None-Match'] = cache.etag;
    fetch(RELEASES_LATEST_URL, { cache: 'no-store', headers: headers })
      .then(function (r) {
        if (r.status !== 200) return { status: r.status, json: null, etag: null };
        return r.json().then(
          function (json) { return { status: 200, json: json, etag: r.headers.get('ETag') }; },
          function () { return { status: 200, json: null, etag: null }; }
        );
      })
      .then(function (res) {
        var out = UpdateState.readReleaseResponse(res.status, res.json, res.etag, cache, isMacOS() ? 'mac' : 'win');
        if (out.kind === 'no-info') {
          if (!silent) showModal('Could not check for updates right now, try again later.');
          return;
        }
        if (out.kind === 'error') throw new Error(out.message);
        if (out.cache) {
          try { localStorage.setItem(RELEASE_CACHE_KEY, JSON.stringify(out.cache)); } catch (e) { /* ignore */ }
        }
        markUpdateChecked();
        var decision = UpdateState.decideUpdate(out.release, versionData.version, dismissedUpdateVersion);
        if (decision.state === 'local-unknown') {
          if (!silent) showModal('Local version unknown. Reinstall to enable updates.');
          return;
        }
        // Up to date unless the release is a genuinely NEWER version with this
        // platform's update asset attached. An equal or older release must
        // never surface as an available update (that offered a downgrade).
        if (decision.state === 'up-to-date') {
          availableUpdateVersion = null;
          updateBannerEl.classList.remove('visible');
          syncSettingsUpdateButton();
          if (!silent) showModal('Gaffer is up to date (v' + versionData.version + ')');
          return;
        }
        // Availability is durable for the session; banner dismissal is only a
        // presentation preference and must never remove the Settings safeguard.
        availableUpdateVersion = out.release.version;
        syncSettingsUpdateButton();
        if (!decision.showBanner) return;
        resetUpdateBannerButtons();
        updateTextEl.textContent = 'Update available, v' + out.release.version;
        updateBannerEl.classList.add('visible');
        syncSettingsUpdateButton();
      }).catch(function (e) {
        markUpdateChecked();
        // If-None-Match is not CORS-safelisted, so a check that sends the
        // cached ETag goes through a preflight. If that request is refused (a
        // proxy stripping CORS headers, a policy change), drop the cache so
        // the next check goes out without the header instead of failing the
        // same way every time.
        if (headers['If-None-Match']) {
          try { localStorage.removeItem(RELEASE_CACHE_KEY); } catch (e2) { /* ignore */ }
        }
        if (!silent) showModal('Update check failed: ' + e.message);
      });
  }

  // Shared reset so a stuck-update state (Force stop & retry shown, Update
  // hidden) never bleeds into a later, genuinely fresh "Update available"
  // banner or a dismiss.
  function resetUpdateBannerButtons() {
    updateBtnEl.style.display = '';
    forceStopUpdateBtnEl.style.display = 'none';
  }

  // Kills whatever holds the daemon's port directly from Node, bypassing
  // update.ps1/update.sh entirely — sidesteps the whole $ErrorActionPreference
  // class of bug (2026-09-01: a plain, non-forceful taskkill inside that
  // script could abort the update mid-run). Best-effort: callback always
  // fires, even if the kill itself failed or nothing was listening.
  function forceStopDaemonPort(callback) {
    daemonKilledByPanelAt = Date.now(); // its SIGKILL must not read as Gatekeeper
    try {
      var cp = require('child_process');
      var isWin = process.platform === 'win32';
      var child;
      if (isWin) {
        var ps = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
        var cmd = 'Get-NetTCPConnection -LocalPort 9823 -State Listen -ErrorAction SilentlyContinue | '
          + 'Select-Object -ExpandProperty OwningProcess -Unique | '
          + 'ForEach-Object { taskkill /PID $_ /F /T }';
        child = cp.spawn(ps, ['-NoProfile', '-Command', cmd], { windowsHide: true, stdio: 'ignore' });
      } else {
        child = cp.spawn('bash', ['-c',
          'kill -KILL $(lsof -nP -iTCP:9823 -sTCP:LISTEN -t 2>/dev/null) 2>/dev/null; exit 0'
        ], { stdio: 'ignore' });
      }
      var done = false;
      var finish = function () { if (!done) { done = true; callback(); } };
      child.on('exit', finish);
      child.on('error', finish);
      setTimeout(finish, 5000); // don't let a hung kill command block the retry
    } catch (e) {
      console.error('Gaffer: force-stop daemon port failed', e);
      callback();
    }
  }

  // Mirrors the single-updater lock in update.sh / update.ps1: an updater
  // holds <tmp>/gaffer-update.lock (a dir with a pid file on macOS, a pid
  // file on Windows) for its whole run, and a second one exits at once with
  // busy:already-running. Returns the live holder's pid, or 0 when no updater
  // is running by the scripts' own rules (no lock, dead pid, or a lock older
  // than their 15 minute takeover age). Needs the panel's Node context; without
  // it the answer is "not running", which is what the panel assumed before.
  function runningUpdaterPid() {
    if (typeof require === 'undefined') return 0;
    try {
      var fs = require('fs');
      var isWin = process.platform === 'win32';
      var lock = isWin
        ? (process.env.TEMP || 'C:\\Windows\\Temp') + '\\gaffer-update.lock'
        : (process.env.TMPDIR || '/tmp') + '/gaffer-update.lock';
      var st = fs.statSync(lock);
      if (Date.now() - st.mtimeMs > 15 * 60 * 1000) return 0;
      var pid = parseInt(String(fs.readFileSync(isWin ? lock : lock + '/pid', 'utf8')).trim(), 10);
      if (!(pid > 0)) return 0;
      process.kill(pid, 0); // throws when no such process
      return pid;
    } catch (e) {
      return 0;
    }
  }

  // The updater's log, where both scripts write their result line (update.sh:
  // ${TMPDIR:-/tmp}/gaffer-update.log, update.ps1: Start-Transcript to
  // %TEMP%\gaffer-update.log). The panel spawns them with its own env, so the
  // same variables name the same file. Needs CEP Node; null without it.
  function updaterLogPath() {
    if (typeof require === 'undefined' || typeof process === 'undefined') return null;
    return process.platform === 'win32'
      ? (process.env.TEMP || 'C:\\Windows\\Temp') + '\\gaffer-update.log'
      : String(process.env.TMPDIR || '/tmp').replace(/\/+$/, '') + '/gaffer-update.log';
  }

  // One update or repair the panel is waiting on: mode 'update' | 'repair',
  // the log's size when it started (the result line is looked for only in
  // what the log gains after that), and whether the updater the panel
  // started has exited. Taken BEFORE the updater starts.
  var updateRun = null;
  // Set by an updater result err:runtime-swap (the runtime swap or recovery
  // failed after the daemon was stopped): the install may be unfinished, so
  // Settings offers Repair and the next run repairs. A reload clears it.
  var updateLeftUnfinished = false;
  function beginUpdateRun(mode) {
    var run = { mode: mode, logPath: updaterLogPath(), logStart: 0, exited: false };
    if (run.logPath) {
      try { run.logStart = require('fs').statSync(run.logPath).size; } catch (e) { run.logStart = 0; }
    }
    updateRun = run;
    return run;
  }

  // What the updater log gained since the run started (pure slice logic in
  // GafferUpdateState.readUpdateLogSlice): '' when nothing yet or no log
  // file, null when it cannot be read. A second updater (a manual run, or
  // the one ours found busy) appends to the same log after our offset; its
  // ok:/err: is the latest result and ends our wait too, which is intended.
  function readUpdateLogSince(run) {
    if (!run || !run.logPath) return null;
    var fs, B;
    try { fs = require('fs'); B = require('buffer').Buffer; } catch (e) { return null; } // CEP may not expose a global Buffer
    return UpdateState.readUpdateLogSlice(fs, run.logPath, run.logStart, function (n) { return B.alloc(n); });
  }

  // Ends a wait that failed: the updater reported err:<code>, exited with no
  // result line, or the give-up passed (code null). The banner stays up with
  // "Force stop & retry" instead of hiding: a stuck update usually means
  // something still holds the daemon port, and that button kills it directly
  // rather than making the user hand-run a PowerShell command over chat.
  function showUpdateFailure(run, code, actionsEl) {
    updateRun = null;
    if (UpdateState.failureNeedsRepair(code)) {
      updateLeftUnfinished = true;
    }
    window.__gafferUpdating = false;
    syncSettingsUpdateButton();
    var text = UpdateState.updateFailureText(run.mode, code, run.logPath);
    // The banner and chat notice live in the chat view, which the welcome
    // screen covers while the daemon is down; the toast is seen on any screen.
    showKeyedToast(UpdateState.updateToast('fail', run.mode, code, run.logPath));
    updateTextEl.textContent = text.banner;
    if (actionsEl) actionsEl.style.display = '';
    updateBtnEl.style.display = 'none';
    forceStopUpdateBtnEl.style.display = '';
    updateBannerEl.classList.add('visible');
    showChatNotice(text.notice);
  }

  // Poll every 5 s until the run is over (GafferUpdateState.updateWaitStep):
  // the updater's ok:<version> (a repair keeps its version, so this is its
  // only signal) or a moved version.json reloads the panel; its err:<code>
  // ends the wait at once with that code's text, except err:stopped (a
  // signalled updater, usually a stuck one a newer updater took over): the
  // taker's result follows in the same log, so that wait goes on to the give-up. The updater writes
  // version.json last, so reloading earlier would load half-copied files.
  // After 180s with neither the banner offers "Force stop & retry", unless
  // the updater still holds its lock: then it is alive and working (a slow
  // runtime download, say), a second updater would only exit busy, so wait
  // one more window instead.
  function waitForUpdatedVersion(startVersion, actionsEl) {
    var run = updateRun || beginUpdateRun('update');
    var path = cs.getSystemPath(SystemPath.EXTENSION) + '/version.json';
    var jsx = "(function(){var f=new File('" + path.replace(/'/g, "\\'") + "');if(!f.exists)return '';f.open('r');var d=f.read();f.close();return d;})()";
    var waited = 0;
    var extended = false;
    var timer = setInterval(function () {
      waited += 5000;
      cs.evalScript(jsx, function (result) {
        var logText = readUpdateLogSince(run);
        // No result in the log (unreadable, or the ExtendScript route's updater
        // saw another TMPDIR and wrote elsewhere): use callSystem's output if it has one.
        if (!UpdateState.lastUpdaterResult(logText) && run.output && UpdateState.lastUpdaterResult(run.output)) logText = run.output;
        // Give up at 180 s, or one window later while an updater still holds
        // the lock (see below).
        var atLimit = waited >= 180000;
        var extend = atLimit && !extended && !!runningUpdaterPid();
        var step = UpdateState.updateWaitStep({
          mode: run.mode,
          startVersion: startVersion,
          diskJson: result,
          logText: logText,
          exited: run.exited,
          giveUp: atLimit && !extend
        });
        if (step.action === 'reload') {
          clearInterval(timer);
          try { localStorage.removeItem('gafferUpdateAttempt'); } catch (e) { /* ignore */ }
          showKeyedToast(UpdateState.updateToast('ok', run.mode));
          setTimeout(function () { location.reload(); }, UpdateState.RELOAD_AFTER_OK_MS); // fresh panel + fresh daemon
        } else if (step.action === 'fail') {
          clearInterval(timer);
          // Reported here; the post-reload verdict must not report it again.
          try { localStorage.removeItem('gafferUpdateAttempt'); } catch (e) { /* ignore */ }
          showUpdateFailure(run, step.code, actionsEl);
        } else if (atLimit) {
          if (extend) {
            extended = true;
            waited = 0;
            updateTextEl.textContent = 'Still updating, this is taking longer than usual…';
            return;
          }
          clearInterval(timer);
          showUpdateFailure(run, null, actionsEl);
        }
      });
    }, 5000);
  }

  function forceStopAndRetryUpdate() {
    // Never start a second updater next to a live one: the scripts' lock
    // makes the newcomer exit busy anyway, and before the lock existed two
    // of them could interleave and corrupt the install. Wait for the one
    // that is running to finish (or to be judged abandoned) instead.
    if (runningUpdaterPid()) {
      updateTextEl.textContent = 'An update is still running, waiting for it to finish…';
      var actionsEl = updateBannerEl.querySelector('.actions');
      if (actionsEl) actionsEl.style.display = 'none';
      window.__gafferUpdating = true;
      syncSettingsUpdateButton();
      var waitMode = updateRunPlan().mode;
      beginUpdateRun(waitMode); // its result lands in the log from here on
      showKeyedToast(UpdateState.updateToast('start', waitMode));
      waitForUpdatedVersion(versionData.version, actionsEl);
      return;
    }
    updateTextEl.textContent = 'Stopping…';
    forceStopUpdateBtnEl.disabled = true;
    forceStopDaemonPort(function () {
      forceStopUpdateBtnEl.disabled = false;
      runUpdate();
    });
  }

  // What a click on Update / Repair runs. repair: the launch was refused for
  // a runtime reason, so the updater re-provisions the runtime even when it
  // looks current (update.sh --repair, update.ps1 -Repair). mode 'repair'
  // when no newer release is there (the version will not change), else
  // 'update' (a newer release, which then also repairs).
  function updateRunPlan() {
    var repair = UpdateState.isRepairableLaunchError(daemonLaunchCode) || updateLeftUnfinished;
    var available = !!availableUpdateVersion
      && UpdateState.isNewerVersion(availableUpdateVersion, versionData && versionData.version);
    return { repair: repair, mode: repair && !available ? 'repair' : 'update' };
  }

  function runUpdate() {
    resetUpdateBannerButtons();
    if (isDevInstall) {
      availableUpdateVersion = null;
      showModal('Dev install (git checkout), the panel updater is disabled. Pull changes with git instead.');
      updateBannerEl.classList.remove('visible');
      syncSettingsUpdateButton();
      return;
    }
    if (chatBusy) {
      showModal('Please wait for current response to finish before updating.');
      return;
    }
    var extPath = cs.getSystemPath(SystemPath.EXTENSION);
    var daemonDir = extPath + '/daemon';
    var plan = updateRunPlan();
    // Before the updater starts: its result line is read from what the log
    // gains after this point.
    var run = beginUpdateRun(plan.mode);

    function reloadAfterUpdate() {
      // The updater needs ~30-60s (download, plus about 54 MB when the
      // runtime is re-provisioned); waitForUpdatedVersion reloads the panel
      // on its ok: line or once the on-disk version.json moves.
      try {
        localStorage.setItem('gafferUpdateAttempt', JSON.stringify({
          target: availableUpdateVersion || null,
          at: Date.now(),
        }));
      } catch (e) { /* ignore */ }
      updateTextEl.textContent = plan.mode === 'repair' ? 'Repairing…' : 'Updating…';
      // Seen on every screen (the banner is not, under the welcome screen);
      // replaces a launch error toast for the problem being repaired.
      showKeyedToast(UpdateState.updateToast('start', plan.mode));
      var actionsEl = updateBannerEl.querySelector('.actions');
      if (actionsEl) actionsEl.style.display = 'none'; // no CTAs mid-update
      // Repair starts from Settings with no banner up: show it, so the run is visible.
      if (plan.mode === 'repair') updateBannerEl.classList.add('visible');
      window.__gafferUpdating = true; // pauses daemon auto-respawn
      syncSettingsUpdateButton(); // prevent a second update launch from Settings
      waitForUpdatedVersion(versionData.version, actionsEl);
    }

    function runViaExtendScript() {
      var jsx = '(function(){'
        + 'var isWin = $.os.indexOf("Windows") !== -1;'
        + 'var dir = "' + extPath.replace(/\\/g, '/') + '/daemon";'
        + 'if (isWin) return system.callSystem("powershell -NoProfile -ExecutionPolicy Bypass -File \\"" + dir + "/update.ps1\\"' + (plan.repair ? ' -Repair' : '') + '");'
        + 'return system.callSystem("bash \\"" + dir + "/update.sh\\"' + (plan.repair ? ' --repair' : '') + '");'
        + '})()';
      cs.evalScript(jsx, function (result) {
        console.log('Gaffer: update result (ExtendScript):', result);
        // callSystem returns when the updater has exited. Its output is the
        // fallback result source when the log cannot be read (Windows prints
        // the result line to stdout too; update.sh sends everything to its log).
        run.exited = true;
        run.output = String(result == null ? '' : result);
        reloadAfterUpdate();
      });
    }

    // Prefer Node spawn (Apple Silicon-safe), fall back to ExtendScript.
    if (typeof require !== 'undefined') {
      try {
        var cp = require('child_process');
        var isWin = process.platform === 'win32';
        var cmd, args;
        if (isWin) {
          // absolute path — CEP's stripped PATH may not resolve bare
          // 'powershell', and spawn failures are ASYNC (error event), so a
          // bad resolution used to look like a successful no-op
          cmd = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
          args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', daemonDir + '\\update.ps1'];
          if (plan.repair) args.push('-Repair');
        } else {
          cmd = 'bash';
          args = [daemonDir + '/update.sh'];
          if (plan.repair) args.push('--repair');
        }
        // stdio must be real file handles: detached + stdio:'ignore' silently
        // kills the child on some Node/Windows combos (verified on Win11) —
        // the daemon spawn survives for exactly this reason
        var ufs = require('fs');
        var ulog = isWin
          ? (process.env.TEMP || 'C:\\Windows\\Temp') + '\\gaffer-update-spawn.log'
          : '/tmp/gaffer-update-spawn.log';
        var uout = ufs.openSync(ulog, 'a');
        // Windows: detached kills the child silently on Node v24 combos
        // (verified isolation table in the field handoff); the child
        // survives location.reload() anyway — CEP's Node context is
        // process-scoped, not document-scoped. Mac keeps detached (proven).
        var child = cp.spawn(cmd, args, { detached: !isWin, stdio: ['ignore', uout, uout], windowsHide: true });
        var spawnFailed = false;
        child.on('exit', function () { run.exited = true; });
        child.on('error', function (e) {
          spawnFailed = true;
          console.error('Gaffer: Node spawn of updater failed — ExtendScript fallback', e);
          runViaExtendScript();
        });
        child.unref();
        // spawn errors surface asynchronously — give them a beat before
        // declaring victory and reloading
        setTimeout(function () {
          if (!spawnFailed) {
            console.log('Gaffer: update spawned via Node');
            reloadAfterUpdate();
          }
        }, 400);
        return;
      } catch (e) {
        console.error('Gaffer: update spawn (Node) failed, falling back', e);
      }
    }

    runViaExtendScript();
  }

  function dismissUpdate() {
    if (availableUpdateVersion) {
      dismissedUpdateVersion = availableUpdateVersion;
      saveChat();
    }
    updateBannerEl.classList.remove('visible');
    resetUpdateBannerButtons();
    syncSettingsUpdateButton();
  }

  // ── Input handlers ──

  sendBtnEl.addEventListener('click', sendChatMessage);
  stopBtnEl.addEventListener('click', stopChat);
  // Clear/Reload live inside <summary> — preventDefault stops the click
  // from also toggling the details element.
  // Action spell (291:11938) — hover description in the summary row for
  // the left-cluster controls. Fades with the shared 0.15s state ease.
  var actionSpellEl = document.getElementById('actionSpell');
  // Right-align derives from where the hovered control lives, not a flag: the
  // spell sits inside the left cluster (.activity-status), so anything hovered
  // OUTSIDE that cluster is a right-stack control and pulls the spell over to
  // it. New right-stack icons inherit this automatically — no per-call wiring.
  var spellCluster = actionSpellEl && actionSpellEl.closest('.activity-status');
  function wireSpell(el, getText) {
    if (!el || !actionSpellEl) return;
    el.addEventListener('mouseenter', function () {
      actionSpellEl.textContent = getText();
      actionSpellEl.classList.toggle('align-right', !(spellCluster && spellCluster.contains(el)));
      actionSpellEl.classList.add('visible');
    });
    el.addEventListener('mouseleave', function () {
      actionSpellEl.classList.remove('visible');
    });
  }
  wireSpell(statusWrapEl, function () {
    // Connected: the usage in short. Otherwise the star is the news.
    if (ledEl.classList.contains('connected') && typeof GafferUsage !== 'undefined') return usageView().label;
    return 'Gaffer ' + statusText.toLowerCase();
  });
  wireSpell(clearBtnEl, function () { return clearBtnEl.title || 'Clear chat'; });
  wireSpell(document.getElementById('reloadBtn'), function () {
    return document.getElementById('reloadBtn').title || 'Reload panel';
  });

  clearBtnEl.addEventListener('click', function (e) {
    e.preventDefault();
    showModal("This clears the current conversation and can't be undone.", {
      title: 'Clear chat?', confirmLabel: 'Clear', cancelLabel: 'Cancel',
      danger: true, dismissible: true, dontShowAgain: { key: 'clear-chat' }, onConfirm: clearChat
    });
  });
  document.getElementById('reloadBtn').addEventListener('click', function (e) {
    e.preventDefault();
    location.reload();
  });

  // ── Custom selects (Figma atom): model, context variant, effort ──
  // Model + effort options are NOT hardcoded — Settings asks the daemon for a
  // fresh Anthropic catalog each time it opens. Until then the selector stays
  // locked around the safe default.
  function labelize(v) {
    if (typeof v !== 'string') return '';
    if (v === 'xhigh') return 'Extra High';
    // A restored pinned version can briefly precede the fresh model response,
    // so don't expose the internal select value while its options rebuild.
    if (v.indexOf('id:') === 0) return versionLabel(v.substring(3));
    return v.charAt(0).toUpperCase() + v.slice(1);
  }
  var MODELS = ['fable', 'opus', 'sonnet', 'haiku'].map(function (v) { return { value: v, label: labelize(v) }; });
  // Variant = "Latest" or a pinned specific version. Pinned versions come
  // from the daemon's CLI-state discovery and are full ids carried as
  // 'id:<full-id>'. There's no context-window toggle here — a model's real
  // window (200K or 1M) is used automatically, never a per-conversation choice.
  var modelVersions = {}; // family -> [full ids], daemon-pushed
  var modelCapabilities = null; // key -> { oneM, efforts, entitlement }
  function versionLabel(id) {
    return id.replace(/^claude-[a-z]+-/, '').replace(/-\d{8}$/, '').replace(/-/g, '.');
  }
  function variantOptionsFor(family) {
    var opts = [{ value: 'standard', label: 'Latest' }];
    (modelVersions[family] || []).forEach(function (id) {
      opts.push({ value: 'id:' + id, label: versionLabel(id) });
    });
    return opts;
  }
  // Effort is a custom dot-slider (not a popup select). EFFORT_LEVELS is the
  // full ordered scale; discoveredEfforts is what the current daemon/model
  // actually allows (defaults to the full scale until the daemon reports).
  var EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
  var discoveredEfforts = EFFORT_LEVELS.slice();
  // globalEfforts: the daemon's back-compat/fallback list (data.efforts), used
  // when effortsByModel is absent or has no entry for the current model.
  var globalEfforts = EFFORT_LEVELS.slice();
  // effortsByModel: per-model efforts map from the daemon
  // ({ modelId: [efforts...] }). An explicit [] means the model has no effort
  // control; null means an older daemon has not sent capability data yet.
  var effortsByModel = null;
  // Generic popup select: options is [{value,label}], get/set close over the
  // state var. Popup goes position:fixed on open so the drawer's
  // overflow:hidden (animation requirement) can't clip it. Returned handle
  // exposes update() and setOptions() for CLI-discovered rebuilds.
  function makeSelect(btnEl, popupEl, labelEl, options, get, set) {
    function update() {
      var cur = null;
      for (var i = 0; i < options.length; i++) if (options[i].value === get()) cur = options[i];
      labelEl.textContent = cur ? cur.label : labelize(get());
      var opts = popupEl.querySelectorAll('.option');
      for (var j = 0; j < opts.length; j++) {
        opts[j].classList.toggle('selected', opts[j].dataset.value === get());
      }
    }
    function build() {
      popupEl.innerHTML = '';
      options.forEach(function (o) {
        var opt = document.createElement('span');
        opt.className = 'option';
        opt.dataset.value = o.value;
        opt.textContent = o.label;
        opt.addEventListener('click', function () {
          set(o.value);
          popupEl.hidden = true;
          update();
          saveChat();
        });
        popupEl.appendChild(opt);
      });
    }
    build();
    btnEl.addEventListener('click', function (e) {
      e.preventDefault();
      popupEl.hidden = !popupEl.hidden;
      if (!popupEl.hidden) {
        var r = btnEl.getBoundingClientRect();
        var s = popupEl.style;
        s.position = 'fixed';
        s.left = r.left + 'px';
        s.bottom = (window.innerHeight - r.top + 2) + 'px';
        s.minWidth = r.width + 'px';
      }
      update();
    });
    document.addEventListener('click', function (e) {
      if (!popupEl.hidden && !btnEl.contains(e.target) && !popupEl.contains(e.target)) {
        popupEl.hidden = true;
      }
    });
    return {
      update: update,
      setOptions: function (next) { options = next; build(); update(); },
    };
  }
  var modelSelect = makeSelect(
    modelSelectBtnEl, modelSelectPopupEl, modelSelectLabelEl, MODELS,
    function () { return currentModel; },
    function (v) {
      currentModel = v;
      rebuildVariantSelect(); // versions are family-specific
      applyEffortsForModel(); // dot count + clamp follow the new model
      renderEffort(); // keep the effort slider consistent on model switch
    }
  );
  var variantSelect = makeSelect(
    document.getElementById('setVariantBtn'), document.getElementById('setVariantPopup'),
    document.getElementById('setVariantLabel'), variantOptionsFor(currentModel),
    function () { return currentVariant; }, function (v) {
      currentVariant = v;
      applyEffortsForModel();
      renderEffort();
    }
  );
  function rebuildVariantSelect() {
    var opts = variantOptionsFor(currentModel);
    var valid = false;
    for (var i = 0; i < opts.length; i++) if (opts[i].value === currentVariant) valid = true;
    if (!valid) currentVariant = 'standard'; // pinned version orphaned by model switch
    variantSelect.setOptions(opts);
  }
  var updateModelSelect = modelSelect.update;
  var updateVariantSelect = variantSelect.update;
  // Given an effort no longer in `levels`, return the closest one on the full
  // EFFORT_LEVELS scale (so 'max' clamps to the highest still-allowed level).
  function nearestEffort(target, levels) {
    if (levels.indexOf(target) >= 0) return target;
    var ti = EFFORT_LEVELS.indexOf(target);
    if (ti < 0) return levels[0];
    var best = levels[0], bestDist = Infinity;
    for (var i = 0; i < levels.length; i++) {
      var li = EFFORT_LEVELS.indexOf(levels[i]);
      if (li < 0) continue;
      var dist = Math.abs(li - ti);
      if (dist < bestDist) { bestDist = dist; best = levels[i]; }
    }
    return best;
  }
  // Resolve discoveredEfforts for the CURRENT model: prefer
  // effortsByModel[currentModel] (daemon-supplied, per-model) when present and
  // non-empty, else fall back to the global list. Re-clamps currentEffort to
  // the nearest level still valid on the resolved list. Safe to call even
  // when effortsByModel is null (old daemon) — falls straight through to
  // globalEfforts, same behavior as before this per-model wiring existed.
  function applyEffortsForModel() {
    var selectedKey = currentVariant.indexOf('id:') === 0 ? currentVariant.slice(3) : currentModel;
    var hasPerModel = effortsByModel && Object.prototype.hasOwnProperty.call(effortsByModel, selectedKey);
    var perModel = hasPerModel ? effortsByModel[selectedKey] : null;
    var levels = hasPerModel ? (Array.isArray(perModel) ? perModel : []) : globalEfforts;
    discoveredEfforts = levels.slice();
    currentEffort = discoveredEfforts.length ? nearestEffort(currentEffort, discoveredEfforts) : null;
  }
  function applyModelOptions(data) {
    // A reply landed — cancel both the deferred-spinner timer and the safety
    // timeout so neither fires after we've resolved (a late spinner would flash).
    clearModelDiscoveryTimers();
    modelDiscoveryReason = data.modelAccess || null;
    if (data.live && Array.isArray(data.models) && data.models.length) {
      modelDiscoveryState = 'ready';
    } else {
      modelDiscoveryState = 'retry';
    }
    if (data.capabilitiesByModel && typeof data.capabilitiesByModel === 'object') {
      modelCapabilities = data.capabilitiesByModel;
    }
    if (Array.isArray(data.models) && data.models.length) {
      modelSelect.setOptions(data.models.map(function (v) { return { value: v, label: labelize(v) }; }));
      // A saved choice is not proof that it remains available. The fresh
      // catalog wins, preferring our default (Sonnet) when the account has it.
      if (data.models.indexOf(currentModel) === -1) {
        currentModel = data.models.indexOf('sonnet') !== -1 ? 'sonnet' : data.models[0];
      }
    }
    if (data.effortsByModel && typeof data.effortsByModel === 'object') {
      effortsByModel = data.effortsByModel;
    }
    if (Array.isArray(data.efforts) && data.efforts.length) {
      globalEfforts = data.efforts.slice();
    }
    if (data.versions && typeof data.versions === 'object') {
      modelVersions = data.versions;
    }
    // Variant validity and effort availability depend on the just-refreshed
    // catalog. Resolve them together, after both maps have been replaced.
    rebuildVariantSelect();
    if (effortsByModel || (Array.isArray(data.efforts) && data.efforts.length)) {
      applyEffortsForModel(); // dot count follows the current model's set
      renderEffort();
    }
    renderModelDiscovery();
  }

  // ── Effort dot-slider (Settings modal, 484:30131) ──
  // Custom <div> slider (never a native range): renders exactly
  // discoveredEfforts.length dots + a thumb inserted after the active index.
  // Click or drag the thumb; snaps to the nearest dot. Pointer-capture pattern
  // (preventDefault + setPointerCapture + window-level move/up) keeps the drag
  // bound to the slider under mouse/pen/touch even as the dots rebuild mid-drag.
  var DOT_FIG = ['484:30421', '484:31057', '484:31060', '484:31051', '484:31054'];
  var CIRC_FIG = ['484:30422', '484:31058', '484:31061', '484:31052', '484:31055'];
  function renderEffort() {
    var levels = discoveredEfforts;
    var lbl = document.getElementById('setEffortLabel');
    var slider = document.getElementById('setEffortDots');
    if (!levels.length) {
      // Effort not offered for this model. Figma 529:19259: the secondary value
      // label (Main Label 484:31618) is visible:false, so it's hidden — not a
      // dash — and the slider becomes a disabled pill reading "Not offered"
      // (484:30132), with no dots, thumb, or input.
      currentEffort = null;
      // Remove the secondary value from layout; the effort head reserves the
      // two-line height via CSS min-height and centers its content, so the lone
      // "Effort" caption sits vertically centered (aligned with the pill), while
      // the row keeps the offered variant's height. Figma 529:19259: Main Label
      // is visible:false and the caption is centered in the fixed-height frame.
      if (lbl) lbl.hidden = true;
      if (slider) {
        slider.hidden = false;
        slider.classList.add('is-na');
        slider.innerHTML = '';
        var na = document.createElement('span');
        na.className = 'e-na';
        na.textContent = 'Not offered';
        na.setAttribute('data-fig', 'I529:19259;484:30132');
        slider.appendChild(na);
      }
      return;
    }
    if (lbl) lbl.hidden = false;
    if (slider) { slider.hidden = false; slider.classList.remove('is-na'); }
    if (levels.indexOf(currentEffort) < 0) currentEffort = nearestEffort(currentEffort, levels);
    var idx = levels.indexOf(currentEffort); if (idx < 0) idx = 0;
    if (lbl) lbl.textContent = labelize(currentEffort);
    if (!slider) return;
    slider.innerHTML = '';
    var n = levels.length;
    // n dots, evenly space-between; the thumb + fill are ABSOLUTE overlays so the
    // thumb can follow the pointer freely during a drag and ease into the nearest
    // dot on release. Dots d<idx are "on" (blue); the thumb sits over dot[idx].
    for (var d = 0; d < n; d++) {
      var dt = document.createElement('span'); dt.className = 'e-dot' + (d <= idx ? ' on' : '');
      if (DOT_FIG[d]) dt.setAttribute('data-fig', 'I484:27883;' + DOT_FIG[d]);
      var circ = document.createElement('span'); circ.className = 'e-circ';
      if (CIRC_FIG[d]) circ.setAttribute('data-fig', 'I484:27883;' + CIRC_FIG[d]);
      dt.appendChild(circ); slider.appendChild(dt);
    }
    // Filled "handle" region (484:30252) grows from the left to the thumb; the
    // thumb (484:30631) + knob (484:30565) ride at its leading edge.
    var fill = document.createElement('span'); fill.className = 'e-fill';
    fill.setAttribute('data-fig', 'I484:27883;484:30252');
    var thumb = document.createElement('span'); thumb.className = 'e-thumb';
    thumb.setAttribute('data-fig', 'I484:27883;484:30631');
    var knob = document.createElement('span'); knob.className = 'e-knob';
    knob.setAttribute('data-fig', 'I484:27883;484:30565');
    thumb.appendChild(knob);
    slider.appendChild(fill); slider.appendChild(thumb);
    settleEffortToIdx(idx, false); // instant placement on a full render
  }
  // Track-relative center x of dot `idx` (measured live; even-split fallback).
  function effortDotCenterPx(idx) {
    var slider = document.getElementById('setEffortDots');
    if (!slider) return 0;
    var sr = slider.getBoundingClientRect();
    var dots = slider.querySelectorAll('.e-dot');
    if (dots[idx] && sr.width > 0) {
      var dr = dots[idx].getBoundingClientRect();
      return (dr.left + dr.width / 2) - sr.left;
    }
    var n = discoveredEfforts.length;
    return n > 1 ? (idx / (n - 1)) * (sr.width || 184) : 0;
  }
  // Nearest dot index to a track-relative x (measures live dot centers).
  function effortNearestIdx(px) {
    var slider = document.getElementById('setEffortDots');
    var n = discoveredEfforts.length;
    if (!slider || n <= 1) return 0;
    var sr = slider.getBoundingClientRect();
    var dots = slider.querySelectorAll('.e-dot');
    if (dots.length !== n || sr.width <= 0) {
      return Math.round(Math.max(0, Math.min(1, px / (sr.width || 184))) * (n - 1));
    }
    var best = 0, bd = Infinity;
    for (var i = 0; i < dots.length; i++) {
      var dr = dots[i].getBoundingClientRect();
      var c = (dr.left + dr.width / 2) - sr.left;
      var dist = Math.abs(px - c);
      if (dist < bd) { bd = dist; best = i; }
    }
    return best;
  }
  // Place the thumb + fill at track-x `px` (clamped). Does not change the effort.
  function positionEffortThumb(px) {
    var slider = document.getElementById('setEffortDots');
    if (!slider) return;
    var w = slider.clientWidth || 184;
    px = Math.max(0, Math.min(w, px));
    var thumb = slider.querySelector('.e-thumb');
    var fill = slider.querySelector('.e-fill');
    if (thumb) thumb.style.left = px + 'px';
    // Fill wraps the knob on its right too: extend past the thumb centre by the
    // knob half-width (8) + Figma's 2px pad, so the knob sits INSIDE the fill
    // pill with an even 2px margin on top/right/bottom (Figma 484:30252 pad 2).
    if (fill) fill.style.width = Math.min(w, px + 10) + 'px';
  }
  // Snap the thumb to dot `idx` — animated (ease into place) or instant.
  function settleEffortToIdx(idx, animate) {
    var slider = document.getElementById('setEffortDots');
    if (!slider) return;
    var thumb = slider.querySelector('.e-thumb'), fill = slider.querySelector('.e-fill');
    var px = effortDotCenterPx(idx);
    if (!animate) {
      if (thumb) thumb.style.transition = 'none';
      if (fill) fill.style.transition = 'none';
      positionEffortThumb(px);
      if (thumb) { void thumb.offsetWidth; thumb.style.transition = ''; }
      if (fill) fill.style.transition = '';
    } else {
      positionEffortThumb(px); // CSS transition eases it into place
    }
  }
  // Live-update currentEffort + label + dot colors to the level nearest track-x
  // `px` during a drag (the thumb itself follows the finger, not the dot).
  function updateEffortFromPx(px) {
    var idx = effortNearestIdx(px);
    var v = discoveredEfforts[idx];
    if (v) {
      currentEffort = v;
      var lbl = document.getElementById('setEffortLabel'); if (lbl) lbl.textContent = labelize(v);
      var slider = document.getElementById('setEffortDots');
      var dots = slider ? slider.querySelectorAll('.e-dot') : [];
      for (var d = 0; d < dots.length; d++) dots[d].classList.toggle('on', d <= idx);
    }
    return idx;
  }
  // Programmatic set (model clamp / restore): snap to a dot, full render.
  function applyEffortIndex(i) {
    if (!discoveredEfforts.length) return;
    i = Math.max(0, Math.min(discoveredEfforts.length - 1, i));
    var v = discoveredEfforts[i];
    if (v && v !== currentEffort) { currentEffort = v; renderEffort(); }
  }
  // Re-place the thumb once the modal is actually laid out (measurement needs a
  // visible track) — call after opening Settings.
  function relayoutEffort() {
    if (!discoveredEfforts.length) return;
    var i = discoveredEfforts.indexOf(currentEffort); if (i < 0) i = 0;
    settleEffortToIdx(i, false);
  }
  var effortDragging = false;
  function wireEffortSlider() {
    var slider = document.getElementById('setEffortDots');
    if (!slider || slider._effortWired) return;
    slider._effortWired = true;
    // The settings grid is fluid. On open, the track can be measured once at
    // its hidden/intermediate width and then expand to its final width; keep
    // the thumb snapped to the live dot centers whenever that happens.
    if (typeof ResizeObserver === 'function' && !slider._effortResizeObserved) {
      slider._effortResizeObserved = true;
      slider._effortResizeObserver = new ResizeObserver(function () {
        if (!effortDragging && !slider.hidden && slider.clientWidth > 0) relayoutEffort();
      });
      slider._effortResizeObserver.observe(slider);
    }
    function trackX(clientX) { return clientX - slider.getBoundingClientRect().left; }
    function startDrag(clientX) {
      if (!discoveredEfforts.length) return; // disabled "Not offered" state takes no input
      effortDragging = true;
      slider.classList.add('dragging'); // transition off → thumb tracks the finger 1:1
      var px = trackX(clientX);
      positionEffortThumb(px); updateEffortFromPx(px);
    }
    function moveDrag(clientX) {
      if (!effortDragging) return;
      var px = trackX(clientX);
      positionEffortThumb(px); updateEffortFromPx(px);
    }
    function endDrag() {
      if (!effortDragging) return;
      effortDragging = false;
      slider.classList.remove('dragging'); // restore transition
      var idx = discoveredEfforts.indexOf(currentEffort); if (idx < 0) idx = 0;
      settleEffortToIdx(idx, true); // ease the thumb into the nearest dot
      saveChat();
    }
    slider.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      try { slider.setPointerCapture(e.pointerId); } catch (_) {}
      startDrag(e.clientX);
    });
    window.addEventListener('pointermove', function (e) { moveDrag(e.clientX); });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    // Mouse + touch fallbacks: CEP's Chromium 99 delivers only real MouseEvents
    // (and touch) for real HID input — NOT PointerEvents. The effortDragging guard
    // + pointerdown's preventDefault prevent double-processing where pointer fires.
    slider.addEventListener('mousedown', function (e) { e.preventDefault(); startDrag(e.clientX); });
    window.addEventListener('mousemove', function (e) { moveDrag(e.clientX); });
    window.addEventListener('mouseup', endDrag);
    slider.addEventListener('touchstart', function (e) { if (!e.touches[0]) return; e.preventDefault(); startDrag(e.touches[0].clientX); }, { passive: false });
    window.addEventListener('touchmove', function (e) { if (!effortDragging || !e.touches[0]) return; e.preventDefault(); moveDrag(e.touches[0].clientX); }, { passive: false });
    window.addEventListener('touchend', endDrag);
    window.addEventListener('touchcancel', endDrag);
  }

  // Sounds cue picker (Settings modal) — a real dropdown over the cue
  // candidates; choosing one previews it (if sound is on) and persists.
  var soundSelect = makeSelect(
    document.getElementById('setSoundBtn'), document.getElementById('setSoundPopup'),
    document.getElementById('setSoundLabel'),
    SOUND_CANDIDATES.map(function (c) { return { value: c.id, label: c.label }; }),
    function () { return soundVariant; },
    // Picking a cue always previews it — hearing the option is the whole point
    // of the picker, independent of whether reply sounds are enabled.
    function (v) { soundVariant = v; playSelectedCue(); }
  );

  // (Legacy inline sound cue-cycle button + reply-sound toggle removed \u2014 the
  //  Settings modal's soundSelect dropdown + setSoundOn toggle own this now.)

  // Text-size stepper: scales the chat reading surface via --chat-text.
  var textDecEl = document.getElementById('textDecBtn');
  var textIncEl = document.getElementById('textIncBtn');
  var textResetEl = document.getElementById('textResetBtn');
  if (textDecEl) textDecEl.appendChild(icon('minus'));
  if (textResetEl) textResetEl.appendChild(icon('textSize'));
  if (textIncEl) textIncEl.appendChild(icon('plus'));
  function applyTextScale() {
    // If the reader was following the newest message, keep that edge pinned
    // through the text-size reflow. Without this, scrollTop represents the
    // pre-scale document height while the 0.18s transition grows each line,
    // and the current chat slides below the fold. A reader who has scrolled
    // back is deliberately left exactly where they are.
    var distanceFromBottom = chatMessagesEl
      ? chatMessagesEl.scrollHeight - chatMessagesEl.scrollTop - chatMessagesEl.clientHeight
      : Infinity;
    var pinToBottom = distanceFromBottom <= 2;
    // clamp + snap to the step grid so restored/legacy values stay clean
    textScale = Math.max(TEXT_MIN, Math.min(TEXT_MAX, Math.round(textScale / TEXT_STEP) * TEXT_STEP));
    // set on :root so BOTH the chat log and the composer (which sits
    // outside .chat-messages) inherit the factor
    document.documentElement.style.setProperty('--chat-text', textScale);
    // Figma design carries no numeric readout — the glyph is the only label;
    // the current percent rides the reset button's tooltip instead.
    if (textResetEl) textResetEl.title = 'Reset chat text size (' + Math.round(textScale * 100) + '%)';
    if (textDecEl) textDecEl.disabled = textScale <= TEXT_MIN + 1e-6;
    if (textIncEl) textIncEl.disabled = textScale >= TEXT_MAX - 1e-6;
    resizeChatInput(); // re-fit the composer to the new line height
    refitReplyQuotes(); // re-fit the reply tray to the reflowed quote text
    if (pinToBottom && document.documentElement.classList.contains('text-scale-ready')) {
      var pinStartedAt = Date.now();
      (function keepPinnedDuringScale() {
        scrollToBottom();
        if (Date.now() - pinStartedAt < 220) requestAnimationFrame(keepPinnedDuringScale);
      })();
    }
  }
  // Auto-grow the composer against a cap, both scaled by --chat-text so the
  // 8-line ceiling stays 8 lines at any text size.
  function resizeChatInput() {
    if (!chatInputEl) return;
    // Pin the composer's font to the FINAL scaled px, bypassing the animated
    // --chat-text var. Otherwise, when text-size changes, the var is still
    // easing (0.18s @property transition) and scrollHeight is measured against
    // a transient font — on shrink that fakes an overflow, wrongly latches
    // `.wrapped` (bottom-align) on the empty field, and the placeholder sits
    // low. The reading surface still animates; the JS-driven textarea can't
    // smoothly animate its height anyway, so an instant composer resize is fine.
    chatInputEl.style.fontSize = (14 * textScale) + 'px';
    // 16px line-height (see .chat-input in index.html) — tight enough that
    // the native caret hugs the glyphs; loose enough to cover descenders.
    chatInputEl.style.lineHeight = (16 * textScale) + 'px';
    var line = Math.round(16 * textScale);
    var cap = Math.round(128 * textScale); // 8 lines
    chatInputEl.style.height = line + 'px';
    chatInputEl.style.height = Math.min(chatInputEl.scrollHeight, cap) + 'px';
    chatInputEl.style.overflowY = chatInputEl.scrollHeight > cap ? 'auto' : 'hidden';
    // Bottom-align (.wrapped) only once content has actually wrapped past a
    // single line — a +1px tolerance absorbs the fractional-DPI rounding
    // noted above so a true single line never falsely triggers it. Below
    // that, stay centered (matches placeholder / idle) so the first line
    // never jumps on the first keystroke; it grows downward from there.
    chatInputEl.classList.toggle('wrapped', chatInputEl.scrollHeight > line + 1);
  }
  function nudgeTextScale(delta) {
    textScale += delta;
    applyTextScale();
    saveChat();
  }
  // The whole control lives inside <summary>. Catch-all: ANY click over
  // the pill (buttons, gaps, disabled buttons, the container itself)
  // preventDefaults so it never expands the drawer — the summary handler
  // bails on defaultPrevented, same contract as Clear/Reload.
  var textSizeEl = textDecEl && textDecEl.parentNode;
  if (textSizeEl) textSizeEl.addEventListener('click', function (e) { e.preventDefault(); });
  if (textDecEl) textDecEl.addEventListener('click', function () { nudgeTextScale(-TEXT_STEP); });
  if (textIncEl) textIncEl.addEventListener('click', function () { nudgeTextScale(TEXT_STEP); });
  if (textResetEl) textResetEl.addEventListener('click', function () { textScale = 1; applyTextScale(); saveChat(); });
  // Hover descriptions ride the action spell like the other left-cluster
  // controls (native CEF title tooltips don't render in the panel). The
  // centre glyph doubles as the readout — it shows the current percent.
  wireSpell(textDecEl, function () { return 'Smaller text'; });
  wireSpell(textResetEl, function () { return 'Reset text'; });
  wireSpell(textIncEl, function () { return 'Larger text'; });
  applyTextScale(); // initialize label + disabled states at load

  // Auto-check and Check-now are owned by the Settings modal now
  // (setAutoCheck / setCheckNowBtn handlers below).
  // Drawer expand/collapse is class-driven with a height transition —
  // native <details> toggling can't animate, so it stays `open` and the
  // .expanded class shows/hides the animated .activity-body.
  var activityEl = document.querySelector('.activity-log');
  function activityExpanded() {
    return activityEl && activityEl.classList.contains('expanded');
  }
  // Hover-spell for the two summary-row cluster buttons that lacked it: the
  // Settings gear, and the now-icon-only expand chevron (its More/Less label
  // moved from inline text to the hover-spell).
  wireSpell(document.getElementById('settingsBtn'), function () {
    return document.getElementById('settingsBtn').title || 'Settings';
  });
  wireSpell(document.querySelector('.activity-more'), function () {
    return activityExpanded() ? 'Hide MCPs' : 'Show MCPs';
  });
  // No refresh button — the list refreshes under the hood: on expand,
  // then every 60s while the drawer stays open (silent, no flicker).
  setInterval(function () {
    if (activityExpanded()) requestMcpList(true);
  }, 60000);
  if (activityEl) {
    // The summary row must never auto-toggle on its own — only the expand
    // button (.activity-more) drives .expanded. Block native <details>
    // click-to-toggle for the whole row (status text, toolbar icons, etc.).
    activityEl.querySelector('summary').addEventListener('click', function (e) {
      e.preventDefault(); // keep the native details from toggling
    });
    var activityMoreEl = document.querySelector('.activity-more');
    if (activityMoreEl) activityMoreEl.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation(); // don't also run the summary's own click handler
      var expanded = activityEl.classList.toggle('expanded');
      if (expanded) requestMcpList(availableMcps.length > 0);
      // More <-> Less, chevron flips (Figma summary affordance)
      if (moreLabelEl) moreLabelEl.textContent = expanded ? 'Less' : 'More';
      if (moreChevronEl && typeof GafferIcons !== 'undefined') {
        moreChevronEl.innerHTML = GafferIcons[expanded ? 'chevronUp' : 'chevronDown'];
      }
    });
  }
  updateBtnEl.addEventListener('click', runUpdate);
  forceStopUpdateBtnEl.addEventListener('click', forceStopAndRetryUpdate);
  dismissUpdateBtnEl.addEventListener('click', dismissUpdate);
  chatInputEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });
  // Typed state + auto-grow (Figma InputRow mode=typed: field grows to 2+ lines)
  chatInputEl.addEventListener('input', function () {
    updateChatEnabled(); // recompute .typed + disabled from current content
    resizeChatInput();
  });
  // Focus-forwarding: the visible pill (.chat-input-row) is a wider affordance
  // than the textarea it wraps — its 8px padding + the space around the send
  // button all read as clickable. Forward those clicks into the textarea so
  // the hit-area matches the affordance. Gated on `target === row` so any
  // real child (textarea, send/stop button) keeps its own click; only bare
  // padding hits reach the row as target. mousedown+preventDefault avoids the
  // one-frame focus flicker to <body> before focus() lands.
  // (chatInputRowEl declared up top with the other composer refs.)
  if (chatInputRowEl) {
    chatInputRowEl.addEventListener('mousedown', function (e) {
      if (e.target !== chatInputRowEl) return; // let textarea/buttons handle their own
      if (chatInputEl.disabled) return;         // offline/busy: nothing to focus into
      e.preventDefault();
      chatInputEl.focus();
    });
  }

  // NOTE: Cmd+C/V/X/A are intercepted by AE at the app level before reaching
  // the panel JS. registerKeyEventsInterest doesn't work in CEP 12 for these.
  // Copy is handled via Copy buttons on each message instead.

  // ── Auth wiring ──
  function sendWs(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
  var b;
  if ((b = document.getElementById('signInClaude'))) b.addEventListener('click', function () { sendWs({ type: 'sign_in', mode: 'claudeai' }); });
  if ((b = document.getElementById('signInConsole'))) b.addEventListener('click', function () { sendWs({ type: 'sign_in', mode: 'console' }); });
  if ((b = document.getElementById('signInCancel'))) b.addEventListener('click', function () { sendWs({ type: 'cancel_sign_in' }); });
  // "Claude Code" in the sign-in caption opens the no-Claude modal, which
  // offers both installs (desktop app and Claude Code). This is the only way a
  // user without Claude reaches that modal from the panel.
  if ((b = document.getElementById('signInCliLink'))) {
    b.addEventListener('click', showNoCliModal);
    b.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showNoCliModal(); } });
  }
  // (Sign-out is handled by the Settings modal's setSignOutBtn handler.)
  window.__gafferAuth = function (s) { renderAuth(s || {}); }; // dev/test hook (mirrors __gafferSound)

  // Account / API — scaffold actions only: these send a WS message the daemon
  // does not yet handle (or is a no-op today). No key is read/entered/stored
  // here — see apiState above.
  if ((b = document.getElementById('setApiConnectBtn'))) b.addEventListener('click', function () {
    sendWs({ type: apiState.status === 'connected' ? 'api_disconnect' : apiState.status === 'disconnected' ? 'api_connect' : 'api_add_key' });
  });
  if ((b = document.getElementById('setApiForgetBtn'))) b.addEventListener('click', function () { sendWs({ type: 'api_forget' }); });

  // ── Start ──
  if (typeof GafferIcons !== 'undefined') {
    ledEl.innerHTML = GafferIcons.star;
    if (usagePopupEl) {
      document.getElementById('usageDialStar').innerHTML = GafferIcons.star;
      document.getElementById('usageConnStar').innerHTML = GafferIcons.star;
    }
    sendBtnEl.appendChild(icon('up'));
    stopBtnEl.appendChild(icon('stop'));
    clearBtnEl.appendChild(icon('brush'));
    document.getElementById('reloadBtn').appendChild(icon('refresh'));
    if (moreChevronEl) moreChevronEl.innerHTML = GafferIcons.chevronDown;
    dismissUpdateBtnEl.appendChild(icon('close'));
    var dropIconEl = document.getElementById('dropIcon');
    if (dropIconEl) dropIconEl.innerHTML = GafferIcons.drop;
    document.getElementById('settingsBtn').appendChild(icon('settings'));
    document.getElementById('settingsDismissBtn').appendChild(icon('close'));
    document.getElementById('setSoundPreview').appendChild(icon('speak'));
    document.getElementById('setApiForgetBtn').appendChild(icon('shred'));
    // Avatars are per-account galaxy rasters via CSS background-image (see .account-avatar).
  }
  // Settings full-screen takeover open/close + state sync.
  var settingsModalEl = document.getElementById('settingsModal');
  function isMacOS() {
    return /Mac/i.test(String((typeof navigator !== 'undefined' && navigator.platform) || ''));
  }
  // Fade helpers. Two variants because two structural cases:
  //  - Within-gate elements (copy, spinner, button): use `.hidden` attribute
  //    and animate opacity via JS. `[hidden]{display:none}` still removes them
  //    from flow, so their appearance/disappearance can change the gate's inner
  //    layout (that's fine — the gate is inside the slot whose height is fixed
  //    by the larger child).
  //  - Slot children (gate, controls): use `.is-off` class instead of `.hidden`
  //    so they stay in flow always. Both children occupy the same grid cell
  //    (see .model-slot in CSS), so slot height = max(both) = constant, no
  //    card-height jump when the state changes. CSS handles both opacity and
  //    the delayed visibility transition — pure declarative.
  function fadeToggle(el, show) {
    if (!el) return;
    if (show) {
      if (!el.hidden && el.style.opacity !== '0') return;
      el.style.opacity = '0';
      el.hidden = false;
      requestAnimationFrame(function () { requestAnimationFrame(function () { el.style.opacity = ''; }); });
    } else {
      if (el.hidden) return;
      if (el._fadeTimer) clearTimeout(el._fadeTimer);
      el.style.opacity = '0';
      el._fadeTimer = setTimeout(function () { el.hidden = true; el.style.opacity = ''; el._fadeTimer = null; }, 200);
    }
  }
  function slotToggle(el, show) { if (el) el.classList.toggle('is-off', !show); }
  // Async-card convention: a card that waits on an async check stacks a loading
  // state and a resolved state in a cross-fade slot (.model-slot / .account-slot).
  // Show the resolved state ONLY once `resolved` is definitively known; while it's
  // unknown/pending, hold the loader — never render a definitive UI early (the
  // flash-of-wrong-state class of bug: account "Signed out", phantom Update CTA).
  function showAsyncSlot(loadingEl, resolvedEl, resolved) {
    slotToggle(loadingEl, !resolved);
    slotToggle(resolvedEl, resolved);
  }
  var modelDiscoveryLastState = null;
  function renderModelDiscovery() {
    var gate = document.getElementById('modelDiscoveryGate');
    var copy = document.getElementById('modelDiscoveryCopy');
    var controls = document.getElementById('modelSelectorControls');
    var title = document.getElementById('modelDiscoveryTitle');
    var message = document.getElementById('modelDiscoveryMessage');
    var allow = document.getElementById('modelDiscoveryAllow');
    var spinner = document.getElementById('modelDiscoverySpinner');
    if (!gate || !copy || !controls || !title || !message || !allow || !spinner) return;
    // No-op re-renders with the SAME state (e.g. openSettings sets loading, then
    // requestModelCatalog sets loading again) must not run the toggle sequence:
    // in animate mode the "reset defaults" below briefly fades copy+allow in
    // before the per-state branch hides them again — a visible "Allow" flash.
    if (modelDiscoveryState === modelDiscoveryLastState) return;
    // Snap (no fade) on the first render so the HTML defaults don't cross-fade
    // with the target; fade on subsequent transitions (loading <-> retry <-> ready).
    var snap = modelDiscoveryLastState === null;
    modelDiscoveryLastState = modelDiscoveryState;
    // Snap-aware toggle: instant on first render, fade otherwise. Applied to
    // both slot children AND within-gate elements.
    function setVis(el, show, isSlot) {
      if (!el) return;
      if (snap) {
        if (el._fadeTimer) { clearTimeout(el._fadeTimer); el._fadeTimer = null; }
        if (isSlot) { el.classList.toggle('is-off', !show); }
        else { el.hidden = !show; el.style.opacity = ''; }
      } else {
        if (isSlot) slotToggle(el, show);
        else fadeToggle(el, show);
      }
    }
    var ready = modelDiscoveryState === 'ready';
    setVis(controls, ready, true);
    setVis(gate, !ready, true);
    if (ready) return;
    // Three non-ready gate states: pending (blank — spinner deferred while we
    // wait to see if the daemon served a fresh cache), loading (spinner only,
    // no copy — design 530:19756) and retry (copy + Try again). Set each
    // element's TARGET visibility once — never reset-to-shown-then-hide (that
    // fades copy in before hiding it on a non-snap render, which reads as a flash).
    var showSpinner = modelDiscoveryState === 'loading';
    var showRetry = modelDiscoveryState === 'retry';
    if (showRetry) {
      title.textContent = 'Couldn’t check models';
      message.textContent = 'Try again to see which Claude Code models you can use.';
      allow.textContent = 'Try again';
      allow.disabled = false;
    }
    setVis(copy, showRetry, false);
    setVis(allow, showRetry, false);
    setVis(spinner, showSpinner, false);
  }
  var modelCatalogTimer = null;
  var modelSpinnerDelayTimer = null;
  // Show the spinner ONLY for a genuine wait. A fresh disk-cache reply is
  // single-digit ms (daemon read + WS round-trip); a live /v1/models fetch is
  // 200ms–1s+. Deferring the spinner past this threshold means a cache hit
  // resolves straight to the models with no spinner frame, while a live fetch
  // still trips the timer and shows one. Well below any network latency, well
  // above cache+WS latency.
  var MODEL_SPINNER_DELAY_MS = 120;
  // Account / CLI card: the daemon now answers auth_status from disk (single-
  // digit ms) instead of a ~500ms subprocess, so a spinner would only flash.
  // Same treatment as the model card: while auth is unknown, hold the slot BLANK
  // and reveal the loader only if the reply hasn't landed within the grace
  // window. A fast disk-backed reply resolves the row with no spinner frame.
  var accountSpinnerAllowed = false;
  var accountSpinnerTimer = null;
  function armAccountSpinnerDefer() {
    if (accountSpinnerTimer) return;         // already waiting
    accountSpinnerAllowed = false;
    accountSpinnerTimer = setTimeout(function () {
      accountSpinnerTimer = null;
      accountSpinnerAllowed = true;
      if (authLoggedIn !== true && authLoggedIn !== false
        && typeof settingsModalEl !== 'undefined' && settingsModalEl && tkOpen(settingsModalEl)) {
        syncSettings();                      // still unknown -> reveal the spinner
      }
    }, MODEL_SPINNER_DELAY_MS);
  }
  function clearAccountSpinnerDefer() {
    if (accountSpinnerTimer) { clearTimeout(accountSpinnerTimer); accountSpinnerTimer = null; }
    accountSpinnerAllowed = false;
  }
  function clearModelDiscoveryTimers() {
    if (modelCatalogTimer) { clearTimeout(modelCatalogTimer); modelCatalogTimer = null; }
    if (modelSpinnerDelayTimer) { clearTimeout(modelSpinnerDelayTimer); modelSpinnerDelayTimer = null; }
  }
  function requestModelCatalog() {
    if (!ws || ws.readyState !== 1) {
      clearModelDiscoveryTimers();
      modelDiscoveryState = 'retry';
      renderModelDiscovery();
      return;
    }
    modelDiscoveryReason = null;
    clearModelDiscoveryTimers();
    // Do NOT flip to 'loading' now. Leave the gate as-is — 'pending' (blank) on
    // a cold open, or the already-shown 'ready' controls on a warm re-open — so
    // a fast cache hit never flashes a spinner. The caller (openSettings /
    // syncSettings) has already rendered the current state.
    ws.send(JSON.stringify({ type: 'list_models' }));
    // Spinner appears only if the reply is slow enough to be a live fetch.
    modelSpinnerDelayTimer = setTimeout(function () {
      modelSpinnerDelayTimer = null;
      if (modelDiscoveryState !== 'ready') {
        modelDiscoveryState = 'loading';
        renderModelDiscovery();
      }
    }, MODEL_SPINNER_DELAY_MS);
    // Safety net: the daemon should always reply (applyModelOptions clears this),
    // but if a reply never comes, fall to retry so the user is never stuck.
    modelCatalogTimer = setTimeout(function () {
      modelCatalogTimer = null;
      if (modelDiscoveryState !== 'ready') {
        modelDiscoveryState = 'retry';
        renderModelDiscovery();
      }
    }, 20000);
  }
  function syncSettingsUpdateButton() {
    var button = document.getElementById('setUpdateBtn');
    if (!button) return;
    // Show ONLY when a completed check has confirmed an available release
    // newer than the local version. Pre-check / in-flight / up-to-date all
    // leave availableUpdateVersion null (or not newer than local) -> no CTA.
    // A refused daemon launch (damaged, missing or blocked runtime) turns it
    // into Repair when no newer release is there to fix it.
    var action = UpdateState.settingsUpdateAction({
      available: !!availableUpdateVersion
        && UpdateState.isNewerVersion(availableUpdateVersion, versionData && versionData.version),
      repairable: UpdateState.isRepairableLaunchError(daemonLaunchCode) || updateLeftUnfinished,
      updating: !!window.__gafferUpdating,
      dev: !!isDevInstall
    });
    button.hidden = !action;
    if (action) button.textContent = action === 'repair' ? 'Repair' : 'Update';
  }
  function syncSettings() {
    // #setVersion (== versionTextEl) is written directly by loadVersion/detectDevInstall.
    renderLastUpdateCheck();
    // Update CTA reflects actual availability, never the banner's dismissed
    // state, including checks that completed while Settings was already open.
    syncSettingsUpdateButton();
    document.getElementById('setAutoCheck').checked = autoCheckUpdates;
    document.getElementById('setSoundOn').checked = soundEnabled;
    var suEl0 = document.getElementById('setShareUsageStats'); if (suEl0) suEl0.checked = shareUsageStats;
    // Labels + effort dots are owned by their controls (makeSelect / renderEffort);
    // refresh them so the modal opens reflecting current state.
    updateModelSelect();
    updateVariantSelect();
    soundSelect.update();
    renderEffort();
    // Account / CLI — keyed on authLoggedIn (null = unknown, before the first
    // auth_status reply). While unknown, hold a spinner and cross-fade to the
    // resolved row when auth lands — the same .account-slot pattern as the model
    // picker. Keying the row off lastAuth.loggedIn (undefined during the ~1s async
    // auth-resolution window on ws.onopen) used to flash "Signed out" -> signed-in.
    var em = document.getElementById('setCliEmail'), meta = document.getElementById('setCliMeta');
    var so = document.getElementById('setSignOutBtn');
    var si = document.getElementById('setSignInBtn');
    var acctLoading = document.getElementById('accountLoading');
    var acctRow = document.getElementById('accountRow');
    var acctKnown = authLoggedIn === true || authLoggedIn === false;
    if (acctKnown) {
      showAsyncSlot(acctLoading, acctRow, true); // resolved row in, spinner off
    } else {
      // Unknown: hold BOTH off (blank) until the grace window elapses, so a fast
      // disk-backed auth reply cross-fades straight to the row with no spinner.
      slotToggle(acctRow, false);
      slotToggle(acctLoading, accountSpinnerAllowed);
    }
    if (authLoggedIn === true) {
      em.textContent = lastAuth.email || 'Signed in';
      meta.textContent = ['CLI', lastAuth.orgName, lastAuth.plan ? labelize(lastAuth.plan) : ''].filter(Boolean).join(' • ');
      so.hidden = false;
      if (si) si.hidden = true;
    } else if (authLoggedIn === false) {
      em.textContent = 'Signed out';
      meta.textContent = 'CLI';
      so.hidden = true;
      // Signed-out row is otherwise bare; surface a Sign in CTA so users who
      // reach Settings without the full-screen overlay can still get in.
      if (si) si.hidden = false;
    }
    // Unknown: resolved row is is-off (hidden) and the spinner shows; renderAuth()
    // re-runs syncSettings when auth_status arrives, cross-fading to the row.
    // Account / API — re-render from apiState so the modal reflects the latest
    // status whenever it's opened (see renderApi() / apiState above).
    renderApi();
    renderModelDiscovery();
  }
  function openSettings() {
    // The daemon reads the Claude Code credential silently (its Keychain item
    // has an open ACL — no system prompt ever fires), so there's no macOS
    // "Allow / approve the prompt" ceremony; that was staging users for a dialog
    // that structurally can't appear. Leave modelDiscoveryState untouched here:
    // a cold open stays 'pending' (blank, no spinner) and a warm re-open keeps
    // its 'ready' controls — requestModelCatalog only reveals the spinner if the
    // reply is slow (a live fetch), so a fresh cache hit never flashes one.
    restoreModelSlot(); // the Models block lives in the empty state while a chat is empty
    if (modelDiscoveryState !== 'ready') modelDiscoveryState = 'pending';
    // If auth hasn't resolved yet (the brief on-connect window), hold the account
    // slot blank and defer its spinner past the grace window — the auth_status
    // reply is now a fast disk read, so it almost always beats the timer.
    if (authLoggedIn !== true && authLoggedIn !== false) armAccountSpinnerDefer();
    // Reset-modals row appears only when at least one dialog is suppressed.
    var resetItem = document.getElementById('setResetDialogsItem');
    if (resetItem) resetItem.hidden = !hasSuppressedModals();
    syncSettings(); tkShow(settingsModalEl);
    requestModelCatalog();
    sendWs({ type: 'get_share_usage_stats' });
    // Thumb placement measures live dot centers — re-run once the modal is
    // actually laid out (syncSettings' renderEffort ran while it was hidden).
    requestAnimationFrame(relayoutEffort);
  }
  function closeSettings() {
    tkHide(settingsModalEl);
    // after the close animation, hand the Models block back to the empty state
    setTimeout(syncEmptyState, 300);
  }
  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  document.getElementById('settingsDismissBtn').addEventListener('click', closeSettings);
  dismissOnBackdrop(settingsModalEl, closeSettings); // void click only, not a drag out of the card
  // Wire the modal controls back to existing state/handlers.
  var resetDialogsBtn = document.getElementById('setResetDialogsBtn');
  if (resetDialogsBtn) resetDialogsBtn.addEventListener('click', function () {
    clearSuppressedModals();
    var it = document.getElementById('setResetDialogsItem'); if (it) it.hidden = true;
    if (typeof showToast === 'function') showToast('success', 'Dialogs reset');
  });
  document.getElementById('setAutoCheck').addEventListener('change', function (e) { autoCheckUpdates = e.target.checked; saveChat(); });
  // Share usage stats — daemon-persisted, not saveChat() state. Turning it ON
  // just sends the change. Turning it OFF asks for confirmation first (Key
  // decision 7): the toggle only controls sending, not local recording, so
  // the modal states that explicitly rather than letting the toggle copy
  // alone imply "off" stops collecting entirely.
  document.getElementById('setShareUsageStats').addEventListener('change', function (e) {
    var checkbox = e.target;
    if (checkbox.checked) {
      shareUsageStats = true;
      sendWs({ type: 'set_share_usage_stats', enabled: true });
      return;
    }
    // Revert visually until/unless the user actually confirms turning it off.
    checkbox.checked = true;
    showModal(
      "Gaffer needs your support, please consider keeping usage sharing on. Turning this off only stops sending new data — Gaffer keeps recording usage locally either way, and it will be sent once you turn sharing back on.",
      {
        title: 'Turn off usage sharing?', confirmLabel: 'Turn off', cancelLabel: 'Keep it on',
        dismissible: true,
        onConfirm: function () {
          shareUsageStats = false;
          checkbox.checked = false;
          sendWs({ type: 'set_share_usage_stats', enabled: false });
        },
      }
    );
  });
  // Enabling sound previews the selected cue (mirrors the reply-sound toggle).
  document.getElementById('setSoundOn').addEventListener('change', function (e) { soundEnabled = e.target.checked; if (soundEnabled) playSelectedCue(); saveChat(); });
  // Preview button plays the currently SELECTED cue (not a cue type) — gated by
  // the sound toggle, ungated by focus so you can audition it.
  document.getElementById('setSoundPreview').addEventListener('click', function () { playSelectedCue(); }); // explicit preview — always plays, toggle or not
  // (setSoundBtn is now a real dropdown wired via soundSelect/makeSelect above.)
  document.getElementById('setCheckNowBtn').addEventListener('click', function () { checkForUpdate(false); });
  document.getElementById('setUpdateBtn').addEventListener('click', runUpdate);
  // The gate's button now only appears in the retry state ("Try again").
  document.getElementById('modelDiscoveryAllow').addEventListener('click', function () {
    requestModelCatalog();
  });
  // Signed-out CTA on the Settings CLI card: closes Settings and reveals the
  // full-screen sign-in overlay (renderAuth already shows it whenever
  // authLoggedIn === false, so we just need to make sure Settings gets out of
  // the way). Same wiring the overlay's "Sign in with Claude" button uses.
  (function () {
    var siBtn = document.getElementById('setSignInBtn');
    if (!siBtn) return;
    siBtn.addEventListener('click', function () {
      closeSettings();
      sendWs({ type: 'sign_in', mode: 'claudeai' });
    });
  })();
  document.getElementById('setSignOutBtn').addEventListener('click', function () {
    // Gaffer signs in through the Claude Code CLI, so signing out here logs the
    // whole machine out of Claude Code — confirm first (reuses the clear-chat
    // confirm modal). Humane, plain-language copy.
    showModal("This signs the whole machine out of Claude Code, not just Gaffer. Gaffer and anything else here that uses your Claude Code login will stop working until you sign back in.", {
      title: 'Sign out of Claude Code?', confirmLabel: 'Sign out', cancelLabel: 'Cancel',
      danger: true, dismissible: true, onConfirm: function () { startSignOut(); closeSettings(); }
    });
  });
  // Model / variant / effort / sound controls are wired natively (makeSelect +
  // renderEffort) — no proxying to inline.
  stopBtnEl.style.display = 'none';
  document.getElementById('setAutoCheck').checked = autoCheckUpdates;
  updateModelSelect();
  updateVariantSelect();
  soundSelect.update();
  wireEffortSlider();
  renderEffort();
  // Cover the chat INSTANTLY (no fade) before restoring persisted messages, so a
  // signed-out or fresh boot never flashes the old chat before auth resolves. The
  // overlay holds in its pending state until the daemon's first auth_status reply.
  (function coverChatUntilAuthResolves() {
    var card = document.getElementById('signInCard');
    if (!card) return;
    card.classList.add('instant');
    card.hidden = false;
    applyAuthGate();       // authLoggedIn is null here -> pending cover, no chat
    void card.offsetWidth; // flush layout so 'instant' applies to this state
    card.classList.remove('instant');
  })();
  restoreChat(function () {
    loadTiles(); // picks the empty-state tiles once the saved tile state is back
    // Give restored DOM/style changes one frame to settle before future user
    // scale changes may animate. This prevents the visible post-load drift
    // from the default 1× scale to a saved larger scale.
    requestAnimationFrame(function () {
      document.documentElement.classList.add('text-scale-ready');
    });
  });
  loadVersion();
  if (autoCheckUpdates) {
    setTimeout(function () { checkForUpdate(true); }, 2000);
  }
  setStatus('starting', 'Starting...');
  connect();
})();
