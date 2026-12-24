import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createCipheriv, randomUUID} from 'node:crypto';
import {createGzip} from 'node:zlib';
import {pipeline} from 'node:stream/promises';
import {MongoClient, GridFSBucket} from 'mongodb';
import tar from 'tar-stream';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {request} from 'undici';
import {runTool, tools} from '../src/mcp/tools.js';

const port = Number(process.env.MCP_TEST_MONGO_PORT || 27017);
const mongo = new MongoClient('mongodb://127.0.0.1:' + port, {serverSelectionTimeoutMS: 5000});
const db = mongo.db('mcp_test_' + randomUUID().replaceAll('-', ''));
const packages = db.collection('packages');
const target = {universe: 'lab', package: 'Mixed'};
const clients = [];
let child, origin, path, logs = '';

function record(name, universe = 'lab') {
  return {Package: name, _user: universe, _universes: [universe], _type: 'src', _indexed: true,
    _registered: true, _score: 2, Version: '1.2.3', Title: 'Mixed effects', Description: 'Mixed models',
    License: 'MIT', _upstream: 'https://example.org/source', _created: new Date(), _published: new Date(),
    _commit: {time: 100, id: 'abcdef012345'}, _maintainer: {name: 'Example', login: 'lab'},
    Author: 'Example', Maintainer: 'Example', _userbio: {type: 'User', name: 'Lab'}, _assets: [],
    _dependencies: [{package: 'BasePkg', role: 'Imports', version: '>= 2'}],
    _help: [{page: 'fit-model.html', title: 'Fit a model', topics: ['%+%', 'fit.model']}],
    _vignettes: [{filename: 'guide.html', title: 'Guide'}], _fileid: 'manual-' + name};
}

async function archive(name, html, padding) {
  const pack = tar.pack();
  if(padding) pack.entry({name: name + '/padding'}, padding);
  pack.entry({name: name + '/extra/' + name + '.html'}, html);
  pack.finalize();
  const bucket = new GridFSBucket(db, {bucketName: 'files'});
  await pipeline(pack, createGzip(), bucket.openUploadStreamWithId('manual-' + name, name + '.tar.gz'));
}

before(async () => {
  await mongo.connect();
  await packages.createIndex({_type: 1, Title: 'text', Description: 'text'});
  await packages.createIndex({'_dependencies.package': 1, _id: 1}, {partialFilterExpression: {_type: 'src', _indexed: true}});
  await packages.insertMany([record('Mixed'), record('Mixed', 'other'), record('Zoo'), record('Big'),
    record('mcp'), {...record('Hidden'), _registered: false, _indexed: false}]);
  await packages.insertOne({Package: 'NoMeta', _user: 'lab', _type: 'src', _registered: true});
  await archive('Mixed', '<section id="fit-model"><h2>Fit a model</h2><script>privateMarker</script><pre>fit(x)</pre></section>');
  await archive('Big', 'x'.repeat(4 * 1024 * 1024 + 1));
  // These archives cross the limits before their small target entry is reached.
  const MiB = 1024 * 1024;
  const cipher = createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16));
  const html = '<div id="fit-model">' + '🌱'.repeat(5000) + '</div>';
  for(const [name, padding] of [['Inflated', Buffer.alloc(65 * MiB)],
    ['Compressed', cipher.update(Buffer.alloc(17 * MiB))], ['Text', null]]) {
    await packages.insertOne({...record(name, 'manuals'), Title: 'Docs', Description: 'Examples'});
    await archive(name, html, padding);
  }
  await packages.insertMany(Array.from({length: 1200}, (_, i) => ({
    Package: 'Dependent' + i, _user: 'large', _universes: i === 1050 ? ['large', 'rare'] : ['large'],
    _type: 'src', _registered: true, _indexed: true, _score: 1, _dependencies: [{package: 'Popular', role: 'Suggests'}]
  })));
  const env = {...process.env, NODE_ENV: 'test', UNIVERSE: 'lab', PORT: '0', FRONTEND_WORKERS: '2', FRONTEND_HOST: '127.0.0.1',
    MCP_ALLOWED_ORIGINS: 'https://rwarehouse.netlify.app', CRANLIKE_MONGODB_SERVER: '127.0.0.1',
    CRANLIKE_MONGODB_PORT: String(port), CRANLIKE_MONGODB_DATABASE: db.databaseName};
  for(const key of ['CRANLIKE_MONGODB_PASSWORD', 'REBUILD_INDEXES', 'DISABLE_GRIDFS']) delete env[key];
  child = spawn(process.execPath, ['bin/www'], {env, stdio: ['ignore', 'pipe', 'pipe']});
  child.stderr.on('data', chunk => { logs += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Frontend startup timed out: ' + logs.slice(-1500))), 15000);
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Frontend exited: ' + logs.slice(-1500))); });
    child.stdout.on('data', chunk => {
      logs += chunk;
      const listening = [...logs.matchAll(/Listening on port (\d+)/g)];
      if(listening.length < 2) return;
      clearTimeout(timer);
      origin = 'http://127.0.0.1:' + listening[0][1];
      path = origin + '/_global/mcp';
      resolve();
    });
  });
}, {timeout: 30000});

after(async () => {
  try {
    await Promise.all(clients.map(c => c.close()));
    if(child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    if(mongo.topology?.isConnected()) await db.dropDatabase();
  } finally {
    await mongo.close();
  }
});

async function connect(transport, mode) {
  const client = new Client({name: 'r-universe-test', version: '1'}, {versionNegotiation: {mode}});
  clients.push(client);
  await client.connect(transport);
  return client;
}
const call = (client, name, args) => client.callTool({name, arguments: args});

test('all six tools agree across both real transports and protocol eras', async () => {
  const calls = [
    ['search_packages', {query: 'mixed', limit: 2}],
    ['list_universe_packages', {universe: 'lab', limit: 2}],
    ['get_package_info', target], ['get_package_dependencies', target],
    ['get_reverse_dependencies', {package: 'BasePkg', limit: 2}],
    ['get_package_documentation', {...target, topic: '%+%'}], ['get_package_documentation', target]
  ];
  let expected;
  for(const mode of ['legacy', {pin: '2026-07-28'}]) {
    for(const transport of [new StreamableHTTPClientTransport(new URL(path)),
      new StdioClientTransport({command: process.execPath, args: ['bin/mcp-stdio.js'], stderr: 'ignore',
        env: {R_UNIVERSE_MCP_BASE: origin}})]) {
      const client = await connect(transport, mode);
      const catalog = await client.listTools();
      assert.deepEqual(catalog.tools.map(t => t.name).sort(), Object.keys(tools).sort());
      const values = [];
      for(const [name, args] of calls) {
        const result = await call(client, name, args);
        assert.ok(!result.isError, name + ': ' + JSON.stringify(result.content));
        assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
        values.push(result.structuredContent);
      }
      assert.equal(values[0].packages[0].version, '1.2.3');
      assert.equal(values[1].packages[0].version, '1.2.3');
      assert.equal(values[2].version, '1.2.3');
      assert.ok(Date.parse(values[2].published) > 0);
      assert.equal(values[2].documentation, 'https://lab.r-universe.dev/Mixed/doc/manual.html');
      assert.equal(values[2].url, 'https://lab.r-universe.dev/Mixed');
      assert.deepEqual(values[3].dependencies, [{package: 'BasePkg', role: 'Imports', version: '>= 2'}]);
      assert.equal(values[4].packages.length, 2);
      assert.match(values[5].text, /fit\(x\)/);
      assert.doesNotMatch(values[5].text, /privateMarker/);
      assert.equal(values[5].url, 'https://lab.r-universe.dev/Mixed/doc/manual.html#fit-model');
      assert.deepEqual(values[6].entries.map(e => e.name), ['fit-model', 'guide.html']);
      if(expected) assert.deepEqual(values, expected);
      expected = values;
      const missing = await call(client, 'get_package_info', {...target, package: 'Missing'});
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /not found/i);
      await assert.rejects(call(client, 'unknown_tool', {}), {code: -32602});
      const invalid = await call(client, 'search_packages', {query: 'climate', limit: 51});
      assert.equal(invalid.isError, true);
    }
  }
});

async function api(url) {
  const res = await fetch(origin + url);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

test('rank ties, named scopes and continuations page the actual packages', async () => {
  const search = '/_global/api/search?view=discovery&q=mixed&limit=2';
  const a = await api(search), b = await api(search + '&offset=' + a.nextOffset);
  assert.deepEqual([...a.packages, ...b.packages].map(p => [p.package, p.universe]),
    [['Big', 'lab'], ['Mixed', 'lab'], ['Mixed', 'other'], ['Zoo', 'lab']]);
  const local = await api('/api/search?view=discovery&q=mixed');
  assert.ok(local.packages.every(p => p.universe === 'lab'));
  const global = await api('/_global/api/revdeps/Popular?view=discovery&limit=2');
  assert.equal(global.packages.length, 2);
  const next = await api('/_global/api/revdeps/Popular?view=discovery&limit=2&cursor=' + global.nextCursor);
  assert.ok(global.packages.every(p => next.packages.every(q => q.package !== p.package)));
  let cursor, pages = 0;
  const rows = [];
  do {
    const url = origin + '/api/info/revdeps/Popular?view=discovery' + (cursor ? '&cursor=' + cursor : '');
    const res = await request(url, {headers: {host: 'rare.r-universe.dev'}});
    const result = await res.body.json();
    assert.equal(res.statusCode, 200);
    rows.push(...result.packages);
    cursor = result.nextCursor;
    assert.ok(++pages <= 3);
  } while(cursor);
  assert.deepEqual(rows.map(p => p.package), ['Dependent1050']);
  const explain = await packages.find({_type: 'src', _indexed: true, '_dependencies.package': 'Popular'},
    {sort: {_id: 1}, limit: 11}).explain('executionStats');
  assert.ok(explain.executionStats.totalKeysExamined <= 12, JSON.stringify(explain.executionStats));
});

test('aliases, unavailable content and archive limits return the right source', async () => {
  const big = await api('/Big/doc?view=discovery&topic=fit.model');
  assert.equal(big.truncated, true);
  assert.match(big.reason, /extraction limit/);
  const unknown = await api('/Mixed/doc?view=discovery&topic=unknown');
  assert.match(unknown.reason, /not found/);
  const missing = await api('/Zoo/doc?view=discovery&topic=fit-model');
  assert.match(missing.reason, /unavailable/);
  assert.equal(missing.url, 'https://lab.r-universe.dev/Zoo/doc/manual.html#fit-model');
  assert.match((await api('/NoMeta/doc?view=discovery')).reason, /No manual pages/);
  assert.match((await api('/api/packages/NoMeta?view=discovery&section=dependencies')).reason, /No dependency metadata/);
  for(const name of ['Inflated', 'Compressed', 'Text']) {
    const response = await request(origin + '/' + name + '/doc?view=discovery&topic=fit.model',
      {headers: {host: 'manuals.r-universe.dev'}});
    const result = await response.body.json();
    assert.equal(response.statusCode, 200);
    assert.equal(result.truncated, true);
    if(name === 'Text') {
      assert.equal(Buffer.byteLength(result.text), 16 * 1024);
      assert.ok(!result.text.includes('\uFFFD'));
    } else assert.match(result.reason, /extraction limit/);
  }
});

test('modern requests work directly and reject mismatched protocol headers', async () => {
  async function rpc(id, method, headerMethod = method, version = '2026-07-28') {
    return fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'Mcp-Method': headerMethod, 'MCP-Protocol-Version': version},
    body: JSON.stringify({jsonrpc: '2.0', id, method, params: {_meta: {
      'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': {name: 'direct-test', version: '1'}
    }}})});
  }
  for(const [id, method] of [[19, 'tools/list'], [20, 'server/discover']]) {
    const response = await rpc(id, method);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.text();
    assert.match(body, new RegExp('"id"\\s*:\\s*' + id));
    assert.match(body, method === 'tools/list' ? /search_packages/ : /r-universe/);
  }
  const mismatched = await rpc(21, 'tools/list', 'server/discover');
  assert.equal(mismatched.status, 400);
  assert.equal((await mismatched.json()).error.code, -32020);
  const unsupported = await rpc(22, 'tools/list', 'tools/list', '2000-01-01');
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error.code, -32022);
});

test('stdio detects an older deployment before sending an expensive read', async () => {
  const urls = [];
  const old = createServer((req, res) => {
    urls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({universe: ['api']}));
  });
  old.listen(0, '127.0.0.1');
  await once(old, 'listening');
  try {
    const client = await connect(new StdioClientTransport({command: process.execPath, args: ['bin/mcp-stdio.js'],
      stderr: 'ignore', env: {R_UNIVERSE_MCP_BASE: 'http://127.0.0.1:' + old.address().port}}), 'legacy');
    const result = await call(client, 'get_reverse_dependencies', {package: 'Popular'});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /does not support/);
    assert.deepEqual(urls, ['/_global/api/allowlist']);
  } finally {
    await new Promise(resolve => old.close(resolve));
  }
});

test('protocol guards and scoped validation apply before website middleware', async () => {
  const preflight = await fetch(path, {method: 'OPTIONS', headers: {origin, 'Access-Control-Request-Method': 'POST'}});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-expose-headers'), /MCP-Protocol-Version/i);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Mcp-Method/i);
  const warehouse = await fetch(path, {method: 'OPTIONS', headers: {origin: 'https://rwarehouse.netlify.app'}});
  assert.equal(warehouse.headers.get('access-control-allow-origin'), 'https://rwarehouse.netlify.app');
  assert.equal((await fetch(path, {method: 'OPTIONS', headers: {origin: 'https://elsewhere.example'}})).status, 403);
  const wrongHost = await request(path, {method: 'POST', headers: {host: 'elsewhere.example'}});
  assert.equal(wrongHost.statusCode, 403);
  await wrongHost.body.dump();
  const get = await fetch(path);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('cache-control'), 'no-store');
  assert.equal(get.headers.get('etag'), null);
  const post = body => fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'}, body});
  assert.equal((await post('x'.repeat(65537))).status, 413);
  assert.equal((await post('{')).status, 400);
  for(const bad of ['q=universe%3Aother', 'q=', 'q=mixed&limit=51', 'q=mixed&offset=5001',
    'q=mixed&universe=other', 'q=mixed&unknown=1']) {
    assert.equal((await fetch(origin + '/api/search?view=discovery&' + bad)).status, 400, bad);
  }
  assert.equal((await api('/_global/api/allowlist')).universe.includes('mcp'), true);
  assert.equal((await api('/api/allowlist')).universe.includes('mcp'), false);
  assert.equal((await api('/api/packages/mcp')).Package, 'mcp');
  assert.ok((await api('/_global/api/search?q=mixed')).results.length);
  assert.deepEqual(await api('/_global/api/search?view=discovery&q=' + encodeURIComponent('氷河')),
    {packages: [], nextOffset: null, truncated: false});
  assert.match(await (await fetch(origin + '/Mixed/doc/page/fit-model')).text(), /<pre>fit\(x\)<\/pre>/);
  assert.ok(Array.isArray((await api('/_global/api/revdeps/Popular'))[0].packages));
  const html = await fetch(origin + '/mcp');
  const body = await html.text();
  assert.equal(html.status, 200, body.slice(-1400));
  assert.match(body, /Mixed effects/);
});

test('cancellation and saturation release the process budget', async () => {
  const controller = new AbortController();
  const wait = (_, args, signal) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  const active = Array.from({length: 8}, () => runTool(wait, 'get_package_info', target, controller.signal, 'test'));
  await assert.rejects(runTool(wait, 'get_package_info', target, controller.signal, 'test'), {status: 429});
  controller.abort();
  for(const result of await Promise.allSettled(active)) assert.equal(result.reason.status, 499);
  const ready = await runTool(async () => ({...target, url: 'https://lab.r-universe.dev/Mixed',
    documentation: 'https://lab.r-universe.dev/Mixed/doc/manual.html'}),
    'get_package_info', target, undefined, 'test');
  assert.equal(ready.package, 'Mixed');
  await assert.rejects(runTool(wait, 'get_package_info', target, AbortSignal.timeout(20), 'test'), {status: 504});
});
