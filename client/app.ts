// Small progressive enhancements (CSP forbids inline handlers, so everything is wired here).
(function () {
  var csrf = document.body.getAttribute('data-csrf');

  // Work schedule form: ticking or unticking a day means the days are custom.
  document.querySelectorAll('[data-days-mode]').forEach(function (box) {
    box.addEventListener('change', function (e) {
      if ((e.target as HTMLInputElement).name === 'working_days') box.querySelector<HTMLInputElement>('input[name="days_mode"][value="custom"]')!.checked = true;
    });
  });

  // Multipart (file upload) forms are parsed after the CSRF check, so send the token in the URL too.
  document.querySelectorAll('form[enctype="multipart/form-data"]').forEach(function (f) {
    var a = f.getAttribute('action') || window.location.pathname;
    if (csrf && a.indexOf('_csrf=') < 0) f.setAttribute('action', a + (a.indexOf('?') < 0 ? '?' : '&') + '_csrf=' + encodeURIComponent(csrf));
  });

  // Mobile menu
  var btn = document.getElementById('menuBtn'), side = document.getElementById('side')!; // the menu code runs only if it exists
  var setMenu = function (open: boolean) {
    side.classList.toggle('open', open);
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  if (btn && side) btn.addEventListener('click', function () {
    var open = !side.classList.contains('open');
    setMenu(open);
    var first = side.querySelector<HTMLElement>('nav a');
    if (open && first) first.focus({ preventScroll: true });
  });

  // Mobile drawer: tap outside / pick a link / Escape closes it; swipe from the left edge opens, swipe left closes
  if (side) {
    document.addEventListener('click', function (e) {
      if (side.classList.contains('open') && !side.contains(e.target as Node) && e.target !== btn && !(btn && btn.contains(e.target as Node))) setMenu(false);
    });
    side.addEventListener('click', function (e) { var t = e.target as Element; if (t.closest && t.closest('nav a')) setMenu(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && side.classList.contains('open')) { setMenu(false); if (btn) btn.focus(); }
    });
    var sx = 0, sy = 0, tracking = false;
    document.addEventListener('touchstart', function (e) {
      var t = e.touches[0]!; sx = t.clientX; sy = t.clientY;
      // a swipe that scrolls a row back must not also open the menu
      tracking = window.innerWidth <= 820 && (side.classList.contains('open') || (sx < 22 && !(e.target as Element).closest('[data-more-left]')));
    }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (!tracking) return; tracking = false;
      var t = e.changedTouches[0]!, dx = t.clientX - sx, dy = Math.abs(t.clientY - sy);
      if (dy > 60 || Math.abs(dx) < 60) return;
      if (dx > 0 && !side.classList.contains('open') && sx < 22) setMenu(true);
      else if (dx < 0 && side.classList.contains('open')) setMenu(false);
    }, { passive: true });
  }

  // Desktop: collapse / expand the sidebar with the arrow tab (remembered)
  var tab = document.getElementById('sideTab')!, shell = document.querySelector('.shell')!; // checked just below
  if (tab && shell) {
    var setCol = function (c: boolean) {
      shell.classList.toggle('collapsed', c);
      tab.setAttribute('aria-expanded', c ? 'false' : 'true');
      var t = c ? 'Show menu' : 'Hide menu';
      tab.setAttribute('aria-label', t); tab.title = t;
    };
    try { setCol(localStorage.getItem('sideCollapsed') === '1'); } catch (e) {}
    tab.addEventListener('click', function () {
      var c = !shell.classList.contains('collapsed');
      setCol(c);
      try { localStorage.setItem('sideCollapsed', c ? '1' : '0'); } catch (e) {}
    });
  }

  // Reload a page that follows a running job:  <div data-refresh="3">  (seconds)
  var refresh = document.querySelector('[data-refresh]');
  if (refresh) setTimeout(function () { window.location.replace(window.location.pathname); }, Number(refresh.getAttribute('data-refresh')) * 1000);

  // Confirm before risky actions:  <form data-confirm="Are you sure?">
  document.addEventListener('submit', function (e) {
    var form = e.target as Element;
    var msg = form.getAttribute && form.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
  });

  // A tick box that asks first:  <input type="checkbox" data-confirm="Are you sure?">
  document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-confirm]').forEach(function (box) {
    box.addEventListener('change', function () { if (box.checked && !window.confirm(box.getAttribute('data-confirm')!)) box.checked = false; });
  });

  // Plan cards: arrow buttons, shown only while the row has more to scroll to.
  document.querySelectorAll<HTMLElement>('.plans').forEach(function (box) {
    var track = box.querySelector<HTMLElement>('.plans-track')!, nav = box.querySelector<HTMLElement>('.plans-nav')!;
    var buttons = nav.querySelectorAll<HTMLButtonElement>('button');
    var sync = function () {
      var max = track.scrollWidth - track.clientWidth;
      nav.hidden = max <= 4;
      buttons[0]!.disabled = track.scrollLeft <= 4;
      buttons[1]!.disabled = track.scrollLeft >= max - 4;
    };
    buttons.forEach(function (b) {
      b.addEventListener('click', function () {
        var card = track.firstElementChild as HTMLElement;
        track.scrollBy({ left: Number(b.getAttribute('data-step')) * (card.offsetWidth + 16) });
      });
    });
    track.addEventListener('scroll', sync, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(sync).observe(track);
    sync();
  });

  // Auto-submit filters:  <select data-autosubmit>
  document.querySelectorAll<HTMLSelectElement | HTMLInputElement>('[data-autosubmit]').forEach(function (el) {
    el.addEventListener('change', function () { el.form!.submit(); });
  });

  // Payment forms:  <form data-price-form>  The amount follows the billing period (it can still be changed). Where the
  // plan is chosen too, its options carry data-monthly / data-quarterly / data-annual for the periods it is sold for.
  document.querySelectorAll<HTMLFormElement>('form[data-price-form]').forEach(function (form) {
    var plan = form.querySelector<HTMLSelectElement>('select[name="plan_id"]');
    var period = form.querySelector<HTMLSelectElement>('select[name="period"]')!, amount = form.querySelector<HTMLInputElement>('input[name="amount"]')!;
    var names = Array.prototype.map.call(period.options, function (o: HTMLOptionElement) { return o.text; }) as string[];
    var fill = function () {
      var price = period.selectedOptions[0]!.getAttribute('data-price');
      if (price !== null) amount.value = price;
    };
    if (plan) {
      var offer = function () {
        var chosen = plan!.selectedOptions[0];
        Array.prototype.forEach.call(period.options, function (o: HTMLOptionElement, i: number) {
          var price = chosen ? chosen.getAttribute('data-' + o.value) : null;
          o.disabled = o.hidden = price === null;
          if (price === null) o.removeAttribute('data-price'); else o.setAttribute('data-price', price);
          o.text = price === null ? names[i]! : names[i] + ' · ₹' + Number(price).toLocaleString('en-IN');
        });
        if (period.selectedOptions[0]!.disabled) period.value = 'monthly';
      };
      plan.addEventListener('change', function () { offer(); fill(); });
      offer();
    }
    period.addEventListener('change', fill);
    if (!amount.value) fill();
  });

  // Show/hide blocks by checkbox or select:  data-toggle="#id"
  document.querySelectorAll<HTMLInputElement>('[data-toggle]').forEach(function (el) {
    var found = document.querySelector<HTMLElement>(el.getAttribute('data-toggle')!);
    if (!found) return;
    var t = found;
    var sync = function () { t.hidden = !el.checked; };
    el.addEventListener('change', sync); sync();
  });

  // Leave form: live day count
  var lf = document.getElementById('leaveForm') as HTMLFormElement | null;
  if (lf) {
    var out = document.getElementById('dayCount')!;
    var fields = lf.elements as HTMLFormControlsCollection & { from_date: HTMLInputElement; to_date: HTMLInputElement; half_day?: HTMLSelectElement };
    var from = fields.from_date, to = fields.to_date, half = fields.half_day;
    var update = function () {
      if (!from.value || !to.value) { out.textContent = '–'; return; }
      if (half && from.value !== to.value) half.value = '';
      var q = new URLSearchParams({ from: from.value, to: to.value, half: half ? half.value : '' });
      fetch('/leave/preview?' + q, { credentials: 'same-origin' }).then(function (r) { return r.json(); })
        .then(function (j) { out.textContent = j.days ? j.days + ' day(s)' : 'No working days selected'; });
    };
    [from, to, half].forEach(function (el) { if (el) el.addEventListener('change', update); });
    if (to && from) from.addEventListener('change', function () { if (!to.value || to.value < from.value) to.value = from.value; update(); });
    update();
  }

  // Show / hide password: every password box gets an eye button.
  var EYE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a19.8 19.8 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 7 11 7a19.7 19.7 0 0 1-3.17 4.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach(function (input) {
    var wrap = document.createElement('span');
    wrap.className = 'pw-wrap';
    input.parentNode!.insertBefore(wrap, input);
    wrap.appendChild(input);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-eye';
    btn.setAttribute('aria-label', 'Show password');
    btn.setAttribute('title', 'Show password');
    btn.innerHTML = EYE;
    btn.addEventListener('click', function () {
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_OFF : EYE;
      var label = show ? 'Hide password' : 'Show password';
      btn.setAttribute('aria-label', label); btn.setAttribute('title', label);
      input.focus();
    });
    wrap.appendChild(btn);
    // never leave a password showing after the form is submitted or the page is restored from history
    window.addEventListener('pageshow', function () { input.type = 'password'; btn.innerHTML = EYE; });
  });

  // "Select all" checkbox:  <input type="checkbox" data-select-all="fieldName">
  document.querySelectorAll<HTMLInputElement>('[data-select-all]').forEach(function (all) {
    var name = all.getAttribute('data-select-all');
    all.addEventListener('change', function () {
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="' + name + '"]').forEach(function (c) { c.checked = all.checked; });
    });
  });

  // Swipe rows: mark the edges that have more, and let the keyboard scroll a row that overflows.
  var rows = document.querySelectorAll<HTMLElement>('.tbl-wrap, .tabs, .pbar nav, .grid, .swipe, .cal-scroll, .legend, .plans-track');
  var mark = function (row: HTMLElement) {
    var max = row.scrollWidth - row.clientWidth, over = max > 4 && getComputedStyle(row).overflowX !== 'visible';
    row.toggleAttribute('data-more-left', over && row.scrollLeft > 4);
    row.toggleAttribute('data-more-right', over && row.scrollLeft < max - 4);
    if (row.matches('nav, .tabs')) return; // their links are already reachable with Tab
    if (over && !row.hasAttribute('tabindex')) {
      row.tabIndex = 0;
      row.setAttribute('role', 'region');
      row.setAttribute('aria-label', row.matches('.tbl-wrap') ? 'Table, scrolls sideways' : 'Row, scrolls sideways');
    } else if (!over && row.getAttribute('role') === 'region') {
      ['tabindex', 'role', 'aria-label'].forEach(function (n) { row.removeAttribute(n); });
    }
  };
  rows.forEach(function (row) {
    var on = row.querySelector<HTMLElement>(':scope > a.on'); // bring the current tab into view
    if (on) row.scrollLeft += on.getBoundingClientRect().left - row.getBoundingClientRect().left - 40;
    row.addEventListener('scroll', function () { mark(row); }, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(function () { mark(row); }).observe(row);
    mark(row);
  });

  // Homepage: sections below the fold fade up as they are reached. Without this script they are simply shown.
  if (window.IntersectionObserver && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    var seen = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('in'); seen.unobserve(en.target); } });
    });
    document.querySelectorAll('.home-sec').forEach(function (sec) {
      if (sec.getBoundingClientRect().top > window.innerHeight) { sec.classList.add('reveal'); seen.observe(sec); }
    });
  }

  window.__csrf = csrf;
})();
