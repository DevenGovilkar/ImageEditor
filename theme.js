// theme.js – PixelCraft centralized theme tokens + switcher
const THEMES = {
  dark:     { '--accent': '#6C63FF', '--accent-hover': '#7b73ff' },
  light:    { '--accent': '#6C63FF', '--accent-hover': '#5a52e8' },
  midnight: { '--accent': '#00d2ff', '--accent-hover': '#33dcff' },
  rose:     { '--accent': '#ff6b9d', '--accent-hover': '#ff85b0' },
};

function applyTheme(name) {
  if (!THEMES[name]) return;
  document.documentElement.dataset.theme = name;
  document.body.dataset.theme = name;
  Object.entries(THEMES[name]).forEach(([k,v]) => document.documentElement.style.setProperty(k, v));
  localStorage.setItem('pc-theme', name);
  document.querySelectorAll('[data-t]').forEach(b => b.classList.toggle('active', b.dataset.t === name));
}

document.addEventListener('DOMContentLoaded', () => {
  // Theme menu toggle
  document.getElementById('themeBtn')?.addEventListener('click', e => {
    e.stopPropagation();
    const m = document.getElementById('themeMenu');
    if (m) m.hidden = !m.hidden;
  });
  document.addEventListener('click', () => {
    const m = document.getElementById('themeMenu');
    if (m) m.hidden = true;
  });
  document.querySelectorAll('[data-t]').forEach(btn => {
    btn.addEventListener('click', () => {
      applyTheme(btn.dataset.t);
      const m = document.getElementById('themeMenu');
      if (m) m.hidden = true;
    });
  });

  // Auto dark/light from system
  const saved = localStorage.getItem('pc-theme');
  if (saved && THEMES[saved]) {
    applyTheme(saved);
  } else {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(prefersDark ? 'dark' : 'light');
  }

  // Watch system changes
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
    if (!localStorage.getItem('pc-theme')) applyTheme(e.matches ? 'dark' : 'light');
  });
});
