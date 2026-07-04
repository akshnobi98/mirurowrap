import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer';
import { ProxyAgent, setGlobalDispatcher } from 'undici';

const gunzipAsync = promisify(gunzip);

const MIRURO_PIPE_URL = 'https://www.miruro.to/api/secure/pipe';

// Your server's outbound IP is blocked by miruro's Cloudflare WAF (confirmed:
// works from a home connection, fails from the host), so all requests are
// routed through this proxy by default. Override by setting MIRURO_PROXY_URL
// in the environment, e.g. MIRURO_PROXY_URL=http://user:pass@proxy-host:port
//
// NOTE: Node's global fetch() does not reliably honor a per-call `dispatcher`
// option on Node 18/20 (nodejs/undici#3509) - it can silently bypass the
// proxy. setGlobalDispatcher() is the reliable way to route ALL fetch calls
// in this process through the proxy. This does mean every fetch() call
// anywhere in the app (e.g. AniList requests in anilist.js) also goes
// through this proxy, not just the miruro ones.
const DEFAULT_MIRURO_PROXY_URL = 'http://cogrwgyu:6grxj50t0j5v@31.59.20.176:6754';
const proxyAgent = new ProxyAgent(process.env.MIRURO_PROXY_URL || DEFAULT_MIRURO_PROXY_URL);
setGlobalDispatcher(proxyAgent);

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'Referer': 'https://www.miruro.to/',
};

const PROVIDER_STREAM_TYPES = {
  kiwi: 'mixed',
  pahe: 'embed',
  zoro: 'hls',
  arc: 'hls',
  jet: 'hls',
  telli: 'hls',
  dune: 'hls',
  ally: 'mp4',
  bee: 'mixed',
  hop: 'hls',
  ANIMEKAI: 'hls',
  KUUDERE: 'hls',
  SENSHI: 'hls',
  ANIMEGG: 'hls',
  CRUNCHYROLL: 'hls',
  UNIQUESTREAM: 'embed',
};

export function getProviderStreamType(name) {
  return PROVIDER_STREAM_TYPES[name] || 'unknown';
}

export function translateId(encodedId) {
  try {
    let decoded = Buffer.from(encodedId, 'base64url').toString();
    if (decoded.includes(':')) return decoded;
    return encodedId;
  } catch (_) {
    return encodedId;
  }
}

export function deepTranslate(obj) {
  if (Array.isArray(obj)) {
    for (let item of obj) {
      if (item && typeof item === 'object') deepTranslate(item);
    }
  } else if (obj && typeof obj === 'object') {
    for (let key in obj) {
      let val = obj[key];
      if (key === 'id' && typeof val === 'string') {
        obj[key] = translateId(val);
      } else if (val && typeof val === 'object') {
        deepTranslate(val);
      }
    }
  }
}

function findCategory(episodesObj, targetList) {
  for (let cat in episodesObj) {
    if (episodesObj[cat] === targetList) return cat;
  }
  return 'sub';
}

export function injectSourceSlugs(data, anilistId) {
  let providers = data.providers || {};
  for (let name in providers) {
    let pd = providers[name];
    if (!pd || typeof pd !== 'object') continue;
    pd.streamType = getProviderStreamType(name);
    let eps = pd.episodes;
    if (!eps || typeof eps !== 'object') {
      if (Array.isArray(eps)) {
        pd.episodes = { sub: eps };
        eps = pd.episodes;
      } else {
        continue;
      }
    }
    for (let cat in eps) {
      let list = eps[cat];
      if (!Array.isArray(list)) continue;
      for (let ep of list) {
        if (!ep || typeof ep !== 'object') continue;
        if ('id' in ep && 'number' in ep) {
          let origId = ep.id;
          let prefix = origId.includes(':') ? origId.split(':')[0] : origId;
          ep.id = 'watch/' + name + '/' + anilistId + '/' + cat + '/' + prefix + '-' + ep.number;
        }
      }
    }
  }
  return data;
}

export function encodePipeRequest(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export async function decodePipeResponse(encodedStr) {
  try {
    let compressed = Buffer.from(encodedStr, 'base64url');
    let decompressed = await gunzipAsync(compressed);
    return JSON.parse(decompressed.toString('utf-8'));
  } catch (_) {
    throw new Error('Failed to decode pipe response');
  }
}

function isCloudflareChallenge(res, errText) {
  // Cloudflare always stamps these headers, even on the newer
  // non-interactive JS challenge pages that don't contain the words
  // "Cloudflare" or "Attention Required" in the body.
  let server = res.headers.get('server') || '';
  if (/cloudflare/i.test(server)) return true;
  if (res.headers.get('cf-mitigated')) return true;
  if (res.headers.get('cf-ray') && (res.status === 403 || res.status === 503)) return true;
  // Fallback: broader body-text sniff for challenge markup.
  return /Cloudflare|Attention Required|Just a moment|__CF\$cv\$params|challenge-platform|cf-chl/i.test(errText);
}

export async function fetchRawEpisodes(anilistId) {
  let payload = {
    path: 'episodes',
    method: 'GET',
    query: { anilistId },
    body: null,
    version: '0.1.0',
  };
  let encoded = encodePipeRequest(payload);
  let res = await fetch(MIRURO_PIPE_URL + '?e=' + encoded, { headers: HEADERS, dispatcher: proxyAgent });
  if (!res.ok) {
    let errText = await res.text().catch(() => '<no body>');
    // If Cloudflare blocked, try browser fallback
    if ((res.status === 403 || res.status === 503) && isCloudflareChallenge(res, errText)) {
      let browserText = await fetchViaBrowser(MIRURO_PIPE_URL + '?e=' + encoded).catch(() => null);
      if (browserText && !/^<(!doctype|html)/i.test(browserText.trim())) {
        let data = await decodePipeResponse(browserText.trim());
        deepTranslate(data);
        return data;
      }
    }
    throw new Error('Pipe request failed: ' + res.status + ' ' + errText);
  }
  let text = await res.text();
  let data = await decodePipeResponse(text.trim());
  deepTranslate(data);
  return data;
}

export async function fetchPipeSources(episodeId, provider, anilistId, category) {
  let encId = Buffer.from(episodeId).toString('base64url');
  let payload = {
    path: 'sources',
    method: 'GET',
    query: { episodeId: encId, provider, category, anilistId },
    body: null,
    version: '0.1.0',
  };
  let encoded = encodePipeRequest(payload);
  let res = await fetch(MIRURO_PIPE_URL + '?e=' + encoded, { headers: HEADERS, dispatcher: proxyAgent });
  if (!res.ok) {
    let errText = await res.text().catch(() => '<no body>');
    if ((res.status === 403 || res.status === 503) && isCloudflareChallenge(res, errText)) {
      let browserText = await fetchViaBrowser(MIRURO_PIPE_URL + '?e=' + encoded).catch(() => null);
      if (browserText && !/^<(!doctype|html)/i.test(browserText.trim())) {
        return await decodePipeResponse(browserText.trim());
      }
    }
    throw new Error('Pipe request failed: ' + res.status + ' ' + errText);
  }
  let text = await res.text();
  return await decodePipeResponse(text.trim());
}

function parseProxyForChrome(proxyUrl) {
  if (!proxyUrl) return null;
  let u = new URL(proxyUrl);
  return {
    server: `${u.protocol}//${u.host}`,
    username: decodeURIComponent(u.username || ''),
    password: decodeURIComponent(u.password || ''),
  };
}

async function fetchViaBrowser(url) {
  let browser = null;
  try {
    let proxy = parseProxyForChrome(process.env.MIRURO_PROXY_URL || DEFAULT_MIRURO_PROXY_URL);
    let launchArgs = ['--no-sandbox', '--disable-setuid-sandbox'];
    if (proxy) launchArgs.push('--proxy-server=' + proxy.server);
    browser = await puppeteer.launch({ headless: true, args: launchArgs });
    const page = await browser.newPage();
    if (proxy && (proxy.username || proxy.password)) {
      await page.authenticate({ username: proxy.username, password: proxy.password });
    }
    await page.setUserAgent(HEADERS['User-Agent']);
    await page.setExtraHTTPHeaders({ Referer: HEADERS.Referer });
    // Visit homepage to satisfy Cloudflare challenge
    await page.goto('https://www.miruro.to/', { waitUntil: 'networkidle2', timeout: 20000 }).catch(() => {});
    // Perform fetch in page context
    const result = await page.evaluate(async (u, h) => {
      try {
        const r = await fetch(u, { headers: h, credentials: 'include' });
        const t = await r.text();
        return t;
      } catch (e) {
        return null;
      }
    }, url, HEADERS);
    await page.close();
    return result;
  } catch (e) {
    return null;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
