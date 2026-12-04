// Apply the theme before first paint to avoid a flash (loaded from index.html; kept out of the bundle on purpose).
(function () {
  var t = localStorage.getItem('moooni-theme');
  if (t === 'dark' || (!t && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.classList.add('dark');
})();
