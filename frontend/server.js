/* Starts the frontend service. Locally it listens on 127.0.0.1 only; on Railway it listens on its public address. */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createFrontend, readFrontendConfig } from './web.js';

try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch { /* optional locally */ }
let config;
try { config = readFrontendConfig(process.env); }
catch (e) { console.error(e.message); process.exit(1); }

const server = http.createServer(createFrontend(config));
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `פורט ${config.port} תפוס. אולי השרת כבר פועל בחלון אחר.` : e.message);
  process.exit(1);
});
server.listen(config.port, config.listenOn, () => {
  console.log(`האפליקציה: ${config.origin}`);
  console.log(config.backendUrl ? `בקשות /api עוברות אל ${config.backendUrl}` : 'בלי BACKEND_URL: הדגמה בדפדפן בלבד, בלי מסד נתונים.');
});
