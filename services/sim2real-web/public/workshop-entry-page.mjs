import { t } from './i18n/workshop-entry-page.i18n.mjs';
export function showWorkshopEntry(document, url) {
  const { searchParams } = new URL(url);
  const computeResourceId = searchParams.get('computeResourceId');
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(computeResourceId ?? '')) {
    for (const link of document.querySelectorAll('a[data-workshop-resource]')) {
      const destination = new URL(link.getAttribute('href'), url);
      destination.searchParams.set('computeResourceId', computeResourceId);
      link.href = destination.href;
    }
  }

  const filterInput = document.getElementById('ref-catalog-search');
  const filterCount = document.getElementById('ref-catalog-count');
  if (filterInput) {
    const sections = [...document.querySelectorAll('.experiment-content > section[id]')];
    const applyFilter = () => {
      const q = String(filterInput.value || '').trim().toLowerCase();
      let visible = 0;
      for (const section of sections) {
        const headingText = (
          section.querySelector('.section-heading')?.textContent ||
          section.textContent ||
          ''
        ).toLowerCase();
        const matched = !q || headingText.includes(q) || section.id.toLowerCase().includes(q);
        section.hidden = !matched;
        if (matched) visible += 1;
      }
      if (filterCount) {
        filterCount.textContent = q
          ? t('匹配 {visible} / {sectionsLength} 支教学动作', { visible, sectionsLength: sections.length })
          : t('共 {sectionsLength} 支教学动作', { sectionsLength: sections.length });
      }
    };
    filterInput.addEventListener('input', applyFilter);
    applyFilter();
  }

  const video = document.getElementById('dance-reference-video');
  const error = document.getElementById('dance-reference-error');
  if (!video || !error) return;
  const updateVideoStatus = () => { error.hidden = !video.error; };
  video.addEventListener('error', updateVideoStatus);
  video.addEventListener('loadedmetadata', updateVideoStatus);
  updateVideoStatus();

  const titleNode = document.getElementById('dance-reference-title');
  const captionNode = document.getElementById('dance-reference-caption');
  const chips = [...document.querySelectorAll('[data-workshop-motion]')];
  for (const chip of chips) {
    chip.addEventListener('click', () => {
      const motion = chip.dataset.workshopMotion;
      if (!motion) return;
      for (const item of chips) item.classList.toggle('is-active', item === chip);
      if (titleNode) titleNode.textContent = t('{value} · OriginMan 仿真回放', { value: chip.dataset.workshopTitle || chip.textContent });
      if (captionNode && chip.dataset.workshopMeta) captionNode.textContent = chip.dataset.workshopMeta;
      video.src = `./originman-dance-references/${encodeURIComponent(motion)}/replay.mp4`;
      error.hidden = true;
      const playResult = video.play?.();
      if (playResult && typeof playResult.catch === 'function') playResult.catch(() => {});
    });
  }
}

export function workshopRedirect(url) {
  const target = new URL(url);
  const context = target.searchParams.get('context');
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(context ?? '')) {
    const record = new URL('./experiment.html', target);
    record.searchParams.set('context', context);
    return record.href;
  }
  const studio = new URL('./', target);
  studio.searchParams.set('robot', 'originman');
  const computeResourceId = target.searchParams.get('computeResourceId');
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(computeResourceId ?? '')) {
    studio.searchParams.set('computeResourceId', computeResourceId);
  }
  studio.hash = '#simulate';
  return studio.href;
}

if (typeof window !== 'undefined') {
  const redirect = document.getElementById('dance-workshop-main')
    ? workshopRedirect(window.location.href)
    : null;
  if (redirect) window.location.replace(redirect);
  else showWorkshopEntry(document, window.location.href);
}
