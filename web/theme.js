// Run before the stylesheets so a saved theme also applies on the first paint.
(() => {
  const key = 'alpha.theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let mode;
  try { mode = localStorage.getItem(key); } catch {}
  if (mode !== 'dark' && mode !== 'light') mode = 'system';
  function apply() {
    document.documentElement.dataset.theme = mode === 'system'
      ? (system.matches ? 'dark' : 'light') : mode;
  }
  apply();
  system.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', () => {
    const choice = document.getElementById('theme');
    choice.value = mode;
    choice.addEventListener('change', () => {
      mode = choice.value;
      try { localStorage.setItem(key, mode); } catch {}
      apply();
    });
  });
})();
