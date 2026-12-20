// Enable Firebase App Check debug token in development
if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
  self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
}

// Set the theme before the first paint; extruded's useTheme takes over from here
(function () {
  let theme;
  try { theme = localStorage.getItem('theme'); } catch { /* storage denied */ }
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.setAttribute('data-theme', theme);
})();
