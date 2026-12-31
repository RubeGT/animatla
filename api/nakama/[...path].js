// Vercel serverless entry point for the Nakama-compatible REST API.
// vercel.json rewrites /v2/(.*) -> /api/nakama/$1, so this handler receives
// paths such as /api/nakama/v2/account/authenticate/device.

import { getConfig } from '../_lib/config.js';
import { ApiError, handleRequest } from '../_lib/handlers.js';
import { Store } from '../_lib/store.js';

function response(res, status, body) {
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept-Encoding');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  try {
    const url = new URL(req.url || '/', 'http://localhost');
    let path = decodeURIComponent(url.pathname);
    // Support both rewritten (/api/nakama/v2/...) and direct (/v2/...) calls.
    path = path.replace(/^\/api\/nakama(?=\/|$)/, '') || '/';
    const cfg = getConfig();
    const store = new Store(cfg);
    const result = await handleRequest({
      req,
      res,
      store,
      cfg,
      method: (req.method || 'GET').toUpperCase(),
      path,
      query: url.searchParams,
    });
    response(res, 200, result ?? {});
  } catch (err) {
    if (err instanceof ApiError) {
      response(res, err.status, { message: err.message, code: err.code });
      return;
    }
    console.error('[nakama] request failed:', err);
    response(res, 500, { message: err?.message || 'internal server error', code: -1 });
  }
}
