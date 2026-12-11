/* Clickjacking guard. GitHub Pages cannot send X-Frame-Options and a meta CSP
   cannot carry frame-ancestors, so this runs before the page renders and
   refuses to be framed. Vercel sends X-Frame-Options: DENY and
   frame-ancestors 'none' on top of this. */
(function () {
  if (window.self === window.top) return;
  try {
    window.top.location.replace(window.self.location.href);
    return;
  } catch (e) {
    /* Cross-origin embedder that will not let us navigate it: blank the page. */
  }
  document.write('<!doctype html><html><head><title>OVERPRINT</title></head><body hidden></body></html>');
})();
