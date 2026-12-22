import { reviewWithOmega } from '../dist/src/omega.js';

const job = process.argv[2];
if (!/^[1-9]\d{0,5}$/.test(job ?? '')) throw new Error('Invalid review job ID');

let brief = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  brief += chunk;
  if (brief.length > 128_000) throw new Error('Review brief exceeds the input limit');
}
if (!brief.trim()) throw new Error('Review brief is empty');

const review = await reviewWithOmega(process.cwd(), 'shift-job-' + job,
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

