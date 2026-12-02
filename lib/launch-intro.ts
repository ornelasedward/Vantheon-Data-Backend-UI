export const INTRO_SEEN_KEY = 'mc:introSeen';
export const INTRO_MS = 1200;

// Runs in <head> before first paint. Skips the launch intro after the first load in a session or
// when reduced motion is set; if storage is unavailable it skips rather than replaying every load.
export const introScript = `(function () {
  try {
    if (sessionStorage.getItem('${INTRO_SEEN_KEY}') || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.documentElement.setAttribute('data-intro', 'skip');
    } else {
      sessionStorage.setItem('${INTRO_SEEN_KEY}', '1');
    }
  } catch (e) {
    document.documentElement.setAttribute('data-intro', 'skip');
  }
})();`;
