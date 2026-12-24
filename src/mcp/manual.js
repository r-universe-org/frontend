import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';
import tar from 'tar-stream';
import {load} from 'cheerio';
import {get_bucket_stream} from '../db.js';
import {R2_PUBLIC_HOST} from '../r2.js';

const MiB = 1024 * 1024;
class ManualLimit extends Error {}

function byteLimit(max) {
  let bytes = 0;
  return new Transform({transform(chunk, encoding, next) {
    bytes += chunk.length;
    if(bytes > max) next(new ManualLimit());
    else next(null, chunk);
  }});
}

async function openArchive(key, signal) {
  if(typeof key !== 'string') return;
  if(!key.includes(':')) {
    if(process.env.DISABLE_GRIDFS) return;
    try {
      return (await get_bucket_stream(key, {signal, maxTimeMS: 3000})).stream;
    } catch(err) {
      if(err.status !== 410) throw err;
      return;
    }
  }
  if(!URL.canParse(key)) return;
  const url = new URL(key);
  if(url.origin !== 'https://' + R2_PUBLIC_HOST || url.username || url.password ||
     url.search || url.hash || !/^\/[a-f0-9]{64}$/.test(url.pathname)) return;
  const res = await fetch(url, {signal, redirect: 'error', headers: {'Accept-Encoding': 'identity'}});
  if(res.ok) return Readable.fromWeb(res.body);
  await res.body?.cancel();
  if(res.status !== 404 && res.status !== 410) throw new Error('Archive unavailable');
}

async function readManual(input, filename, signal) {
  const complete = new AbortController();
  const chunks = [];
  let found = false;
  const extract = tar.extract({allowUnknownFormat: true});
  extract.on('entry', (header, entry, next) => {
    entry.on('error', () => {}); // The pipeline owns errors and cancellation.
    if(header.type !== 'file' || header.name !== filename) {
      entry.on('end', next).resume();
      return;
    }
    if(header.size > 4 * MiB) return extract.destroy(new ManualLimit());
    entry.on('data', chunk => chunks.push(chunk));
    entry.on('end', () => { found = true; complete.abort(); });
  });
  try {
    await pipeline(input, byteLimit(16 * MiB), createGunzip(), byteLimit(64 * MiB), extract,
      {signal: AbortSignal.any([signal, complete.signal])});
  } catch(err) {
    signal.throwIfAborted();
    if(!complete.signal.aborted) throw err;
  }
  if(found) return Buffer.concat(chunks).toString('utf8');
}

export async function manualExcerpt(doc, page, signal) {
  const unavailable = {reason: 'Manual page content is unavailable.', truncated: false};
  const input = await openArchive(doc._fileid, signal);
  if(!input) return unavailable;
  let html;
  try {
    html = await readManual(input, doc.Package + '/extra/' + doc.Package + '.html', signal);
  } catch(err) {
    if(err instanceof ManualLimit) return {reason: 'Manual exceeds the extraction limit.', truncated: true};
    throw err;
  }
  if(!html) return unavailable;
  const $ = load(html);
  const part = $('[id]').filter((_, el) => el.attribs.id === page).first();
  if(!part.length) return unavailable;
  part.find('script,style,nav,template').remove();
  part.find('br').replaceWith('\n');
  part.find('p,pre,li,h1,h2,h3,h4,dt,dd').append('\n');
  const bytes = Buffer.from(part.text().trim());
  const max = 16 * 1024;
  if(bytes.length <= max) return {text: bytes.toString(), truncated: false};
  let end = max;
  while((bytes[end] & 0xc0) === 0x80) end--;
  return {text: bytes.toString('utf8', 0, end), truncated: true};
}
