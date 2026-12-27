import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp } from './server/app.ts';
import { config } from './server/config.ts';
import { dispatchWorker } from './server/queue.ts';
import { realtime } from './server/realtime.ts';
import { simulator } from './server/simulatorEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function bootstrap() {
  const app = createApp();

  // Start background subsystems
  realtime.start();
  dispatchWorker.start();
  simulator.seedInitialDemoScene();

  if (!config.isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, '..', 'dist');
    const fallbackDist = path.resolve(process.cwd(), 'dist');
    const staticRoot = distDir.includes('dist-server') ? distDir : fallbackDist;
    app.use(express.static(staticRoot));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path === '/docs' || req.path === '/openapi.json') {
        next();
        return;
      }
      res.sendFile(path.join(staticRoot, 'index.html'));
    });
  }

  const server = http.createServer(app);
  server.listen(config.port, '0.0.0.0', () => {
    console.log(
      `Tomato Live server listening on http://0.0.0.0:${config.port} (evalHooks=${config.enableEvalHooks})`
    );
  });

  const shutdown = () => {
    simulator.stop();
    dispatchWorker.stop();
    realtime.stop();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start Tomato Live server:', err);
  process.exit(1);
});
