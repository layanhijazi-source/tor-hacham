/* Creates a Neon Auth account with a password on the configured branch. It gets no permissions:
   the owner role is given afterwards in the Neon console ("Make admin"). Run: npm run create-user */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { loadConfig, connect, assertBranch } from './config.js';

const { dbUrl, branch, authUrl, origin } = loadConfig();
try { await assertBranch(connect(dbUrl), branch); }
catch (e) { console.error(e.message); process.exit(1); }
let hidden = false;
const output = new Writable({ write(chunk, enc, done) { if (!hidden) process.stdout.write(chunk, enc); done(); } });
const rl = createInterface({ input: process.stdin, output, terminal: true });
const ask = (q, secret) => new Promise(resolve => {
  rl.question(q, a => { if (secret) { hidden = false; process.stdout.write('\n'); } resolve(a); });
  hidden = !!secret;
});

console.log(`חשבון חדש בענף ${branch}. הסיסמה לא מוצגת בזמן ההקלדה.`);
const name = (await ask('Name: ')).trim();
const email = (await ask('Email: ')).trim();
const password = await ask('Password (8+): ', true);
const again = await ask('Password again: ', true);
rl.close();

if (!name || !email || password.length < 8) { console.error('צריך שם, אימייל וסיסמה של 8 תווים לפחות.'); process.exit(1); }
if (password !== again) { console.error('הסיסמאות לא זהות. החשבון לא נוצר.'); process.exit(1); }

const r = await fetch(authUrl + '/sign-up/email', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: origin },
  body: JSON.stringify({ name, email, password }),
  signal: AbortSignal.timeout(15000),
});
const body = await r.json().catch(() => ({}));
if (!r.ok) { console.error('החשבון לא נוצר:', body.code || r.status, body.message || ''); process.exit(1); }
console.log(`החשבון ${email} נוצר. עכשיו צריך לתת לו הרשאת מנהלת ב-Neon (Make admin).`);
