// Page shell: tabs, keyboard, step-by-step highlighting, presenter mode and export.
// Runs from file:// as well as from a server, makes no network request and uses no library.
(() => {
  const FONT = '"Amazon Ember", "Helvetica Neue", Arial, sans-serif';
  const INK = '#232F3E';
  const MUTED = '#545B64';
  const ORANGE = '#FF9900';
  const EXPORT = { width: 1920, height: 1080, left: 24, top: 96, legendLeft: 1488, legendRight: 1896 };

  const viewEls = [...document.querySelectorAll('.view')];
  const tabEls = [...document.querySelectorAll('[role="tab"]')];
  const status = document.getElementById('step-status');
  const presenterButton = document.getElementById('presenter');
  const state = { view: 0, step: 0 };

  const stepsOf = (viewEl) => [...viewEl.querySelectorAll('.legend li')].map((li) => Number(li.dataset.step));

  function paint() {
    viewEls.forEach((viewEl, index) => {
      const current = index === state.view;
      viewEl.hidden = !current;
      tabEls[index].setAttribute('aria-selected', String(current));
      tabEls[index].tabIndex = current ? 0 : -1;
      const step = current ? state.step : 0;
      viewEl.classList.toggle('stepping', step > 0);
      for (const el of viewEl.querySelectorAll('.on')) el.classList.remove('on');
      for (const li of viewEl.querySelectorAll('.legend li')) li.removeAttribute('aria-current');
      if (step === 0) return;
      const touched = new Set();
      for (const el of viewEl.querySelectorAll('[data-steps]')) {
        if (!el.dataset.steps.split(' ').includes(String(step))) continue;
        el.classList.add('on');
        if (el.dataset.from) touched.add(el.dataset.from);
        if (el.dataset.to) touched.add(el.dataset.to);
      }
      for (const node of viewEl.querySelectorAll('.node')) {
        if (touched.has(node.dataset.id)) node.classList.add('on');
      }
      for (const el of viewEl.querySelectorAll(`[data-step="${step}"]`)) {
        el.classList.add('on');
        if (el.tagName === 'LI') {
          el.setAttribute('aria-current', 'step');
          el.scrollIntoView({ block: 'nearest' });
        }
      }
    });
    const total = stepsOf(viewEls[state.view]).length;
    status.textContent = state.step === 0 ? `All ${total} steps` : `Step ${state.step} of ${total}`;
  }

  function showView(index) {
    state.view = (index + viewEls.length) % viewEls.length;
    state.step = 0;
    paint();
  }

  function moveStep(delta) {
    const steps = stepsOf(viewEls[state.view]);
    const position = steps.indexOf(state.step) + delta;
    // Past either end the highlight clears, so one more press starts again.
    state.step = position < 0 || position >= steps.length ? 0 : steps[position];
    if (delta < 0 && position === -2) state.step = steps[steps.length - 1];
    paint();
  }

  function setPresenter(on) {
    document.body.classList.toggle('presenter', on);
    presenterButton.setAttribute('aria-pressed', String(on));
    if (on && !document.fullscreenElement && document.documentElement.requestFullscreen) {
      // Full screen can be refused (an embedded frame, a browser policy). Presenter mode still works.
      document.documentElement.requestFullscreen().catch(() => {});
    }
    if (!on && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  tabEls.forEach((tab, index) => {
    tab.addEventListener('click', () => showView(index));
  });
  document.getElementById('step-prev').addEventListener('click', () => moveStep(-1));
  document.getElementById('step-next').addEventListener('click', () => moveStep(1));
  presenterButton.addEventListener('click', () =>
    setPresenter(!document.body.classList.contains('presenter')),
  );
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && document.body.classList.contains('presenter')) setPresenter(false);
  });
  for (const li of document.querySelectorAll('.legend li')) {
    li.addEventListener('click', () => {
      const step = Number(li.dataset.step);
      state.step = state.step === step ? 0 : step;
      paint();
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    // Space steps, also while a tab has the focus (the arrow keys leave it there). On any other button
    // it keeps its usual meaning: press the button.
    const onButton = event.target instanceof HTMLButtonElement && event.target.getAttribute('role') !== 'tab';
    if (key === 'ArrowRight') showView(state.view + 1);
    else if (key === 'ArrowLeft') showView(state.view - 1);
    else if (/^[1-9]$/.test(key) && Number(key) <= viewEls.length) showView(Number(key) - 1);
    else if (key === 'n' || key === 'N') moveStep(event.shiftKey ? -1 : 1);
    else if (key === ' ' && !onButton) moveStep(event.shiftKey ? -1 : 1);
    else if (key === 'p' || key === 'P') setPresenter(!document.body.classList.contains('presenter'));
    else if (key === 'Escape') {
      if (document.body.classList.contains('presenter')) setPresenter(false);
      else if (state.step !== 0) {
        state.step = 0;
        paint();
      } else return;
    } else return;
    event.preventDefault();
    if (key.startsWith('Arrow') || /^[1-9]$/.test(key)) tabEls[state.view].focus();
  });

  // ---- Export ------------------------------------------------------------------------------------------

  const xml = (text) =>
    String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  let measure;
  function wrap(text, size, width) {
    if (!measure) measure = document.createElement('canvas').getContext('2d');
    measure.font = `${size}px ${FONT}`;
    const lines = [];
    let line = '';
    for (const word of text.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && measure.measureText(candidate).width > width) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    if (line) lines.push(line);
    return lines;
  }

  function legendMarkup(steps, size) {
    const lineHeight = size + 5;
    const textX = EXPORT.legendLeft + 34;
    const out = [];
    let y = EXPORT.top + 12;
    for (const step of steps) {
      const lines = wrap(step.text, size, EXPORT.legendRight - textX);
      out.push(`<circle cx="${EXPORT.legendLeft + 12}" cy="${y}" r="12" fill="${ORANGE}"/>`);
      out.push(
        `<text x="${EXPORT.legendLeft + 12}" y="${y + 5}" text-anchor="middle" font-size="14" font-weight="700" fill="${INK}">${step.n}</text>`,
      );
      lines.forEach((line, i) => {
        out.push(
          `<text x="${textX}" y="${y + 5 + i * lineHeight}" font-size="${size}" fill="${INK}">${xml(line)}</text>`,
        );
      });
      y += Math.max(lines.length * lineHeight, 26) + 9;
    }
    return { markup: out.join('\n'), bottom: y };
  }

  /** A standalone 1920x1080 SVG of one view with its legend. Icons are inlined as data URIs. */
  function exportSvg(viewEl) {
    const diagram = viewEl.querySelector('.diagram');
    const box = diagram.viewBox.baseVal;
    const copy = diagram.cloneNode(true);
    for (const el of copy.querySelectorAll('.on')) el.classList.remove('on');
    for (const el of copy.querySelectorAll('title, desc')) el.remove();
    let inner = copy.innerHTML;
    inner = inner.replace(/<use href="#([\w-]+)" x="([\d.-]+)" y="([\d.-]+)"><\/use>/g, (_all, id, x, y) => {
      const image = document.getElementById(id);
      const size = image.getAttribute('width');
      const href = image.getAttribute('href');
      return `<image x="${x}" y="${y}" width="${size}" height="${size}" href="${href}" xlink:href="${href}"/>`;
    });
    const steps = [...viewEl.querySelectorAll('.legend li')].map((li) => ({
      n: Number(li.dataset.step),
      text: li.textContent.trim(),
    }));
    let legend = legendMarkup(steps, 16);
    if (legend.bottom > EXPORT.height - 40) legend = legendMarkup(steps, 15);
    if (legend.bottom > EXPORT.height - 40) legend = legendMarkup(steps, 14);
    const title = viewEl.dataset.title;
    const scale = Math.min(1440 / box.width, 960 / box.height);
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${EXPORT.width}" height="${EXPORT.height}" viewBox="0 0 ${EXPORT.width} ${EXPORT.height}" font-family='${FONT}'>
<title>${xml(`Bosun architecture: ${title}`)}</title>
<desc>${xml(viewEl.querySelector('desc').textContent)}</desc>
<rect width="${EXPORT.width}" height="${EXPORT.height}" fill="#FFFFFF"/>
<text x="${EXPORT.left}" y="46" font-size="28" font-weight="700" fill="${INK}">${xml(`Bosun: ${title}`)}</text>
<text x="${EXPORT.left}" y="74" font-size="17" fill="${MUTED}">${xml(viewEl.dataset.subtitle)}</text>
<g transform="translate(${EXPORT.left} ${EXPORT.top}) scale(${scale})">
${inner}
</g>
<line x1="${EXPORT.legendLeft - 20}" y1="${EXPORT.top}" x2="${EXPORT.legendLeft - 20}" y2="${EXPORT.top + 960}" stroke="#D5DBDB"/>
${legend.markup}
<text x="${EXPORT.left}" y="1070" font-size="14" fill="${MUTED}">${xml(document.getElementById('as-built').textContent)}</text>
</svg>
`;
  }

  function exportPng(viewEl, scale) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = EXPORT.width * scale;
        canvas.height = EXPORT.height * scale;
        const context = canvas.getContext('2d');
        context.fillStyle = '#FFFFFF';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))),
          'image/png',
        );
      };
      image.onerror = () => reject(new Error('The exported SVG could not be rendered'));
      // A data URI, not a blob URL: it is same-origin everywhere, file:// included.
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(exportSvg(viewEl))}`;
    });
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  for (const button of document.querySelectorAll('[data-export]')) {
    button.addEventListener('click', async () => {
      const viewEl = button.closest('.view');
      const base = `bosun-architecture-${viewEl.dataset.view}`;
      const kind = button.dataset.export;
      try {
        if (kind === 'svg') {
          download(new Blob([exportSvg(viewEl)], { type: 'image/svg+xml' }), `${base}.svg`);
        } else {
          const scale = kind === 'png2' ? 2 : 1;
          download(
            await exportPng(viewEl, scale),
            `${base}-${EXPORT.width * scale}x${EXPORT.height * scale}.png`,
          );
        }
      } catch (error) {
        status.textContent = `Export failed: ${error.message}`;
      }
    });
  }

  // For checks from the console and from tests: the same functions the buttons use.
  window.bosunArchitecture = {
    exportSvg: (id) => exportSvg(document.getElementById(`view-${id}`)),
    exportPng: (id, scale = 1) => exportPng(document.getElementById(`view-${id}`), scale),
    state,
  };

  paint();
})();
