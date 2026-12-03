// Uncle Dan's paragraph for each fish of The Sportfish of Lostman's River, one MP3 per fish, in the book narrator's
// voice (Brian, ElevenLabs), for the QR pages /f/<id>/ (John, 2026-12-02: "Go on 11 labs. Use Dan's voice.").
//   OPENAI_KEY_FILE=<file with ELEVENLABS_API_KEY> TTS_ENGINE=elevenlabs node scripts/fish-voice.mjs [--dry] [id …]
// Writes public/audio/fish/<id>.mp3. A paragraph is recorded again only when its text has changed
// (public/audio/fish/lines.json keeps what each file says). Same method as scripts/wild-voice.mjs.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tts, key, ENGINE } from './narrate.mjs';

const root = resolve(import.meta.dirname, '..');
const dry = process.argv.includes('--dry');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const data = JSON.parse(readFileSync(resolve(root, 'data/guide-fish.json'), 'utf8'));
const dir = resolve(root, 'public/audio/fish');
mkdirSync(dir, { recursive: true });
const memo = join(dir, 'lines.json');
const said = existsSync(memo) ? JSON.parse(readFileSync(memo, 'utf8')) : {};
const lines = data.fish.map((f) => ({ id: f.id, text: f.dan })).filter((l) => !only.length || only.includes(l.id));
const todo = lines.filter((l) => said[l.id] !== l.text || !existsSync(join(dir, `${l.id}.mp3`)));
console.log(`${lines.length} paragraphs, ${todo.length} to record, ${todo.reduce((n, l) => n + l.text.length, 0)} characters`);
if (dry || !todo.length) process.exit(0);
if (ENGINE !== 'elevenlabs') {
  console.error('set TTS_ENGINE=elevenlabs');
  process.exit(1);
}
const apiKey = key();
let next = 0;
const worker = async () => {
  while (next < todo.length) {
    const l = todo[next++];
    const buf = await tts(apiKey, l.text, `fish-${l.id}`);
    writeFileSync(join(dir, `${l.id}.mp3`), buf);
    said[l.id] = l.text;
    writeFileSync(memo, JSON.stringify(said, null, 1));
    console.log(`  ${l.id} ok (${Math.round(buf.length / 1024)} KB)`);
  }
};
await Promise.all(Array.from({ length: 3 }, worker));
console.log('done');
