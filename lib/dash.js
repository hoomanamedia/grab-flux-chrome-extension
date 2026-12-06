// Parseur MPEG-DASH (ISO/IEC 23009-1) pour les MPD statiques (VOD).
// Gère SegmentTemplate ($Number$ / $Time$, SegmentTimeline), SegmentList et SegmentBase/BaseURL.
// Nécessite DOMParser : à utiliser depuis une page (popup, gestionnaire), pas depuis le service worker.

const kids = (el, name) => (el ? [...el.children].filter((c) => c.localName === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;

export function parseIsoDuration(str) {
  if (!str) return 0;
  const n = '(\\d+(?:\\.\\d+)?)';
  const re = new RegExp(`^P(?:${n}Y)?(?:${n}M)?(?:${n}D)?(?:T(?:${n}H)?(?:${n}M)?(?:${n}S)?)?$`);
  const m = str.trim().match(re);
  if (!m) return 0;
  const [, y, mo, d, h, mi, s] = m.map((v) => Number(v) || 0);
  return y * 31536000 + mo * 2592000 + d * 86400 + h * 3600 + mi * 60 + s;
}

function resolveBase(el, base) {
  const b = kid(el, 'BaseURL');
  return b && b.textContent.trim() ? new URL(b.textContent.trim(), base).href : base;
}

// Fusionne SegmentTemplate de Period → AdaptationSet → Representation (le plus profond l'emporte).
function mergedTemplate(levels) {
  let tpl = null;
  for (const el of levels) {
    const t = kid(el, 'SegmentTemplate');
    if (!t) continue;
    tpl = tpl || { attrs: {}, timeline: null };
    for (const a of t.attributes) tpl.attrs[a.name] = a.value;
    const tl = kid(t, 'SegmentTimeline');
    if (tl) tpl.timeline = kids(tl, 'S');
  }
  return tpl;
}

function fillTemplate(str, vars) {
  return str.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g, (m, name, width) => {
    if (m === '$$') return '$';
    let v = String(vars[name] ?? '');
    if (width) v = v.padStart(Number(width), '0');
    return v;
  });
}

function parseRange(str) {
  if (!str) return null;
  const [s, e] = str.split('-').map(Number);
  return { start: s, end: e };
}

function buildSegments(rep, levels, base, periodDuration) {
  const tplInfo = mergedTemplate(levels);
  if (tplInfo && tplInfo.attrs.media) {
    const a = tplInfo.attrs;
    const timescale = Number(a.timescale) || 1;
    const startNumber = a.startNumber != null ? Number(a.startNumber) : 1;
    const pto = Number(a.presentationTimeOffset) || 0;
    const vars = { RepresentationID: rep.id, Bandwidth: rep.bandwidth };
    const parts = [];
    if (a.initialization) {
      parts.push({ url: new URL(fillTemplate(a.initialization, vars), base).href, init: true });
    }
    if (tplInfo.timeline) {
      let t = 0;
      let n = startNumber;
      const S = tplInfo.timeline;
      for (let i = 0; i < S.length; i++) {
        const s = S[i];
        const d = Number(s.getAttribute('d'));
        if (s.hasAttribute('t')) t = Number(s.getAttribute('t'));
        let r = Number(s.getAttribute('r') || 0);
        if (r < 0) {
          const next = S[i + 1];
          const endT = next && next.hasAttribute('t')
            ? Number(next.getAttribute('t'))
            : pto + periodDuration * timescale;
          r = Math.max(0, Math.ceil((endT - t) / d) - 1);
        }
        for (let k = 0; k <= r; k++) {
          parts.push({
            url: new URL(fillTemplate(a.media, { ...vars, Number: n, Time: t }), base).href,
            duration: d / timescale,
          });
          t += d;
          n++;
        }
      }
    } else if (a.duration) {
      const segDur = Number(a.duration) / timescale;
      const count = periodDuration ? Math.ceil(periodDuration / segDur - 1e-6) : 0;
      for (let i = 0; i < count; i++) {
        parts.push({
          url: new URL(fillTemplate(a.media, { ...vars, Number: startNumber + i, Time: pto + i * Number(a.duration) }), base).href,
          duration: segDur,
        });
      }
    }
    return parts;
  }

  // SegmentList
  const listEl = [...levels].reverse().map((el) => kid(el, 'SegmentList')).find(Boolean);
  if (listEl) {
    const parts = [];
    const init = kid(listEl, 'Initialization');
    if (init) {
      parts.push({
        url: init.getAttribute('sourceURL') ? new URL(init.getAttribute('sourceURL'), base).href : base,
        range: parseRange(init.getAttribute('range')),
        init: true,
      });
    }
    for (const su of kids(listEl, 'SegmentURL')) {
      parts.push({
        url: su.getAttribute('media') ? new URL(su.getAttribute('media'), base).href : base,
        range: parseRange(su.getAttribute('mediaRange')),
      });
    }
    return parts;
  }

  // SegmentBase ou BaseURL seule : le média est un fichier unique.
  return [{ url: base }];
}

function isProtectedEl(el) {
  return kids(el, 'ContentProtection').some((cp) => {
    const scheme = (cp.getAttribute('schemeIdUri') || '').toLowerCase();
    return scheme.startsWith('urn:uuid:') || scheme.includes('mp4protection');
  });
}

function contentTypeOf(as, rep) {
  const mime = rep.getAttribute('mimeType') || as.getAttribute('mimeType') || '';
  const ct = as.getAttribute('contentType') || mime.split('/')[0];
  const codecs = rep.getAttribute('codecs') || as.getAttribute('codecs') || '';
  if (ct === 'video' || ct === 'audio' || ct === 'text' || ct === 'image') return ct;
  if (/stpp|wvtt/.test(codecs)) return 'text';
  if (/mp4a|opus|ac-3|ec-3|vorbis|flac/.test(codecs)) return 'audio';
  return 'video';
}

export function parseMpd(xmlText, mpdUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Manifeste DASH illisible.');
  const mpd = doc.documentElement;
  if (mpd.localName !== 'MPD') throw new Error('Ce fichier n’est pas un manifeste DASH.');

  const live = (mpd.getAttribute('type') || 'static') === 'dynamic';
  const total = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration'));
  const mpdBase = resolveBase(mpd, mpdUrl);

  const periods = kids(mpd, 'Period').map((p, i, all) => {
    const start = parseIsoDuration(p.getAttribute('start'));
    let dur = parseIsoDuration(p.getAttribute('duration'));
    if (!dur) {
      const nextStart = all[i + 1] ? parseIsoDuration(all[i + 1].getAttribute('start')) : 0;
      dur = nextStart ? nextStart - start : Math.max(0, total - start);
    }
    return { el: p, duration: dur };
  });
  if (!periods.length) throw new Error('Manifeste DASH sans période.');
  // Plusieurs périodes = souvent des pubs insérées : on garde la plus longue (le programme).
  const period = periods.reduce((a, b) => (b.duration > a.duration ? b : a));
  const periodBase = resolveBase(period.el, mpdBase);

  let isProtected = false;
  const videos = [];
  const audios = [];

  for (const as of kids(period.el, 'AdaptationSet')) {
    const asBase = resolveBase(as, periodBase);
    if (isProtectedEl(as)) isProtected = true;
    const lang = as.getAttribute('lang') || '';
    const role = kid(as, 'Role')?.getAttribute('value') || '';
    const asLabel = kid(as, 'Label')?.textContent?.trim() || as.getAttribute('label') || '';
    for (const rep of kids(as, 'Representation')) {
      const type = contentTypeOf(as, rep);
      if (type !== 'video' && type !== 'audio') continue;
      if (isProtectedEl(rep)) isProtected = true;
      const repBase = resolveBase(rep, asBase);
      const attr = (n) => rep.getAttribute(n) || as.getAttribute(n) || '';
      const fr = attr('frameRate');
      const fps = fr.includes('/') ? Number(fr.split('/')[0]) / Number(fr.split('/')[1]) : Number(fr) || 0;
      const chan = kid(rep, 'AudioChannelConfiguration') || kid(as, 'AudioChannelConfiguration');
      const info = {
        id: rep.getAttribute('id') || '',
        bandwidth: Number(rep.getAttribute('bandwidth')) || 0,
        width: Number(attr('width')) || 0,
        height: Number(attr('height')) || 0,
        fps,
        codecs: attr('codecs'),
        mimeType: attr('mimeType'),
        lang,
        role,
        label: asLabel,
        channels: chan ? chan.getAttribute('value') : '',
      };
      info.parts = buildSegments(info, [period.el, as, rep], repBase, period.duration);
      (type === 'video' ? videos : audios).push(info);
    }
  }

  return {
    type: 'dash',
    live,
    duration: period.duration || total,
    protected: isProtected,
    multiPeriod: periods.length > 1,
    videos,
    audios,
  };
}

export function dashRawExt(rep, role) {
  const mime = rep.mimeType || '';
  if (mime.includes('webm')) return 'webm';
  return role === 'audio' ? 'm4a' : 'mp4';
}
