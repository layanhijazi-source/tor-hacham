/* Starts the backend service. On this computer it listens on 127.0.0.1 only. With PUBLIC_URL (the frontend's public
   address) it listens on Railway's private network and answers only for that address. Demo data only. */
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
  console.log(`השרת האחורי מאזין בפורט ${config.port}. האתר (frontend): ${config.origin}`);
});