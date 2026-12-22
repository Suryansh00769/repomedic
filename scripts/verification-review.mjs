import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { reviewWithOmega } from '../dist/src/omega.js';

const file = process.argv[2];
const job = process.argv[3];
const brief = await readFile(file, 'utf8');
const review = await reviewWithOmega(dirname(file), 'shift-job-' + job,
  process.env.OMEGA_PROVIDER ?? 'groq', process.env.OMEGA_MODEL ?? 'openai/gpt-oss-120b', brief);
let text = review;
try {
  const result = JSON.parse(review);
  if (typeof result.content === 'string') text = result.content;
} catch {
  // Older provider versions return plain text.
}
if (typeof text !== 'string' || !text.trim()) throw new Error('Omega returned no review text');
process.stdout.write(JSON.stringify(text));

