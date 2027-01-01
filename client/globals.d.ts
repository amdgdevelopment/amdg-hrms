// The browser scripts are plain <script> files (no modules), sharing these page globals.
declare const L: typeof import('leaflet'); // public/vendor/leaflet, loaded on the Settings page
// public/vendor/gsap and public/vendor/lenis, loaded on the homepage (types from the gsap and lenis dev packages)
declare const Lenis: typeof import('lenis').default;
declare const gsap: typeof import('gsap').gsap;
declare const ScrollTrigger: typeof import('gsap/ScrollTrigger').ScrollTrigger;

interface Window {
  // public/js/vendor/jsQR.js, loaded on the scan page
  jsQR(data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: 'attemptBoth' | 'dontInvert' | 'onlyInvert' | 'invertFirst' }): { data: string } | null;
  L?: typeof L;
  gsap?: unknown;
  ScrollTrigger?: unknown;
  Lenis?: unknown;
  __csrf: string | null;
}
