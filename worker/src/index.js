/**
 * OrangeSort Cloudflare Worker
 *
 * POST /classify        { r, g, b }           → { grade, hue, r, g, b }
 * POST /classify-image  { r, g, b }           → { grade, hue, r, g, b }
 *   (color extraction happens on the client; worker receives pre-extracted RGB)
 * GET  /stats           → { total, unripe, half_ripe, ripe, requests }
 * GET  /health          → { ok: true }
 */

const counters = { total: 0, unripe: 0, half_ripe: 0, ripe: 0, requests: 0 };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

function rgbToHue(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (delta < 0.001) return -1;
  let hue;
  if (max === rn)      hue = ((gn - bn) / delta) % 6;
  else if (max === gn) hue = (bn - rn) / delta + 2;
  else                 hue = (rn - gn) / delta + 4;
  hue *= 60;
  if (hue < 0) hue += 360;
  return hue;
}

function classify(r, g, b) {
  const hue = rgbToHue(r, g, b);
  let grade;
  if (hue < 0)                      grade = 'ripe';
  else if (hue >= 80 && hue <= 150) grade = 'unripe';
  else if (hue >= 40 && hue < 80)   grade = 'half_ripe';
  else if (hue >= 10 && hue < 40)   grade = 'ripe';
  else if (hue < 10 || hue > 300)   grade = 'ripe';
  else                               grade = 'unripe';
  return { grade, hue: Math.round(hue * 10) / 10, r, g, b };
}

function parseRGB(body) {
  const r = Number(body.r), g = Number(body.g), b = Number(body.b);
  if ([r, g, b].some(v => isNaN(v) || v < 0 || v > 255)) return null;
  return { r, g, b };
}

export default {
  async fetch(request) {
    const url  = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (path === '/health') {
      return json({ ok: true });
    }

    if (path === '/stats' && request.method === 'GET') {
      return json({ ...counters });
    }

    // Both /classify and /classify-image accept { r, g, b }
    if ((path === '/classify' || path === '/classify-image') && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

      const rgb = parseRGB(body);
      if (!rgb) return json({ error: 'r, g, b must be integers 0–255' }, 400);

      const result = classify(rgb.r, rgb.g, rgb.b);
      counters.total++;
      counters.requests++;
      counters[result.grade]++;
      return json(result);
    }

    return json({ error: 'Not found' }, 404);
  },
};
