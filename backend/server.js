/* Starts the API. On this computer it listens on 127.0.0.1 only. When hosted (PUBLIC_URL is set) it answers only
   the frontend, over the private network. Demo data only. */
import http from 'node:http';
import { createApp } from './app.js';
import { loadConfig, connect, assertBranch } from './config.js';

const config = loadConfig();
const db = connect(config.dbUrl);

const server = http.createServer(createApp({ ...config, db }));
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `פורט ${config.port} תפוס. אולי ה-backend כבר פועל בחלון אחר.` : e.message);
  process.exit(1);
});

try { await assertBranch(db, config.branch); }
catch (e) { console.error('השרת לא הופעל:', e.code || '', e.message); process.exit(1); }
server.listen(config.port, config.listenOn, () => {
  console.log('החיבור ל-Neon תקין, והוא לענף שהוגדר.');
  console.log(`ה-backend פועל. האפליקציה נפתחת דרך frontend: ${config.origin}`);
});