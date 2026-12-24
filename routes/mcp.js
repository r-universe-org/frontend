import express from 'express';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler, hostHeaderValidation} from '@modelcontextprotocol/node';
import {readDiscovery} from '../src/mcp/data.js';
import {DiscoveryError, runTool, serverFactory} from '../src/mcp/tools.js';

const router = express.Router();
const local = ['localhost', '127.0.0.1', '[::1]'];
const allowedHosts = ['r-universe.dev', ...(process.env.NODE_ENV === 'production' ? [] : local)];
const checkHost = hostHeaderValidation(allowedHosts);
const origins = new Set(['https://r-universe.dev',
  ...(process.env.MCP_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)]);
const size = 64 * 1024;

const handler = createMcpHandler(serverFactory(readDiscovery, 'http'),
  {legacy: 'stateless', maxRequestBodySize: size});

router.all('/_global/mcp', async (req, res) => {
  const start = performance.now();
  res.once('finish', () => {
    if(res.statusCode >= 400) console.error(JSON.stringify({service: 'mcp', transport: 'http',
      status: res.statusCode, ms: Math.round(performance.now() - start)}));
  });
  res.set('Cache-Control', 'no-store');
  if(!checkHost(req, res)) return;
  const origin = req.get('Origin');
  const sameLocal = local.includes(req.hostname) && origin === 'http://' + req.get('Host');
  if(origin && !origins.has(origin) && !sameLocal) {
    return res.status(403).type('application/json').end(JSON.stringify({
      jsonrpc: '2.0', id: null, error: {code: -32000, message: 'Origin is not allowed.'}
    }));
  }
  if(origin) {
    res.set('Access-Control-Allow-Origin', origin).vary('Origin');
    res.set('Access-Control-Expose-Headers', 'MCP-Protocol-Version, Mcp-Session-Id, Retry-After');
  }
  if(req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID');
    return res.status(204).end();
  }
  const deadline = AbortSignal.timeout(10000);
  const stopReading = () => { if(!req.complete) req.destroy(); };
  deadline.addEventListener('abort', stopReading, {once: true});
  const handle = toNodeHandler({async fetch(request, options) {
    const signal = AbortSignal.any([request.signal, deadline]);
    const response = await handler.fetch(new Request(request, {signal}), options);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }}, {maxRequestBodySize: size});
  try {
    await handle(req, res);
  } finally {
    deadline.removeEventListener('abort', stopReading);
  }
});

// Opt-in compact representations. Ordinary website and API requests pass through.
function view(paths, select) {
  router.get(paths, async (req, res, next) => {
    if(req.query.view !== 'discovery') return next();
    const {view: _view, ...input} = req.query;
    const global = req.path.startsWith('/_global/');
    const suffix = '.r-universe.dev';
    const hostUniverse = req.hostname.endsWith(suffix) ? req.hostname.slice(0, -suffix.length) : null;
    const universe = global ? undefined : hostUniverse || process.env.UNIVERSE || 'ropensci';
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    res.set({'Cache-Control': 'no-store', 'R-Universe-View': 'discovery', 'Access-Control-Allow-Origin': '*'});
    res.type('application/json');
    try {
      const localHost = local.includes(req.hostname) && req.app.get('env') !== 'production';
      if(!localHost && !(global ? req.hostname === 'r-universe.dev' : hostUniverse)) throw new DiscoveryError(400);
      if('universe' in input || 'package' in input) throw new DiscoveryError(400);
      const name = select(input);
      for(const key of ['limit', 'offset']) {
        if(typeof input[key] === 'string' && /^\d+$/.test(input[key])) input[key] = Number(input[key]);
      }
      if(universe) input.universe = universe;
      if(req.params.package) input.package = req.params.package;
      const result = await runTool(readDiscovery, name, input, controller.signal, 'rest');
      if(!res.destroyed) res.end(JSON.stringify(result));
    } catch(err) {
      const safe = err instanceof DiscoveryError ? err : new DiscoveryError(502);
      if(!res.destroyed) res.status(safe.status).end(JSON.stringify({error: safe.message}));
    } finally {
      res.off('close', disconnect);
    }
  });
}

view(['/_global/api/search', '/api/search'], input => {
  if(!('q' in input)) return 'list_universe_packages';
  input.query = input.q;
  delete input.q;
  return 'search_packages';
});
view('/api/packages/:package', input => {
  if(input.section !== 'dependencies') return 'get_package_info';
  delete input.section;
  return 'get_package_dependencies';
});
view(['/_global/api/revdeps/:package', '/api/info/revdeps/:package'], () => 'get_reverse_dependencies');
view('/:package/doc', () => 'get_package_documentation');

export default router;
