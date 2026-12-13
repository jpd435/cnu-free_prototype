/* ==========================================================================
   CNU FREE V2 — VERCEL SERVERLESS API ENTRYPOINT (api/[...route].js)
   Forwards all /api/* requests to handleRequest(req, res) from server.js.
   ========================================================================== */

import { handleRequest } from '../server.js';

export default async function handler(req, res) {
  // Normalize Vercel catch-all rewritten URLs if necessary
  if (req && typeof req.url === 'string' && req.url.startsWith('/api/[...route]')) {
    const parsed = new URL(req.url, 'http://localhost');
    const segments = parsed.searchParams.getAll('route').filter(Boolean);
    if (segments.length > 0) {
      parsed.searchParams.delete('route');
      const qs = parsed.searchParams.toString();
      req.url = `/api/${segments.join('/')}${qs ? `?${qs}` : ''}`;
    }
  }
  return handleRequest(req, res);
}
