import {McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';
import manifest from '../../package.json' with {type: 'json'};

const universe = z.string().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const pkg = z.string().max(100).regex(/^[A-Za-z](?:[A-Za-z0-9.]*[A-Za-z0-9])?$/);
const target = {universe, package: pkg};
const limit = z.int().min(1).max(50).default(10);
const paging = {limit, offset: z.int().min(0).max(5000).default(0)};
const link = z.url();
const identity = {...target, url: link};
const summary = z.object({...identity, version: z.string().optional(), title: z.string().optional(), description: z.string().optional(),
  descriptionTruncated: z.boolean().optional()});
const page = z.object({packages: z.array(summary), nextOffset: z.int().nullable(), truncated: z.boolean()});
const query = z.string().trim().min(1).max(256).refine(s => !/\b[a-z][\w-]*:(?!:)/i.test(s),
  'Use plain search text and the separate universe argument.');
const topic = z.string().trim().min(1).max(150);
const cursor = z.string().regex(/^[a-f0-9]{24}$/);
const docLink = z.object({name: z.string(), title: z.string().optional(), url: link});
export const maxResponseBytes = 512 * 1024;

export const tools = {
  search_packages: {
    description: 'Search current R packages by task or keywords, globally or in one universe.',
    inputSchema: z.strictObject({query, universe: universe.optional(), ...paging}), outputSchema: page
  },
  list_universe_packages: {
    description: 'List searchable packages in one universe, in ranked pages.',
    inputSchema: z.strictObject({universe, ...paging}), outputSchema: page
  },
  get_package_info: {
    description: 'Read the version and metadata published for a package by its owning universe.',
    inputSchema: z.strictObject(target),
    outputSchema: summary.extend({license: z.string().optional(), repository: link.optional(),
      published: z.iso.datetime().optional(), documentation: link})
  },
  get_package_dependencies: {
    description: 'List a package’s declared direct dependencies, their roles and version requirements.',
    inputSchema: z.strictObject({...target, ...paging}),
    outputSchema: z.object({...identity, dependencies: z.array(z.object({
      package: z.string(), role: z.string(), version: z.string().optional()
    })), nextOffset: z.int().nullable(), truncated: z.boolean(), reason: z.string().optional()})
  },
  get_reverse_dependencies: {
    description: 'Find individual packages declaring a dependency on this package. Continue with nextCursor.',
    inputSchema: z.strictObject({package: pkg, universe: universe.optional(), limit, cursor: cursor.optional()}),
    outputSchema: z.object({packages: z.array(z.object(identity)), nextCursor: cursor.nullable()})
  },
  get_package_documentation: {
    description: 'List manual pages and articles, or read a manual page by name or R help alias.',
    inputSchema: z.strictObject({...target, topic: topic.optional(), ...paging}),
    outputSchema: z.object({...identity, entries: z.array(docLink).optional(), nextOffset: z.int().nullable(),
      text: z.string().optional(), reason: z.string().optional(), truncated: z.boolean()})
  }
};

const messages = {
  400: 'Invalid discovery arguments.', 404: 'Package or documentation not found.',
  409: 'The frontend does not support this discovery view.', 413: 'The result is too large. Request a smaller page.',
  429: 'Discovery is busy. Retry shortly.', 499: 'The request was cancelled.',
  502: 'The data source is unavailable.', 504: 'The discovery request timed out.'
};

export class DiscoveryError extends Error {
  constructor(status) {
    super(messages[status]);
    this.status = status;
  }
}

let active = 0;

// Each frontend worker has its own budget. The same guard protects compact REST reads.
export async function runTool(read, name, input, parentSignal, transport) {
  const start = performance.now();
  const signal = AbortSignal.any([AbortSignal.timeout(10000), ...(parentSignal ? [parentSignal] : [])]);
  let status = 200, truncated = false, acquired = false;
  try {
    if(active >= 8) throw new DiscoveryError(429);
    active++;
    acquired = true;
    const args = tools[name].inputSchema.safeParse(input);
    if(!args.success) throw new DiscoveryError(400);
    signal.throwIfAborted();
    const result = tools[name].outputSchema.parse(await read(name, args.data, signal));
    if(Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes) throw new DiscoveryError(413);
    signal.throwIfAborted();
    truncated = Boolean(result.truncated || result.nextCursor);
    return result;
  } catch(err) {
    let safe = err;
    if(signal.aborted) safe = new DiscoveryError(signal.reason?.name === 'TimeoutError' ? 504 : 499);
    else if(err.code === 50 || err.codeName === 'MaxTimeMSExpired') safe = new DiscoveryError(504);
    else if(!(err instanceof DiscoveryError)) safe = new DiscoveryError(502);
    status = safe.status;
    throw safe;
  } finally {
    if(acquired) active--;
    console.error(JSON.stringify({service: 'mcp', pid: process.pid, tool: name, transport, status,
      ms: Math.round(performance.now() - start), truncated}));
  }
}

export function serverFactory(read, transport) {
  return ({requestInfo}) => {
    const server = new McpServer({name: 'r-universe', version: manifest.version});
    for(const [name, spec] of Object.entries(tools)) {
      server.registerTool(name, {...spec, annotations: {readOnlyHint: true, destructiveHint: false,
        idempotentHint: true, openWorldHint: true}}, async (args, ctx) => {
        try {
          const signals = [requestInfo?.signal, ctx.mcpReq.signal].filter(Boolean);
          const data = await runTool(read, name, args, AbortSignal.any(signals), transport);
          return {structuredContent: data, content: [{type: 'text', text: JSON.stringify(data)}]};
        } catch(err) {
          return {isError: true, content: [{type: 'text', text: err instanceof DiscoveryError ? err.message : messages[502]}]};
        }
      });
    }
    return server;
  };
}
