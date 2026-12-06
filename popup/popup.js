import { analyzeItem, audiosFor, resolveSelection, selectionSize } from '../lib/analyze.js';
import { FORMATS } from '../lib/formats.js';
import { UNSUPPORTED_HOSTS } from '../lib/detect.js';
import { getSettings, saveSettings } from '../lib/settings.js';
import { uid, hostOf, formatBytes, formatDuration, sanitizeFilename } from '../lib/util.js';

const $ = (sel) => document.querySelector(sel);
const listEl = $('#list');
const MANAGER_URL = chrome.runtime.getURL('manager/manager.html');

let tab = null;
let settings = null;

const ICON_EMPTY = '<svg viewBox="0 0 48 48" aria-hidden="true"><rect x="6" y="10" width="36" height="26" rx="4"/><path d="m21 18 8 5-8 5z"/><path d="M16 42h16"/></svg>';

const ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>';

function icon(markup) {
  const t = document.createElement('template');
  t.innerHTML = markup.trim();
  return t.content.firstChild;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.textContent = ''; }, 2600);
}

async function currentTab() {
  const forced = new URLSearchParams(location.search).get('tabId');
  if (forced) return chrome.tabs.get(Number(forced));
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t;
}

async function openManager(focus) {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [MANAGER_URL] });
  if (ctx.length) {
    if (focus) {
      await chrome.tabs.update(ctx[0].tabId, { active: true });
      if (ctx[0].windowId != null) await chrome.windows.update(ctx[0].windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: MANAGER_URL, active: Boolean(focus), index: tab ? tab.index + 1 : undefined });
}

// ——— Réglages ———

function setupSettings() {
  const fmt = $('#setFormat');
  for (const [k, f] of Object.entries(FORMATS)) fmt.append(h('option', { value: k }, f.label));
  fmt.value = settings.format;
  $('#setConcurrency').value = settings.concurrency;
  $('#concurrencyOut').value = settings.concurrency;
  $('#setSaveAs').checked = settings.saveAs;
  $('#setShowAudio').checked = settings.showAudio;
  $('#setSubfolder').value = settings.subfolder;

  fmt.onchange = async () => { settings = await saveSettings({ format: fmt.value }); };
  $('#setConcurrency').oninput = (e) => { $('#concurrencyOut').value = e.target.value; };
  $('#setConcurrency').onchange = async (e) => { settings = await saveSettings({ concurrency: Number(e.target.value) }); };
  $('#setSaveAs').onchange = async (e) => { settings = await saveSettings({ saveAs: e.target.checked }); };
  $('#setShowAudio').onchange = async (e) => { settings = await saveSettings({ showAudio: e.target.checked }); load(); };
  $('#setSubfolder').onchange = async (e) => {
    const clean = e.target.value.split(/[\\/]/).map((p) => sanitizeFilename(p, '')).filter(Boolean).join('/');
    e.target.value = clean;
    settings = await saveSettings({ subfolder: clean });
  };

  $('#settingsBtn').onclick = () => {
    const panel = $('#settings');
    panel.hidden = !panel.hidden;
    $('#settingsBtn').setAttribute('aria-expanded', String(!panel.hidden));
  };
}

// ——— Cartes ———

function loadingCard() {
  return h('article', { class: 'card loading' },
    h('div', { class: 'skel w1' }), h('div', { class: 'skel w2' }), h('div', { class: 'skel w3' }));
}

function urlTail(url) {
  try {
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return `${u.hostname.replace(/^www\./, '')} › ${name}`;
  } catch { return url; }
}

function renderError(card, item, title, err) {
  card.className = 'card';
  card.replaceChildren(
    h('div', { class: 'head' },
      h('div', { class: 'title' }, title),
      h('div', { class: 'src', title: item.url }, urlTail(item.url))),
    h('div', { class: 'problem err' }, `Analyse impossible : ${err.message || err}`),
  );
}

function renderModel(card, item, title, model) {
  card.className = 'card';
  const best = model.videos[0] || model.audios[0];
  const qualities = model.videos.length;

  const meta = h('div', { class: 'meta' },
    h('span', { class: 'chip' }, model.typeLabel),
    best?.height ? h('span', { class: 'chip accent' }, best.label) : null,
    model.live ? h('span', { class: 'chip warn' }, 'Direct') : null,
    model.duration ? h('span', { class: 'num' }, formatDuration(model.duration)) : null,
    qualities > 1 ? h('span', { class: 'dot' }) : null,
    qualities > 1 ? h('span', {}, `${qualities} qualités`) : null,
    model.audios.length > 1 ? h('span', { class: 'dot' }) : null,
    model.audios.length > 1 ? h('span', {}, `${model.audios.length} pistes audio`) : null,
  );

  const head = h('div', { class: 'head' },
    h('div', { class: 'title', title }, title),
    meta,
    h('div', { class: 'src', title: item.url }, urlTail(item.url)));

  if (model.protected) {
    card.replaceChildren(head, h('div', { class: 'problem err' },
      'Contenu protégé par DRM : le téléchargement n’est pas possible.'));
    return;
  }

  const qualitySel = h('select', { 'aria-label': 'Qualité vidéo' },
    model.videos.map((v) => h('option', { value: v.id }, [v.label, v.detail].filter(Boolean).join(' — '))));
  const audioSel = h('select', { 'aria-label': 'Piste audio' });
  const formatSel = h('select', { 'aria-label': 'Format' },
    model.formats.map((k) => h('option', { value: k }, `${FORMATS[k].label} · ${FORMATS[k].note}`)));
  formatSel.value = model.formats.includes(settings.format) ? settings.format : model.formats[0];

  const qualityRow = h('label', { class: 'field' }, h('span', {}, 'Qualité'), qualitySel);
  const audioRow = h('label', { class: 'field' }, h('span', {}, 'Audio'), audioSel);
  const formatRow = h('label', { class: 'field' }, h('span', {}, 'Format'), formatSel);
  const sizeEl = h('span', { class: 'size num' });
  const goBtn = h('button', { class: 'btn primary go' },
    icon(ICON_DOWNLOAD), h('span', { class: 'lbl' }, 'Télécharger'), sizeEl);

  function refresh() {
    const video = model.videos.find((v) => v.id === qualitySel.value) || model.videos[0];
    const tracks = audiosFor(model, video);
    const prev = audioSel.value;
    audioSel.replaceChildren(...tracks.map((a) => h('option', { value: a.id }, a.label)));
    if (tracks.some((a) => a.id === prev)) audioSel.value = prev;
    const audioFormat = FORMATS[formatSel.value].kind === 'audio';
    audioRow.hidden = tracks.length < 2;
    qualityRow.hidden = !model.videos.length || (audioFormat && tracks.length > 0);
    const sel = resolveSelection(model, { videoId: qualitySel.value, audioId: audioSel.value, format: formatSel.value });
    const size = selectionSize(model, sel);
    sizeEl.textContent = size ? `· ≈ ${formatBytes(size)}` : '';
  }
  qualitySel.onchange = refresh;
  audioSel.onchange = refresh;
  formatSel.onchange = refresh;
  refresh();

  goBtn.onclick = async () => {
    const format = formatSel.value;
    const sel = resolveSelection(model, { videoId: qualitySel.value, audioId: audioSel.value, format });
    const quality = FORMATS[format].kind === 'audio' ? (sel.audio?.label || 'audio') : (sel.video?.label || '');
    const tag = quality && !/unique/i.test(quality) ? ` [${quality.split(' · ')[0]}]` : '';
    const job = {
      id: uid(),
      createdAt: Date.now(),
      title,
      filename: sanitizeFilename(title) + tag,
      format,
      quality,
      kind: model.kind,
      pageUrl: tab.url,
      referer: item.referer || tab.url,
      duration: model.duration,
      sizeEst: selectionSize(model, sel),
      live: model.live,
      video: sel.video ? sel.video.src : null,
      audio: sel.audio ? sel.audio.src : null,
    };
    goBtn.disabled = true;
    try {
      await chrome.storage.session.set({ [`job:${job.id}`]: job });
      await openManager(false);
      card.classList.add('added');
      goBtn.querySelector('.lbl').textContent = 'Ajouté au gestionnaire';
      toast('Téléchargement lancé');
    } catch (e) {
      toast(`Erreur : ${e.message}`);
    } finally {
      setTimeout(() => {
        goBtn.disabled = false;
        card.classList.remove('added');
        goBtn.querySelector('.lbl').textContent = 'Télécharger';
      }, 1800);
    }
  };

  const extra = [];
  if (model.live) extra.push(h('div', { class: 'problem warn' }, 'Diffusion en direct : seule la portion actuellement disponible sera enregistrée.'));
  if (model.multiPeriod) extra.push(h('div', { class: 'problem warn' }, 'Plusieurs périodes (publicités ?) : seule la plus longue sera téléchargée.'));
  card.replaceChildren(head, ...extra, qualityRow, audioRow, formatRow, goBtn);
}

// ——— Chargement ———

async function load() {
  const { items = [] } = await chrome.runtime.sendMessage({ type: 'media:list', tabId: tab.id }) || {};
  const shown = items.filter((i) => settings.showAudio || i.kind !== 'audio');

  const count = $('#count');
  count.hidden = !shown.length;
  count.textContent = shown.length;

  if (!shown.length) {
    const wrap = h('div', { class: 'empty' }, icon(ICON_EMPTY));
    wrap.append(
      h('strong', {}, 'Aucune vidéo détectée'),
      h('div', {}, 'Lancez la lecture de la vidéo, puis rouvrez GrabFlux. Les plateformes protégées par DRM ne sont pas prises en charge.'),
    );
    listEl.replaceChildren(wrap);
    return;
  }

  const baseTitle = sanitizeFilename(tab.title || hostOf(tab.url), hostOf(tab.url));
  listEl.replaceChildren();
  shown.forEach((item, i) => {
    const title = shown.length > 1 ? `${baseTitle}${i ? ` (${i + 1})` : ''}` : baseTitle;
    const card = loadingCard();
    listEl.append(card);
    analyzeItem(item, tab.url)
      .then((model) => renderModel(card, item, title, model))
      .catch((err) => renderError(card, item, title, err));
  });
}

async function init() {
  settings = await getSettings();
  tab = await currentTab();
  setupSettings();
  $('#refreshBtn').onclick = load;
  $('#managerBtn').onclick = () => openManager(true);

  if (UNSUPPORTED_HOSTS.test(hostOf(tab?.url || ''))) {
    const n = $('#notice');
    n.hidden = false;
    n.textContent = 'YouTube n’est pas pris en charge : ses flux sont protégés et ce type de téléchargement est interdit par les règles du Chrome Web Store.';
  }
  if (!tab || !/^https?:/i.test(tab.url || '')) {
    listEl.replaceChildren(h('div', { class: 'empty' }, h('strong', {}, 'Page non compatible'), h('div', {}, 'Ouvrez une page web contenant une vidéo.')));
    return;
  }
  await load();
}

init();
