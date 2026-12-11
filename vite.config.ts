import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

function apaibayStandaloneApiGuard(): Plugin {
  const backendPort = Number(process.env.API_PORT || process.env.DEFAULT_APP_PORT || 3000);
  const backendOrigin = `http://127.0.0.1:${backendPort}`;

  const attachStandaloneApiMiddleware = (
    middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void },
    serverPort?: number
  ) => {
    middlewares.use(async (req, res, next) => {
      const urlPath = (req.url || '').split('?')[0];
      if (urlPath !== '/api' && !urlPath.startsWith('/api/')) {
        next();
        return;
      }

      if (serverPort && serverPort !== backendPort) {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const forwardHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(req.headers || {})) {
            if (!v || k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') continue;
            forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
          }

          const upstream = await fetch(`${backendOrigin}${req.url}`, {
            method: req.method,
            headers: forwardHeaders,
            body: body && req.method !== 'GET' && req.method !== 'HEAD' ? body : undefined,
          });
          res.statusCode = upstream.status;
          upstream.headers.forEach((value, key) => {
            if (key.toLowerCase() !== 'transfer-encoding' && key.toLowerCase() !== 'content-encoding') {
              res.setHeader(key, value);
            }
          });
          const payload = Buffer.from(await upstream.arrayBuffer());
          res.end(payload);
          return;
        } catch {
          // Fall through to structured JSON 503 instead of SPA index.html
        }
      }

      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          success: false,
          error: {
            code: 'BACKEND_UNAVAILABLE',
            message:
              'Apaibay commerce API backend is unavailable. Start the Express server via `npm run dev` or `npm start`.',
          },
        })
      );
    });
  };

  return {
    name: 'apaibay-standalone-api-guard',
    configureServer(server) {
      if (server.config.server.middlewareMode) {
        return;
      }
      attachStandaloneApiMiddleware(server.middlewares, server.config.server.port);
    },
    configurePreviewServer(server) {
      attachStandaloneApiMiddleware(server.middlewares, server.config.preview?.port);
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), apaibayStandaloneApiGuard()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
