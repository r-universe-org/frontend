import {ObjectId} from 'mongodb';
import {packages, reverse_dependency_index, reverse_dependency_query, search_rank} from '../db.js';
import {build_query} from '../tools.js';
import {DiscoveryError} from './tools.js';
import {manualExcerpt} from './manual.js';

const options = signal => ({maxTimeMS: 3000, signal});
const clip = (value, max) => typeof value === 'string' ? value.slice(0, max) : undefined;

function identity(doc) {
  return {package: doc.Package, universe: doc._user,
    url: 'https://' + doc._user + '.r-universe.dev/' + encodeURIComponent(doc.Package)};
}

function summary(doc, maxDescription = 768) {
  return {...identity(doc), version: clip(doc.Version, 128), title: clip(doc.Title, 256), description: clip(doc.Description, maxDescription),
    descriptionTruncated: doc.Description?.length > maxDescription || undefined};
}

function page(rows, args, key) {
  const truncated = rows.length > args.limit;
  const next = args.offset + args.limit;
  return {[key]: rows.slice(0, args.limit), nextOffset: truncated && next <= 5000 ? next : null, truncated};
}

async function search(args, signal) {
  // Reuse the visibility rules and score. Only the separate universe input can set scope.
  const match = build_query('', args.universe);
  if(args.query) match.$text = {$search: args.query, $caseSensitive: false};
  const cursor = packages.aggregate([
    {$match: match},
    {$project: {Package: 1, _user: 1, Version: 1, Title: {$substrCP: [{$ifNull: ['$Title', '']}, 0, 256]},
      Description: {$substrCP: [{$ifNull: ['$Description', '']}, 0, 769]}, rank: search_rank(match)}},
    {$sort: {rank: -1, Package: 1, _user: 1, _id: 1}}, {$skip: args.offset}, {$limit: args.limit + 1}
  ], {...options(signal), allowDiskUse: false});
  return page((await cursor.toArray()).map(doc => summary(doc)), args, 'packages');
}

async function reverseDependencies(args, signal) {
  const query = reverse_dependency_query(args.package);
  if(args.cursor) query._id = {$gt: new ObjectId(args.cursor)};
  // _universes and _dependencies are both arrays. Page through the dependency index
  // and bound candidates examined even when very few belong to the requested universe.
  const window = args.universe ? 500 : args.limit;
  const member = args.universe ? {$in: [args.universe, {$ifNull: ['$_universes', []]}]} : {$literal: true};
  const cursor = packages.find(query, {...options(signal), hint: reverse_dependency_index, sort: {_id: 1}, limit: window + 1,
    batchSize: args.limit + 1, projection: {Package: 1, _user: 1, member}});
  const rows = [];
  let seen = 0, last;
  try {
    for await (const doc of cursor) {
      if(seen === window || (doc.member && rows.length === args.limit))
        return {packages: rows, nextCursor: last};
      if(doc.member) rows.push(identity(doc));
      seen++;
      last = doc._id.toHexString();
    }
    return {packages: rows, nextCursor: null};
  } finally {
    await cursor.close();
  }
}

async function source(args, projection, signal) {
  const doc = await packages.findOne({_user: args.universe, Package: args.package, _registered: true, _type: 'src'},
    {...options(signal), sort: {_id: -1}, projection: {_id: 0, Package: 1, _user: 1, ...projection}});
  if(!doc) throw new DiscoveryError(404);
  return doc;
}

async function packageInfo(args, signal) {
  const doc = await source(args, {Title: 1, Description: 1, Version: 1, License: 1, _upstream: 1,
    _published: {$convert: {input: '$_published', to: 'date', onError: null, onNull: null}}}, signal);
  const pkg = summary(doc, 4096);
  let repository;
  if(typeof doc._upstream === 'string' && doc._upstream.length < 2048 && URL.canParse(doc._upstream)) {
    const url = new URL(doc._upstream);
    if(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) repository = url.href;
  }
  return {...pkg, license: clip(doc.License, 512), repository, published: doc._published?.toISOString(),
    documentation: pkg.url + '/doc/manual.html'};
}

async function dependencies(args, signal) {
  const doc = await source(args, {_dependencies: {$slice: [args.offset, args.limit + 1]}}, signal);
  const rows = (doc._dependencies || []).map(d => ({
    package: clip(d.package, 128), role: clip(d.role, 64), version: clip(d.version, 256)
  }));
  return {...identity(doc), ...page(rows, args, 'dependencies'),
    reason: Array.isArray(doc._dependencies) ? undefined : 'No dependency metadata is recorded.'};
}

const help = {$ifNull: ['$_help', []]};
function firstPage(cond) {
  return {$arrayElemAt: [{$filter: {input: help, cond, limit: 1}}, 0]};
}

async function documentation(args, signal) {
  if(args.topic) {
    const topic = {$literal: args.topic};
    const named = firstPage({$in: ['$$this.page', [topic, {$literal: args.topic + '.html'}]]});
    const alias = firstPage({$in: [topic, {$ifNull: ['$$this.topics', []]}]});
    const doc = await source(args, {_fileid: 1,
      page: {$let: {vars: {entry: {$ifNull: [named, alias]}}, in: '$$entry.page'}}}, signal);
    const result = {...identity(doc), nextOffset: null};
    result.url += '/doc/manual.html';
    if(!doc.page) return {...result, reason: 'Help topic not found.', truncated: false};
    const id = doc.page.replace(/\.html$/, '');
    result.url += '#' + encodeURIComponent(id);
    return {...result, ...await manualExcerpt(doc, id, signal)};
  }
  const entries = {$concatArrays: [
    {$map: {input: help, in: {name: '$$this.page', title: '$$this.title', manual: true}}},
    {$map: {input: {$ifNull: ['$_vignettes', []]}, in: {name: '$$this.filename', title: '$$this.title'}}}
  ]};
  const doc = await source(args, {entries: {$slice: [entries, args.offset, args.limit + 1]}}, signal);
  const pkg = identity(doc);
  const rows = doc.entries.map(entry => {
    const name = entry.manual ? entry.name.replace(/\.html$/, '') : entry.name;
    const url = pkg.url + (entry.manual ? '/doc/manual.html#' : '/doc/') + encodeURIComponent(name);
    return {name, title: clip(entry.title, 256), url};
  });
  return {...pkg, ...page(rows, args, 'entries'),
    reason: !rows.length && !args.offset ? 'No manual pages or articles are recorded.' : undefined};
}

const reads = {search_packages: search, list_universe_packages: search, get_package_info: packageInfo,
  get_package_dependencies: dependencies, get_reverse_dependencies: reverseDependencies,
  get_package_documentation: documentation};

export const readDiscovery = (name, args, signal) => reads[name](args, signal);
