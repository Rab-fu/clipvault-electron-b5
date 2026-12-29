const api = window.clipVault;
const el = (id) => document.getElementById(id);

function showToast(msg) {
  const node = el('status-toast');
  node.textContent = msg;
  node.classList.remove('hidden');
  setTimeout(() => node.classList.add('hidden'), 2400);
}

function renderRecoveryBanner(recovery) {
  const banner = el('recovery-banner');
  if (recovery?.recovered) {
    banner.textContent = `Recovered ${recovery.restoredCount} clip(s) from ${recovery.source}. Corrupted vault quarantined as ${recovery.quarantinedFile || 'n/a'}.`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function renderClips(clips, revision) {
  el('rev-badge').textContent = `rev ${revision}`;
  el('clip-count').textContent = `${clips.length} clips`;
  const container = el('clip-list');
  container.innerHTML = '';

  const sorted = [...clips].sort((a, b) => Number(b.pinned) - Number(a.pinned));
  for (const clip of sorted) {
    const card = document.createElement('article');
    card.className = `clip-card${clip.pinned ? ' pinned' : ''}`;
    card.dataset.clipId = clip.id;

    const top = document.createElement('div');
    top.className = 'clip-top';
    const title = document.createElement('div');
    title.className = 'clip-title';
    title.textContent = clip.title;
    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'btn sm';
    pinBtn.textContent = clip.pinned ? 'Unpin' : 'Pin';
    pinBtn.onclick = async () => {
      const res = await api.togglePin(clip.id, clip.revision);
      if (!res.ok) showToast(res.error?.code || 'Error');
      await refresh();
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn sm danger';
    delBtn.textContent = 'Delete';
    delBtn.onclick = async () => {
      const res = await api.deleteClip(clip.id);
      if (!res.ok) showToast(res.error?.code || 'Error');
      await refresh();
    };

    actions.append(pinBtn, delBtn);
    top.append(title, actions);

    const body = document.createElement('pre');
    body.className = 'clip-body';
    body.textContent = clip.content;

    const meta = document.createElement('div');
    meta.className = 'clip-meta';
    const tags = document.createElement('div');
    tags.className = 'tag-list';
    for (const t of clip.tags || []) {
      const sp = document.createElement('span');
      sp.className = 'tag';
      sp.textContent = t;
      tags.appendChild(sp);
    }
    const revSpan = document.createElement('span');
    revSpan.textContent = `v${clip.revision || 1}`;
    meta.append(tags, revSpan);

    card.append(top, body, meta);
    container.appendChild(card);
  }
}

async function refresh() {
  const res = await api.listClips(el('search-input').value || '');
  if (res?.ok) {
    renderClips(res.clips || [], res.revision || 0);
  }
}

async function bootstrap() {
  if (typeof api.getRecoveryInfo === 'function') {
    const recRes = await api.getRecoveryInfo();
    if (recRes?.ok) {
      renderRecoveryBanner(recRes.recovery);
    }
  }
  await refresh();
}

el('btn-create').onclick = async () => {
  const title = el('clip-title').value.trim();
  const content = el('clip-content').value.trim();
  const tags = el('clip-tags').value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!content) {
    showToast('Content is required');
    return;
  }
  const res = await api.createClip({ title: title || 'Untitled', content, tags });
  if (res.ok) {
    el('clip-title').value = '';
    el('clip-content').value = '';
    el('clip-tags').value = '';
    await refresh();
  } else {
    showToast(res.error?.code || 'Save failed');
  }
};

el('search-input').oninput = () => {
  refresh();
};

el('btn-export').onclick = async () => {
  const res = await api.exportClips('clips-export.json');
  showToast(res.ok ? `Exported ${res.count} clips` : res.error?.code || 'Export failed');
};

bootstrap();
