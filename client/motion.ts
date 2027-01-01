// Motion layer for the homepage, sign-in pages and signed-in screens. Styles are in public/css/motion.css.
// No imports: gsap, ScrollTrigger and Lenis are page globals from public/vendor (loaded on the homepage only);
// their types are declared in client/globals.d.ts. Without this script every page is fully shown and usable.
(function () {
  var home = document.querySelector<HTMLElement>('.home');
  var hasProgress = (!!home || document.body.matches('.app, .console')) && !document.querySelector('.stage, .scan');
  var cleanups: Array<() => void> = [];

  function listen<E extends Event>(target: EventTarget, type: string, fn: (e: E) => void, opts?: AddEventListenerOptions) {
    target.addEventListener(type, fn as EventListener, opts);
    cleanups.push(function () { target.removeEventListener(type, fn as EventListener, opts); });
  }

  // Thin bar along the top showing how far down the page you are.
  function progress() {
    var bar = document.createElement('div');
    bar.className = 'm-bar';
    bar.setAttribute('aria-hidden', 'true');
    document.body.appendChild(bar);
    var waiting = 0;
    var draw = function () {
      waiting = 0;
      var max = document.documentElement.scrollHeight - window.innerHeight;
      bar.style.transform = 'scaleX(' + (max > 0 ? Math.min(1, window.scrollY / max) : 0) + ')';
    };
    var queue = function () { if (!waiting) waiting = requestAnimationFrame(draw); };
    listen(window, 'scroll', queue, { passive: true });
    listen(window, 'resize', queue);
    draw();
    cleanups.push(function () { cancelAnimationFrame(waiting); bar.remove(); });
  }

  // A sent form marks its button as busy. The button is not disabled, so its name and value are still sent.
  function busyButtons() {
    var clear = function () {
      document.querySelectorAll('.btn.is-loading').forEach(function (b) { b.classList.remove('is-loading'); b.removeAttribute('aria-busy'); });
    };
    listen<SubmitEvent>(document, 'submit', function (e) {
      var form = e.target as HTMLFormElement, button = e.submitter;
      // GET forms include downloads, which never leave the page
      if (!button || !button.classList.contains('btn') || form.method === 'get' || form.target === '_blank') return;
      setTimeout(function () {
        if (e.defaultPrevented) return; // a confirmation was declined
        button!.classList.add('is-loading');
        button!.setAttribute('aria-busy', 'true');
        setTimeout(clear, 10000);
      });
    });
    cleanups.push(clear);
  }

  // Homepage header: floating once it sticks. Where the menu wraps under the name, only the menu row stays.
  function header(root: HTMLElement) {
    var bar = root.querySelector<HTMLElement>('.home-bar')!, nav = bar.querySelector<HTMLElement>('nav')!;
    var brand = bar.querySelector<HTMLElement>('.home-brand')!, stick = 0;
    var update = function () {
      bar.classList.toggle('stuck', window.scrollY > 4 && bar.getBoundingClientRect().top <= stick + 1);
    };
    var measure = function () {
      stick = nav.offsetTop >= brand.offsetTop + brand.offsetHeight ? -(nav.offsetTop - 12) : 0;
      bar.style.setProperty('--stick', stick + 'px');
      update();
    };
    listen(window, 'scroll', update, { passive: true });
    listen(window, 'resize', measure);
    measure();
    cleanups.push(function () { bar.classList.remove('stuck'); bar.style.removeProperty('--stick'); });
  }

  // Smooth scrolling, reveals, the pinned feature row and card tilt. gsap.matchMedia reverts all of it when a
  // condition stops being true, and none of it starts when reduced motion is asked for.
  function scrolling(root: HTMLElement) {
    if (!window.gsap || !window.ScrollTrigger) return;
    gsap.registerPlugin(ScrollTrigger);
    var mm = gsap.matchMedia();
    cleanups.push(function () { mm.revert(); });
    mm.add({
      motion: '(prefers-reduced-motion: no-preference)',
      wide: '(min-width: 900px) and (min-height: 560px)',
      fine: '(hover: hover) and (pointer: fine)',
    }, function (ctx) {
      var is = ctx.conditions!;
      if (!is['motion']) return;
      var undo: Array<() => void> = [];
      var lenis = window.Lenis ? new Lenis({ lerp: 0.1 }) : null;
      if (lenis) {
        var raf = function (time: number) { lenis!.raf(time * 1000); };
        lenis.on('scroll', ScrollTrigger.update);
        gsap.ticker.add(raf);
        gsap.ticker.lagSmoothing(0);
        undo.push(function () { gsap.ticker.remove(raf); gsap.ticker.lagSmoothing(500, 33); lenis!.destroy(); });
      }

      var section = root.querySelector<HTMLElement>('#features'), grid = section && section.querySelector<HTMLElement>('.home-grid');
      var pin: { start: number } | undefined;
      if (is['wide'] && section && grid) {
        var track = grid, line = document.createElement('div'), fill = document.createElement('i');
        line.className = 'h-line';
        line.setAttribute('aria-hidden', 'true');
        line.appendChild(fill);
        section.appendChild(line);
        section.classList.add('h-pin');
        track.classList.add('h-track');
        var distance = function () { return Math.max(0, track.scrollWidth - track.clientWidth); };
        pin = gsap.to(track, {
          x: function () { return -distance(); },
          ease: 'none',
          scrollTrigger: {
            trigger: section, start: 'top 72px', end: function () { return '+=' + distance(); }, pin: true, scrub: true,
            invalidateOnRefresh: true, onUpdate: function (self) { fill.style.transform = 'scaleX(' + self.progress + ')'; },
          },
        }).scrollTrigger;
        undo.push(function () { line.remove(); section!.classList.remove('h-pin'); track.classList.remove('h-track'); });
      }

      // Only what is still below the fold is hidden and revealed; anything already on screen stays as it is.
      var reveal = function (el: Element, from: { x?: number; y?: number }, start: string, delay: number) {
        if (el.getBoundingClientRect().top < window.innerHeight * 0.88) return;
        gsap.from(el, {
          x: from.x || 0, y: from.y || 0, opacity: 0, duration: 0.85, delay: delay, ease: 'power3.out', clearProps: 'transform,opacity',
          scrollTrigger: { trigger: el, start: 'clamp(top ' + start + ')', once: true },
        });
      };
      root.querySelectorAll('.home-sec h2, .home-grid.three, .plans, .sales').forEach(function (el) { reveal(el, { y: 28 }, '88%', 0); });
      root.querySelectorAll('.home-steps li').forEach(function (li, i) {
        if (is['wide']) reveal(li, { x: i % 2 ? 30 : -30 }, '84%', i % 2 ? 0.1 : 0);
        else reveal(li, { y: 24 }, '88%', 0);
      });

      // In-page links glide to their section. The pinned section starts where its pin starts.
      var goTo = function (hash: string, immediate: boolean) {
        var target = hash.length > 1 ? document.getElementById(hash.slice(1)) : null;
        if (!target || !lenis) return false;
        var y = target === section && pin ? pin.start : target.getBoundingClientRect().top + window.scrollY - 72;
        lenis.scrollTo(y, { immediate: immediate });
        target.tabIndex = -1;
        target.focus({ preventScroll: true }); // the keyboard carries on from the section, as with a plain link
        return true;
      };
      var click = function (e: MouseEvent) {
        if (e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        var a = (e.target as Element).closest('a[href^="#"]');
        if (!a || !goTo(a.getAttribute('href')!, false)) return;
        e.preventDefault();
        history.pushState(null, '', a.getAttribute('href'));
      };
      root.addEventListener('click', click);
      undo.push(function () { root.removeEventListener('click', click); });

      // Positions settle once images are in and the entrance has finished.
      var settle = function () {
        ScrollTrigger.refresh();
        if (lenis) lenis.resize();
        if (location.hash) goTo(location.hash, true);
      };
      var later = setTimeout(settle, 600);
      undo.push(function () { clearTimeout(later); });

      // A slight tilt towards the pointer. Never while a form inside the card is being used.
      if (is['fine']) root.querySelectorAll<HTMLElement>('.home-grid article, .plan').forEach(function (card) {
        var move = function (e: PointerEvent) {
          if (card.querySelector('form :focus, details[open]')) { still(); return; }
          var box = card.getBoundingClientRect();
          card.classList.add('tilting');
          card.style.setProperty('--ry', (((e.clientX - box.left) / box.width - 0.5) * 10).toFixed(2) + 'deg');
          card.style.setProperty('--rx', ((0.5 - (e.clientY - box.top) / box.height) * 10).toFixed(2) + 'deg');
        };
        var still = function () { card.classList.remove('tilting'); card.style.removeProperty('--rx'); card.style.removeProperty('--ry'); };
        card.addEventListener('pointermove', move);
        card.addEventListener('pointerleave', still);
        undo.push(function () { card.removeEventListener('pointermove', move); card.removeEventListener('pointerleave', still); still(); });
      });

      return function () { undo.forEach(function (f) { f(); }); };
    });
  }

  function start() {
    if (hasProgress) progress();
    busyButtons();
    if (home) { header(home); scrolling(home); }
  }
  function stop() { cleanups.splice(0).reverse().forEach(function (f) { f(); }); }

  // Cleaned up when the page is left, and set up again if it comes back from the back/forward cache.
  var left = 0;
  window.addEventListener('pagehide', function () { left = window.scrollY; stop(); });
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    stop();
    start();
    window.scrollTo(0, left);
  });
  start();
})();
