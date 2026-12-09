const root = document.documentElement;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (root.dataset.theme || (darkQuery.matches ? 'dark' : 'light')) === 'dark';
const themeButton = document.querySelector('[data-theme-toggle]');
const labelTheme = () => themeButton.setAttribute('aria-label', isDark() ? 'Use light theme' : 'Use dark theme');
labelTheme();
darkQuery.addEventListener('change', labelTheme);
themeButton.addEventListener('click', () => {
  root.dataset.theme = isDark() ? 'light' : 'dark';
  try { localStorage.setItem('connect-theme', root.dataset.theme); } catch {}
  labelTheme();
});

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const source = document.getElementById(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(source.innerText.trim());
    } catch {
      getSelection().selectAllChildren(source);
      document.execCommand('copy');
    }
    button.classList.add('copied');
    setTimeout(() => button.classList.remove('copied'), 1600);
  });
}

const watcher = new IntersectionObserver((entries) => {
  for (const entry of entries) entry.target.classList.toggle('play', entry.isIntersecting);
}, { threshold: 0.35 });
for (const scene of document.querySelectorAll('.scene')) watcher.observe(scene);

const showView = (figure, view) => {
  const scene = figure.querySelector('.scene');
  scene.classList.toggle('before', view === 'before');
  scene.classList.toggle('after', view === 'after');
  for (const button of figure.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.view === (view || 'after')));
  }
};
for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => showView(button.closest('figure'), button.dataset.view));
}

for (const button of document.querySelectorAll('[data-replay]')) {
  button.addEventListener('click', () => {
    const figure = button.closest('figure');
    const scene = figure.querySelector('.scene');
    showView(figure, null);
    scene.classList.add('reset');
    scene.getBoundingClientRect();
    scene.classList.remove('reset');
  });
}

const header = document.querySelector('.top');
const markStuck = () => header.classList.toggle('stuck', scrollY > 8);
markStuck();
addEventListener('scroll', markStuck, { passive: true });

const pillarLinks = new Map([...document.querySelectorAll('.pillars a')].map((link) => [link.hash.slice(1), link]));
const pillarWatcher = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    for (const [id, link] of pillarLinks) link.setAttribute('aria-current', String(id === entry.target.id));
  }
}, { rootMargin: '-45% 0px -50% 0px' });
for (const id of pillarLinks.keys()) pillarWatcher.observe(document.getElementById(id));
