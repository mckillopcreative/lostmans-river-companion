// Web copies of the fish book's plates for the QR pages: public/guide/<id>.webp, 900 x 600, from the book build's
// paper-matched plates (private/fish-book/out/img/<id>-plate.png; run build-book.mjs first).
//   node scripts/guide-art.mjs
import sharp from 'sharp';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const guide = JSON.parse(readFileSync(resolve(root, 'data/guide-fish.json'), 'utf8'));
const out = resolve(root, 'public/guide');
mkdirSync(out, { recursive: true });
let n = 0;
for (const f of guide.fish) {
  const src = resolve(root, 'private/fish-book/out/img', `${f.id}-plate.png`);
  if (!existsSync(src)) { console.log('missing', f.id); continue; }
  await sharp(src).resize(900, 600, { fit: 'contain', background: '#fdf2df' }).flatten({ background: '#fdf2df' }).webp({ quality: 80 }).toFile(resolve(out, `${f.id}.webp`));
  n++;
}
console.log(n, 'plates ->', out);
