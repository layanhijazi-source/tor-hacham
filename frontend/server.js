/* Starts the public part. On this computer it listens on 127.0.0.1 only; with a public address it accepts outside requests. */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createFrontend } from './app.js';
import { readConfig, ConfigError } from './config.js';

try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch { /* optional: every local setting has a default */ }
let config;
try { config = readConfig(process.env); }
catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exit(1);
}

const server = http.createServer(createFrontend(config));
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `פורט ${config.port} תפוס. אולי האתר כבר פועל בחלון אחר, או שב-backend/.env מוגדר PORT=${config.port}.` : e.message);
  process.exit(1);
});
server.listen(config.port, config.listenOn, () => console.log(`האפליקציה: ${config.origin}`));
