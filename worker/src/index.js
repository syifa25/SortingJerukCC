/**
 * OrangeSort Cloudflare Worker
 * POST /classify      { r, g, b }  → { grade, hue, r, g, b }
 * POST /classify-image { image: "<base64 PNG/JPG>" } → { grade, hue, r, g, b }
 * GET  /stats         → { total, unripe, half_ripe, ripe, requests }
 * GET  /health        → { ok: true }
 */

// In-memory counters (reset on cold start, fine for demo)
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

/** Convert RGB (0-255) to HSV hue (0-360). Returns -1 for achromatic. */
function rgbToHue(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (delta < 0.001) return -1;
  let hue;
  if (max === rn)      hue = ((gn - bn) / delta) % 6;
  else if (max === gn) hue = (bn - rn) / delta + 2;
  else                 hue = (rn - gn) / delta + 4;
  hue = hue * 60;
  if (hue < 0) hue += 360;
  return hue;
}

/**
 * Classify ripeness from RGB using hue thresholds.
 * Returns { grade, hue, r, g, b }
 *
 * Hue ranges (approximate):
 *   Green  80–150° → unripe
 *   Yellow 40–79°  → half_ripe
 *   Orange 10–39°  → ripe
 *   Anything else  → closest by hue distance
 */
function classify(r, g, b) {
  const hue = rgbToHue(r, g, b);
  let grade;

  if (hue < 0) {
    // Achromatic – grey/brown → treat as ripe/overripe
    grade = 'ripe';
  } else if (hue >= 80 && hue <= 150) {
    grade = 'unripe';
  } else if (hue >= 40 && hue < 80) {
    grade = 'half_ripe';
  } else if (hue >= 10 && hue < 40) {
    grade = 'ripe';
  } else if (hue < 10 || hue > 300) {
    // Red/brown end → overripe, map to ripe bin
    grade = 'ripe';
  } else {
    // 150–300 (cyan/blue/purple) shouldn't appear for oranges; call unripe
    grade = 'unripe';
  }

  return { grade, hue: Math.round(hue * 10) / 10, r, g, b };
}

/**
 * Extract dominant color from a base64-encoded image.
 * Samples every Nth pixel in the center 50% crop, averages RGB,
 * skips near-white/near-black background pixels.
 *
 * Uses the OffscreenCanvas API available in Cloudflare Workers runtime.
 */
async function extractDominantColor(base64) {
  // Decode base64 → Uint8Array
  const binary = atob(base64.replace(/^data:[^;]+;base64,/, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const blob = new Blob([bytes], { type: 'image/jpeg' });
  const imageBitmap = await createImageBitmap(blob);

  const W = imageBitmap.width, H = imageBitmap.height;
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imageBitmap, 0, 0);

  // Sample center 60% of the image
  const x0 = Math.floor(W * 0.2), x1 = Math.floor(W * 0.8);
  const y0 = Math.floor(H * 0.2), y1 = Math.floor(H * 0.8);
  const imageData = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
  const data = imageData.data;

  let sumR = 0, sumG = 0, sumB = 0, count = 0;
  const step = 4 * 4; // sample every 4th pixel (stride = 4 channels)
  for (let i = 0; i < data.length; i += step) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    // Skip near-white (background) and near-black pixels
    const brightness = (r + g + b) / 3;
    if (brightness > 240 || brightness < 20) continue;
    // Skip highly unsaturated (grey) pixels
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max - min < 30) continue;
    sumR += r; sumG += g; sumB += b; count++;
  }

  if (count === 0) {
    // Fallback: average all non-white pixels
    for (let i = 0; i < data.length; i += 4) {
      sumR += data[i]; sumG += data[i + 1]; sumB += data[i + 2]; count++;
    }
  }

  return {
    r: Math.round(sumR / count),
    g: Math.round(sumG / count),
    b: Math.round(sumB / count),
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // Health
    if (path === '/health') {
      return json({ ok: true });
    }

    // Stats
    if (path === '/stats' && request.method === 'GET') {
      return json({ ...counters });
    }

    // Classify RGB
    if (path === '/classify' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

      const r = Number(body.r), g = Number(body.g), b = Number(body.b);
      if ([r, g, b].some(v => isNaN(v) || v < 0 || v > 255)) {
        return json({ error: 'r, g, b must be integers 0–255' }, 400);
      }

      const result = classify(r, g, b);
      counters.total++;
      counters.requests++;
      counters[result.grade]++;
      return json(result);
    }

    // Classify Image
    if (path === '/classify-image' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

      if (!body.image || typeof body.image !== 'string') {
        return json({ error: 'image field required (base64 string)' }, 400);
      }

      let dominant;
      try {
        dominant = await extractDominantColor(body.image);
      } catch (err) {
        return json({ error: 'Image processing failed: ' + err.message }, 422);
      }

      const result = classify(dominant.r, dominant.g, dominant.b);
      counters.total++;
      counters.requests++;
      counters[result.grade]++;
      return json({ ...result, extracted_r: dominant.r, extracted_g: dominant.g, extracted_b: dominant.b });
    }

    return json({ error: 'Not found' }, 404);
  },
};
