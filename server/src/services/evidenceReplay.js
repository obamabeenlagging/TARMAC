import { decodeCapture } from './imageAnalysis.js';
import { requireThat } from '../utils/http.js';

// Compare aligned image content, not a hash of GPS metadata or the changing
// timestamp footer. The top 3/4 excludes the citizen camera watermark strip.
const columns = 32, rows = 24;
export function fingerprint({ bitmap, hash }) {
  const { width, height, data } = bitmap;
  const grid = Buffer.alloc(columns * rows);
  const limit = Math.floor(height * 0.75);
  for (let y = 0; y < rows; y++) {
    const top = Math.floor(y * limit / rows), bottom = Math.floor((y + 1) * limit / rows);
    for (let x = 0; x < columns; x++) {
      const left = Math.floor(x * width / columns), right = Math.floor((x + 1) * width / columns);
      let sum = 0;
      for (let j = top; j < bottom; j++) {
        for (let i = left; i < right; i++) {
          const pos = 4 * (j * width + i);
          sum += data[pos] * 299 + data[pos + 1] * 587 + data[pos + 2] * 114;
        }
      }
      grid[y * columns + x] = Math.round(sum / (1000 * (bottom - top) * (right - left)));
    }
  }
  const brightness = Math.round(grid.reduce((sum, value) => sum + value, 0) / grid.length);
  return { sha256: hash, luminance: grid.toString('base64'), brightness };
}

function decodeGrid(value) {
  const grid = Buffer.from(value, 'base64');
  requireThat(grid.length === columns * rows, 503, 'Cannot verify evidence history');
  return grid;
}

export async function requireFresh(tx, candidate) {
  const pixels = decodeGrid(candidate.luminance);
  const reject = 'This photo matches earlier evidence. Take a new photo of the repaired road.';
  // A difference in mean brightness cannot exceed the RMS pixel difference.
  // Narrow the database search without dropping any qualifying matches.
  for (const prior of await tx.evidenceCandidates(candidate.sha256, candidate.brightness, 4)) {
    requireThat(prior.sha256 !== candidate.sha256, 422, reject);
    const reference = decodeGrid(prior.luminance);
    // RMS luminance difference <= 4 on a 0-255 scale tolerates JPEG noise.
    const threshold = pixels.length * 4 ** 2;
    let sum = 0;
    for (let i = 0; i < pixels.length && sum <= threshold; i++) {
      sum += (pixels[i] - reference[i]) ** 2;
    }
    requireThat(sum > threshold, 422, reject);
  }
}

export async function remember(tx, source_id, slot, print) {
  await tx.insert('evidence_fingerprints', { source_id, slot, ...print });
}

// Existing installations may have uploaded evidence before fingerprints
// were recorded. Read private objects outside the workflow lock in batches.
export async function indexLegacyEvidence(store, storage) {
  for (;;) {
    const batch = await store.transaction(tx => tx.unindexedEvidence());
    if (!batch.length) return;
    const entries = [];
    for (const { source_id, slot, ref } of batch) {
      const image_data_url = await storage.read(ref);
      const image = await decodeCapture({ image_data_url }, 'Archived evidence');
      entries.push({ source_id, slot, print: fingerprint(image) });
    }
    await store.transaction(async tx => {
      await tx.lockWorkflow();
      for (const { source_id, slot, print } of entries) {
        if (!(await tx.list('evidence_fingerprints', { source_id, slot })).length) {
          await remember(tx, source_id, slot, print);
        }
      }
    });
  }
}
