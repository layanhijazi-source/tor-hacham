/* Starts the demo server. On this computer it listens on 127.0.0.1 only. With a public address
   (PUBLIC_URL, or the one Railway sets) it accepts outside requests, for that address only. Demo data only. */
import http from 'node:http';
import { createApp } from './app.js';
import { loadConfig, connect, assertBranch } from './config.js';

const config = loadConfig();
const db = connect(config.dbUrl);

const server = http.createServer(createApp({ ...config, db }));
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `פורט ${config.port} תפוס. אולי השרת כבר פועל בחלון אחר.` : e.message);
  process.exit(1);
});

try { await assertBranch(db, config.branch); }
catch (e) { console.error('השרת לא הופעל:', e.code || '', e.message); process.exit(1); }
server.listen(config.port, config.listenOn, () => {
  console.log('החיבור ל-Neon תקין, והוא לענף שהוגדר.');
  console.log(`האפליקציה: ${config.origin}`);
});