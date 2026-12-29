const INVIDIOUS = 'https://yt.chocolatemoo53.com';
const COMPANION = ['yt-comp1', 'yt-comp2', 'yt-comp3', 'yt-comp4', 'yt-comp5', 'yt-comp6']
  .map((h) => `https://${h}.chocolatemoo53.com/companion/latest_version`);
const AUDIO_ITAGS = ['140', '251', '139', '250']; // mp4a 128k, opus 128k, mp4a 48k, opus 48k

const UA = {};

export async function searchYoutube(query, limit = 8) {
  const url = `${INVIDIOUS}/api/v1/search?q=${encodeURIComponent(query)}&type=video`;
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error('YouTube search failed (' + res.status + ')');
  const json = await res.json();
  const out = [];
  const seen = new Set();
  for (const v of json || []) {
    if (v.type !== 'video' || !v.videoId || seen.has(v.videoId)) continue;
    seen.add(v.videoId);
    out.push({
      id: v.videoId,
      title: v.title,
      author: v.author,
      seconds: v.lengthSeconds || 0,
      views: v.viewCount || 0,
      thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

let workingBase = null;

export async function fetchAudio(videoId, onProgress) {
  const bases = workingBase ? [workingBase, ...COMPANION.filter((b) => b !== workingBase)] : COMPANION;
  let lastErr = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180000);
  try {
    for (const itag of AUDIO_ITAGS) {
      for (const base of bases) {
        try {
          const url = `${base}?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`;
          const res = await fetch(url, { signal: controller.signal, headers: UA });
          if (!res.ok) { lastErr = new Error('audio ' + res.status); continue; }
          workingBase = base;
          const type = res.headers.get('content-type') || (itag.startsWith('14') ? 'audio/mp4' : 'audio/webm');
          const len = Number(res.headers.get('content-length')) || 0;
          if (!res.body) {
            return { buffer: await res.arrayBuffer(), type };
          }
          const reader = res.body.getReader();
          const chunks = [];
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.length;
            if (onProgress && len) onProgress(received / len);
          }
          const out = new Uint8Array(received);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          return { buffer: out.buffer, type };
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          lastErr = e;
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
  throw lastErr || new Error('could not download audio for this video');
}

export const YT_HINTS = {
  invidious: INVIDIOUS,
};
