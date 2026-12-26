// Pure logic for the usage ring in the bottom bar and its popup, kept out of
// main.js so it can be unit tested (panel/daemon/test/usage-state.test.mjs loads
// this file into node:vm with a stub window). Plain ES5, no DOM, no network.
// Loaded by a <script> tag in index.html BEFORE main.js.
//
// Input is the daemon's usage message (panel/daemon/usage-limits.js):
//   { available, plan, extraUsage, fetchedAt,
//     fiveHour: { used 0..1, resetsAt ms|null, warn }, weekly: { same } }
(function (root) {
  'use strict';

  var MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  var WINDOWS = { fiveHour: 5 * HOUR, weekly: 7 * DAY };
  // The run-out time is an estimate from the average pace so far, and early in
  // a window it swings wildly. It only counts from half of the limit used.
  var PACE_FROM = 0.5;
  // Share of a limit used from which the user is warned once.
  var NEAR_FROM = 0.9;
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  // ── Time wording (local time, the machine's own 12/24-hour habit) ──

  function clock(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  // "2h 30m", "45m", "2h"; never "0m".
  function duration(ms) {
    var m = Math.max(1, Math.ceil(ms / MIN));
    var h = Math.floor(m / 60);
    m = m % 60;
    return h ? h + 'h' + (m ? ' ' + m + 'm' : '') : m + 'm';
  }

  // A moment ahead: "in 2h 30m" within a day, else "Sat 9:00 AM".
  function when(ms, now) {
    if (ms - now < DAY) return 'in ' + duration(ms - now);
    return DAYS[new Date(ms).getDay()].slice(0, 3) + ' ' + clock(ms);
  }

  function ageText(fetchedAt, now) {
    var m = Math.floor((now - fetchedAt) / MIN);
    if (m < 1) return 'Updated just now';
    if (m < 60) return 'Updated ' + m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 24) return 'Updated ' + h + 'h ago';
    return 'Updated ' + Math.floor(h / 24) + 'd ago';
  }

  // One limit -> { used, elapsed 0..1|null, state, resetsAt, runsOutAt, percent, resets }.
  // state: 'ok', 'fast' (will not last, or Claude itself warns) or 'full'.
  function windowView(win, length, now) {
    if (!win) return null;
    var used = win.used, resetsAt = win.resetsAt, warn = win.warn;
    // The reset passed since the last read: the old number is no longer true.
    if (resetsAt != null && resetsAt <= now) { used = 0; resetsAt = null; warn = false; }
    var elapsed = resetsAt == null ? null : Math.max(0, Math.min(1, 1 - (resetsAt - now) / length));
    var runsOutAt = null;
    if (elapsed && used >= PACE_FROM && used < 1 && used > elapsed) {
      runsOutAt = now + (1 - used) / used * elapsed * length;
    }
    return {
      used: used,
      elapsed: elapsed,
      state: used >= 1 ? 'full' : (runsOutAt != null || warn ? 'fast' : 'ok'),
      resetsAt: resetsAt,
      runsOutAt: runsOutAt,
      // 99.6% must not read as a reached limit.
      percent: (used >= 1 ? 100 : Math.min(99, Math.round(used * 100))) + '%',
      resets: resetsAt == null ? 'after first use' : when(resetsAt, now)
    };
  }

  // The estimate is rounded so it does not look exact: the 5-hour limit to ten
  // minutes, the week to the hour.
  function about(ms, step) { return Math.round(ms / step) * step; }

  function hourText(ms) { return clock(ms).replace(/:00(?=\s?[AP]M)/i, ''); }

  function describe(v, now) {
    var h = v.fiveHour, w = v.weekly;
    var full = [h, w].filter(function (x) { return x && x.state === 'full'; });
    if (full.length) {
      // Both reached: chat is back only when the later one resets.
      var last = full.reduce(function (a, b) { return (b.resetsAt || 0) > (a.resetsAt || 0) ? b : a; });
      var name = full.length === 2 ? 'Both limits reached.' : (last === h ? '5-hour limit reached.' : 'Weekly limit reached.');
      if (last.resetsAt == null) return { label: 'Limit reached', message: name };
      // Paid extra usage keeps chat working, so it is not "back" later.
      if (v.extraUsage) return { label: 'Resets ' + last.resets, message: name + ' Resets ' + last.resets + '.' };
      return { label: 'Back ' + last.resets, message: name + ' Chat is back ' + last.resets + '.' };
    }
    // Whichever limit runs out first is the one worth naming.
    var out = [h, w].filter(function (x) { return x && x.runsOutAt != null; })
      .sort(function (a, b) { return a.runsOutAt - b.runsOutAt; })[0];
    if (out) {
      var at = about(out.runsOutAt, out === h ? 10 * MIN : HOUR);
      if (out === h) return { label: 'Runs out ' + clock(at), message: 'At this pace, the 5-hour limit runs out around ' + clock(at) + '.' };
      var day = DAYS[new Date(at).getDay()];
      return { label: 'Runs out ' + day.slice(0, 3), message: 'At this pace, the week runs out around ' + hourText(at) + ' on ' + day + '.' };
    }
    var near = [h, w].filter(function (x) { return x && x.state === 'fast'; })[0];
    if (near) {
      return near === h ? { label: '5-hour ' + h.percent, message: 'Your 5-hour limit is nearly used up.' }
        : { label: 'Weekly ' + w.percent, message: 'Your weekly limit is nearly used up.' };
    }
    return { label: 'On pace', message: h && w ? 'On pace, both limits should last.' : 'On pace, your limit should last.' };
  }

  // Everything the ring and popup show. usage null = nothing read yet.
  function view(usage, now) {
    if (!usage || !usage.available) {
      return {
        hasData: false, fiveHour: null, weekly: null, plan: '', age: '',
        label: usage ? 'No usage limits' : 'No usage data',
        message: usage ? 'This account has no plan limits to show.' : 'No usage data yet.'
      };
    }
    var v = {
      hasData: true,
      extraUsage: !!usage.extraUsage,
      fiveHour: windowView(usage.fiveHour, WINDOWS.fiveHour, now),
      weekly: windowView(usage.weekly, WINDOWS.weekly, now),
      plan: usage.plan ? usage.plan.charAt(0).toUpperCase() + usage.plan.slice(1) : '',
      age: ageText(usage.fetchedAt, now)
    };
    var d = describe(v, now);
    v.label = d.label;
    v.message = d.message;
    return v;
  }

  // Chat text for a turn Claude refused because a limit is reached.
  // limit: { type: Claude's limit name or null, resetsAt: ms or null }.
  function limitMessage(limit, now) {
    var type = limit && limit.type;
    var at = limit && limit.resetsAt > now ? limit.resetsAt : null;
    if (type === 'seven_day_opus' || type === 'seven_day_sonnet') {
      return 'Weekly limit for this model reached. ' + (at ? 'It is back ' + when(at, now) + '. ' : '') + 'You can pick another model in Settings.';
    }
    var name = type === 'five_hour' ? '5-hour limit' : (type === 'seven_day' ? 'Weekly limit' : 'Usage limit');
    return name + ' reached. ' + (at ? 'Chat is back ' + when(at, now) + ', and you can carry on from here.'
      : 'You can carry on from here once it resets.');
  }

  // Toasts for limits that are nearly used up, once per limit window. seen maps
  // a limit to the reset time it was last announced for; pass the returned map
  // back next time. The reset time can move by seconds between reads, so one
  // within an hour is the same window.
  function nearLimit(usage, now, seen) {
    var out = { toasts: [], seen: {} };
    ['fiveHour', 'weekly'].forEach(function (key) {
      var before = seen && typeof seen[key] === 'number' ? seen[key] : null;
      if (before != null) out.seen[key] = before;
      var v = usage && usage.available ? windowView(usage[key], WINDOWS[key], now) : null;
      if (!v || v.used < NEAR_FROM || v.used >= 1 || v.resetsAt == null) return;
      if (before != null && Math.abs(v.resetsAt - before) < HOUR) return;
      out.seen[key] = v.resetsAt;
      out.toasts.push((key === 'weekly' ? 'Weekly' : '5-hour') + ' limit ' + v.percent + ' used. Resets ' + v.resets + '.');
    });
    return out;
  }

  // ── Ring geometry ──
  // One ring split into two halves with a gap at the top and bottom. The left
  // half is the 5-hour limit, the right half the week; both fill upward.
  // Fractions run clockwise from the top, 0..1.

  function point(c, r, f) {
    var a = (f - 0.25) * 2 * Math.PI;
    return (c + r * Math.cos(a)).toFixed(3) + ' ' + (c + r * Math.sin(a)).toFixed(3);
  }

  function arc(c, r, from, to) {
    return 'M' + point(c, r, from) + ' A' + r + ' ' + r + ' 0 0 1 ' + point(c, r, to);
  }

  // spec: { size, radius, gap, tick: [inner, outer] } -> track, fill and marker
  // path data per half. fill is null when nothing is used, marker is null when
  // the window has not started.
  function ringPaths(spec, v) {
    var c = spec.size / 2, r = spec.radius, g = spec.gap, span = 0.5 - 2 * g;
    function half(win, start, dir) {
      function at(p) { return start + dir * span * p; }
      function seg(p) { return dir > 0 ? arc(c, r, start, at(p)) : arc(c, r, at(p), start); }
      return {
        track: seg(1),
        fill: win && win.used > 0 ? seg(win.used) : null,
        marker: win && win.elapsed != null
          ? 'M' + point(c, spec.tick[0], at(win.elapsed)) + ' L' + point(c, spec.tick[1], at(win.elapsed)) : null,
        state: win ? win.state : 'ok'
      };
    }
    return { fiveHour: half(v.fiveHour, 0.5 + g, 1), weekly: half(v.weekly, 0.5 - g, -1) };
  }

  root.GafferUsage = {
    // Figma 991:41068: the 16px ring in the 28px button, and the 96px one.
    MINI: { size: 28, radius: 7.5, gap: 0.055, tick: [6, 9] },
    LARGE: { size: 96, radius: 42, gap: 0.045, tick: [37, 47] },
    view: view,
    limitMessage: limitMessage,
    nearLimit: nearLimit,
    ringPaths: ringPaths
  };
})(window);
