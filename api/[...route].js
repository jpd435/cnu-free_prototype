/* ==========================================================================
   CNU FREE V2 — VERCEL SERVERLESS API ENTRYPOINT (api/[...route].js)
   Forwards all /api/* requests to handleRequest(req, res) from server.js.
   ========================================================================== */

import { handleRequest } from '../server.js';

export const maxDuration = 60;

export default async function handler(req, res) {
  // Normalize Vercel catch-all rewritten URLs (e.g. /api/[...route]?route=auth/login)
  if (req && typeof req.url === 'string' && req.url.startsWith('/api/[...route]')) {
    const parsed = new URL(req.url, 'http://localhost');
    let segments = parsed.searchParams.getAll('route').filter(Boolean);
    if (segments.length === 0 && req.query && req.query.route) {
      segments = Array.isArray(req.query.route)
        ? req.query.route.filter(Boolean)
        : [String(req.query.route)];
    }
    const cleanSegments = segments
      .flatMap((s) => String(s).split('/'))
      .map((s) => s.trim())
      .filter(Boolean);
    if (cleanSegments.length > 0) {
      parsed.searchParams.delete('route');
      const qs = parsed.searchParams.toString();
      req.url = `/api/${cleanSegments.join('/')}${qs ? `?${qs}` : ''}`;
    }
  }
  return handleRequest(req, res);
}
