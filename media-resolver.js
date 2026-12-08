'use strict';

// Identifica URLs públicas de mídia HLS/MP4 ou vídeos VTurb embutidos em páginas.
// Fontes associadas abaixo vieram de requisições de rede fornecidas pelo usuário.
// Elas não concedem acesso privilegiado, não removem DRM e não ignoram permissões.
const EXPLICIT_PAGE_SOURCES = [
  {
    host: 'vslnapratica.com.br',
    pathPrefix: '/vsl-na-prat26/',
    base: 'https://cdn.converteai.net/0fa46e7a-b044-4698-8392-273142236bfd/6ae109b323bb1cf78a508978',
    quality: '720p'
  }
];

const VTURB_MEDIA = /https?:\/\/cdn\.converteai\.net\/([a-f0-9-]{36})\/([a-f0-9]{24})\/(?:video\/(\d+p)\/|poster\.jpg|main\.m3u8|video_1\.m3u8)/ig;
const MEDIA_URL = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/ig;

function unique(values) { return [...new Set(values.filter(Boolean))].slice(0, 20); }

function vturbCandidates(base, quality = '720p') {
  const b = base.replace(/\/$/, '');
  return unique([
    b + '/main.m3u8',
    b + '/video_1.m3u8',
    b + '/video/' + quality + '/main.m3u8',
    b + '/video/' + quality + '/index.m3u8',
    b + '/video/' + quality + '/playlist.m3u8',
    b + '/video/' + quality + '/master.m3u8'
  ]);
}
function directCandidates(link) {
  const u = new URL(link);
  const p = u.pathname;
  const m = p.match(/^\/([a-f0-9-]{36})\/([a-f0-9]{24})\/video\/(\d+p)\/segment_\d+\.ts$/i);
  if (u.hostname.toLowerCase() === 'cdn.converteai.net' && m) {
    const base = u.origin + '/' + m[1] + '/' + m[2];
    return vturbCandidates(base, m[3]);
  }
  if (/\.(?:mp4|m3u8)$/i.test(p)) return [link];
  return [];
}
function sourceForPage(link) {
  const u = new URL(link);
  return EXPLICIT_PAGE_SOURCES.find(x =>
    u.hostname.toLowerCase().replace(/^www\./, '') === x.host &&
    u.pathname.startsWith(x.pathPrefix));
}
function decodeInlineText(text) {
  return text.replace(/\\\//g, '/').replace(/&amp;/gi, '&').replace(/&#x2f;/gi, '/');
}

async function publicHtml(link, validator, maxRedirects = 3) {
  let url = link;
  for (let n = 0; n <= maxRedirects; n++) {
    await validator(url);
    const c = new AbortController();
    const timer = setTimeout(() => c.abort(), 12000);
    try {
      const response = await fetch(url, {
        redirect: 'manual', signal: c.signal,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; VSLStudio/1.1)', accept:'text/html,*/*;q=0.6' }
      });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        url = new URL(response.headers.get('location'), url).href;
        continue;
      }
      if (!response.ok) return '';
      if (!/(html|text)/i.test(response.headers.get('content-type') || '')) return '';
      const len = Number(response.headers.get('content-length') || 0);
      if (len > 1400000) return '';
      const reader = response.body.getReader();
      const chunks=[]; let bytes=0;
      try {
        while (bytes < 1400000) {
          const {done,value}=await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 1400000) break;
          chunks.push(value);
        }
      } finally { await reader.cancel().catch(()=>{}); }
      return Buffer.concat(chunks.map(v=>Buffer.from(v))).toString('utf8');
    } catch (_) {
      return '';
    } finally { clearTimeout(timer); }
  }
  return '';
}
async function discoverCandidates(link, referer, validator) {
  const direct = directCandidates(link);
  if (direct.length) return { urls: direct, identified: 'direct', referer };

  const u = new URL(link);
  const hint = sourceForPage(link);
  // Known media IDs were captured from the user's own network requests.
  // Skip fetching/parsing the webpage for these URLs, saving a full network round trip.
  let detected = hint ? vturbCandidates(hint.base, hint.quality) : [];
  const html = hint ? '' : await publicHtml(link, validator);
  if (html) {
    const normalized = decodeInlineText(html);
    for (const m of normalized.matchAll(VTURB_MEDIA)) {
      const base = 'https://cdn.converteai.net/' + m[1] + '/' + m[2];
      detected.push(...vturbCandidates(base, m[3] || '720p'));
    }
    for (const m of normalized.matchAll(MEDIA_URL)) {
      const candidate = m[0];
      try {
        if (new URL(candidate).protocol === 'https:') detected.push(candidate);
      } catch (_) {}
    }
  }

  // Para a VSL cujo ID foi comprovado em um curl enviado pelo usuário.
  // Use apenas se a própria página não expôs uma URL de mídia.
  if (!detected.length && hint) detected = vturbCandidates(hint.base, hint.quality);

  const checked = [];
  for (const candidate of unique(detected)) {
    try {
      await validator(candidate);
      checked.push(candidate);
    } catch (_) {}
  }
  return {
    urls: checked,
    identified: checked.length ? 'vturb-html-or-network' : 'unrecognized-page',
    referer: referer || (checked.length ? u.origin + '/' : '')
  };
}
module.exports = { directCandidates, discoverCandidates, sourceForPage, vturbCandidates };
