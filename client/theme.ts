// Light and dark theme. Follows the device until the switch is used, then remembers the choice in this browser.
// Loaded in <head> without defer, so data-theme is on <html> before the first paint.
(function () {
  var KEY = 'theme', root = document.documentElement;
  var device = window.matchMedia('(prefers-color-scheme: dark)');
  var picked: string | null = null; // the choice made on this page, for browsers that refuse storage

  function saved() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : null;
    } catch { return null; }
  }
  function label() {
    var text = 'Switch to ' + (root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark') + ' mode';
    document.querySelectorAll('[data-theme-toggle]').forEach(function (b) { b.setAttribute('aria-label', text); b.setAttribute('title', text); });
  }
  function apply() {
    root.setAttribute('data-theme', saved() || picked || (device.matches ? 'dark' : 'light'));
    label();
  }

  apply();
  document.addEventListener('DOMContentLoaded', label); // the switch is parsed after this script
  document.addEventListener('click', function (e) {
    if (!(e.target as Element).closest('[data-theme-toggle]')) return;
    picked = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(KEY, picked); } catch { /* the choice then lasts for this page only */ }
    root.setAttribute('data-theme', picked);
    label();
  });
  device.addEventListener('change', apply); // a saved choice still wins
  window.addEventListener('pageshow', apply); // back / forward cache
  window.addEventListener('storage', function (e) { if (e.key === KEY || e.key === null) { picked = null; apply(); } }); // other tabs
})();
