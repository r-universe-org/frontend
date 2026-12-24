import fs from 'node:fs';
import createError from 'http-errors';
import express from 'express';
import logger from 'morgan';
import cors from 'cors';
import mcpRouter from './routes/mcp.js';
import prepareRouter from './routes/prepare.js';
import cacheRouter from './routes/cache.js';
import globalApiRouter from './routes/global-api.js';
import globalRouter from './routes/global.js';
import apiRouter from './routes/api.js';
import packageRouter from './routes/packages.js';
import snapshotRouter from './routes/snapshot.js';
import reposRouter from './routes/repos.js';
import universeRouter from './routes/universe.js';
import badgesRouter from './routes/badges.js';
import pkginfoRouter from './routes/pkginfo.js';
import pkgdataRouter from './routes/pkgdata.js';

const app = express();

// Prettify all JSON responses
app.set('json spaces', 2);

// view engine setup
app.set('views', 'views');
app.set('view engine', 'pug');
//app.set('view cache', true); //enabled by default in prod?

app.use(mcpRouter);
app.use(cors())
app.use(logger('dev'));

//log errors to file
logger.token('host', function (req, res) { return req.hostname })
const errorLog = fs.createWriteStream('logs/frontend.log', { flags: 'a' });
app.use(logger('[:date[iso]] :status :method :host:url (:response-time ms) :user-agent', {
  stream: errorLog,
  skip: function (req, res) { return res.statusCode < 400 }
}));

app.use(express.json()); // Parses application/json requests
app.use(express.urlencoded({ extended: false })); // Parses application/x-www-form-urlencoded requests
app.use(express.static('static', {maxAge: '1d'})); //TODO: remove?
app.use('/_global/favicon.ico', express.static('static/favicon.ico'));
app.use('/_global/robots.txt', express.static('static/global-robots.txt'));
app.use('/_global/static', express.static('static', {maxAge: '1d'}));

//routers
app.use('/', prepareRouter);
// Identify the repository type to clients, analogous to RSPM/P3M. Set before the cacheRouter,
// so that 304 responses also have it (cloudflare updates cached headers from these).
app.use(['/src', '/bin'], function(req, res, next) {
  res.set('X-Repository-Type', 'r-universe');
  next();
});
app.use('/{:package}', cacheRouter);
app.use('/_global/', globalApiRouter);
app.use('/_global/', globalRouter);
app.use('/', apiRouter);
app.use('/', packageRouter);
app.use('/', snapshotRouter);
app.use('/', reposRouter);
app.use('/', universeRouter);
app.use('/', badgesRouter);
app.use('/', pkginfoRouter);
app.use('/', pkgdataRouter);

// catch 404 and forward to error handler
app.use(function(req, res, next) {
  next(createError(404, `Page not found: ${req.path}`));
});

// global error handler
app.use(function(err, req, res, next) {
  // A streaming response failed halfway, usually because the client disconnected.
  // We cannot send an error anymore, only make sure the response gets aborted.
  if(res.headersSent){
    if(err.code !== 'ERR_STREAM_PREMATURE_CLOSE'){
      console.log(`ERROR: ${req.path} (after headers sent): ${err.message || err}`);
    }
    return res.destroy();
  }
  // API errors without a status are client errors, other pages server errors
  const api = req.path.startsWith("/api/") || req.path.startsWith("/_global/api/");
  const status = err.status || (api ? 400 : 500);
  if(status >= 500){
    // log the cause of server errors, 4xx are already in logs/frontend.log
    // without a stack for errors we raise on purpose (http-errors), e.g. upstream failures
    console.log(`ERROR: ${req.path} (${status}): ${createError.isHttpError(err) ? err.message : err.stack || err.message || err}`);
    // prevent revalidation of (intermittent) server errors
    res.removeHeader('ETag');
    res.removeHeader('Last-Modified');
  } else {
    console.log("ERROR:", req.path)
  }
  if(api){
    // send API errors as plain-text (used by the search frontend)
    res.status(status).type('text/plain').send(`Error: ${err.message || err}\n\n${err.stack}\n`);
    //console.log(err.stack)
  } else {
    res.locals.error = err;
    res.locals.mode = req.app.get('env')

    // render the error page
    res.status(status);
    res.header(err.headers);
    res.type('text/html');
    res.render('error');
  }
});

export default app;
