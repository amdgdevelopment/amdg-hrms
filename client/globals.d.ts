// The browser scripts are plain <script> files (no modules), sharing these page globals.
declare const L: typeof import('leaflet'); // public/vendor/leaflet, loaded on the Settings page

interface Window {
  // public/js/vendor/jsQR.js, loaded on the scan page
  jsQR(data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: 'attemptBoth' | 'dontInvert' | 'onlyInvert' | 'invertFirst' }): { data: string } | null;
  L?: typeof L;
  __csrf: string | null;
}
