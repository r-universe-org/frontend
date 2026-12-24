#!/usr/bin/env node
import {serveStdio} from '@modelcontextprotocol/server/stdio';
import {request} from 'undici';
import {DiscoveryError, maxResponseBytes, serverFactory} from '../src/mcp/tools.js';

// The override represents a local copy of the frontend, including its virtual hosts.
const override = process.env.R_UNIVERSE_MCP_BASE;
if(override && !URL.canParse(override)) throw new Error('Invalid R_UNIVERSE_MCP_BASE.');
const base = override && new URL(override);
if(base && (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) ||
    base.username || base.password || base.pathname !== '/' || base.search || base.hash))
  throw new Error('R_UNIVERSE_MCP_BASE must be a loopback HTTP origin.');

async function json(universe, path, query, signal, compact = true) {
  const host = universe ? universe + '.r-universe.dev' : 'r-universe.dev';
  const url = new URL((base && !universe ? '/_global' : '') + path, base || 'https://' + host);
  if(compact) url.searchParams.set('view', 'discovery');
  for(const [key, value] of Object.entries(query)) {
    if(value !== undefined) url.searchParams.set(key, value);
  }
  const {body, headers, statusCode} = await request(url, {signal, headers: {host, accept: 'application/json'}});
  try {
    if(compact && headers['r-universe-view'] !== 'discovery') throw new DiscoveryError(409);
    if(statusCode !== 200)
      throw new DiscoveryError([400, 404, 413, 429, 504].includes(statusCode) ? statusCode : 502);
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if(size > maxResponseBytes) throw new DiscoveryError(413);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    if(!body.readableEnded) {
      body.on('error', () => {});
      body.destroy();
    }
  }
}

let ready = false;
async function read(name, args, signal) {
  if(!ready) {
    // Older deployments ignore the view parameter and may start an unbounded read.
    const allow = await json(undefined, '/api/allowlist', {}, signal, false);
    if(!allow.universe?.includes('mcp')) throw new DiscoveryError(409);
    ready = true;
  }
  const {universe, package: pkg, query, ...params} = args;
  switch(name) {
    case 'search_packages':
    case 'list_universe_packages':
      return json(universe, '/api/search', {...params, q: query}, signal);
    case 'get_package_dependencies':
      params.section = 'dependencies';
      return json(universe, '/api/packages/' + pkg, params, signal);
    case 'get_package_info':
      return json(universe, '/api/packages/' + pkg, params, signal);
    case 'get_package_documentation':
      return json(universe, '/' + pkg + '/doc', params, signal);
    case 'get_reverse_dependencies':
      return json(universe, (universe ? '/api/info/revdeps/' : '/api/revdeps/') + pkg, params, signal);
  }
}

serveStdio(serverFactory(read, 'stdio'), {onerror: () => console.error('R-universe stdio transport error.')});
