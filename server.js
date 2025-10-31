require('dotenv').config();
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const os = require('os');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const swaggerJSDoc = require('swagger-jsdoc');
const ngrok = require('@ngrok/ngrok');

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3030;

app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'],
    allowedHeaders: ['*'],
    credentials: true
}));

// Request logging
app.use(morgan('combined'));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.text({ limit: '50mb' }));
app.use(express.raw({ limit: '50mb' }));

// Basic utilities
function getCurrentTime() {
    return new Date().toISOString();
}

// In-memory metrics store
const requestLog = [];
const MAX_REQUEST_LOG = 100;
const LOG_RETENTION_MINUTES = 5; // Keep logs for 5 minutes only
const requestsPerSecond = new Map(); // key: epoch second -> count
let lastCpuUsage = process.cpuUsage();
const timeSeries = {
  seconds: [], // last 15 minutes (900 points)
  maxSeconds: 900
};

function trimMapToWindow(map, oldestEpochSecond) {
  for (const key of map.keys()) {
    if (key < oldestEpochSecond) map.delete(key);
  }
}

function sampleProcessMetrics() {
  const now = Date.now();
  const epochSec = Math.floor(now / 1000);

  const mem = process.memoryUsage();
  const load = os.loadavg();
  const cpuDelta = process.cpuUsage(lastCpuUsage);
  // cpuDelta is in microseconds over the interval since last call
  // Approximate CPU% on a single core over ~1s interval
  const totalMicros = cpuDelta.user + cpuDelta.system;
  const cpuPercent = Math.max(0, Math.min(100, totalMicros / 10000));
  lastCpuUsage = process.cpuUsage();

  timeSeries.seconds.push({
    t: epochSec,
    rssMB: +(mem.rss / 1024 / 1024).toFixed(2),
    heapUsedMB: +(mem.heapUsed / 1024 / 1024).toFixed(2),
    cpuPercent: +cpuPercent.toFixed(2),
    load1: +load[0].toFixed(2),
    load5: +load[1].toFixed(2),
    load15: +load[2].toFixed(2)
  });
  if (timeSeries.seconds.length > timeSeries.maxSeconds) {
    timeSeries.seconds.splice(0, timeSeries.seconds.length - timeSeries.maxSeconds);
  }

  // Also prune old request-per-second buckets beyond our 15m window
  const oldest = epochSec - timeSeries.maxSeconds;
  trimMapToWindow(requestsPerSecond, oldest);

  // Prune old request logs beyond retention period (5 minutes)
  const retentionCutoff = now - (LOG_RETENTION_MINUTES * 60 * 1000);
  while (requestLog.length > 0 && new Date(requestLog[0].time).getTime() < retentionCutoff) {
    requestLog.shift();
  }
}

setInterval(sampleProcessMetrics, 1000).unref();

function extractRequestDetails(req) {
    const authHeaders = {};
    const allHeaders = {};
    
    Object.keys(req.headers).forEach(key => {
        const lowerKey = key.toLowerCase();
        allHeaders[key] = req.headers[key];
        
        if (lowerKey.includes('auth') || 
            lowerKey.includes('token') || 
            lowerKey.includes('key') ||
            lowerKey === 'x-api-key' ||
            lowerKey === 'authorization') {
            authHeaders[key] = req.headers[key];
        }
    });

    return {
        timestamp: getCurrentTime(),
        method: req.method,
        url: req.originalUrl,
        path: req.path,
        query: req.query,
        params: req.params,
        headers: allHeaders,
        authenticationHeaders: authHeaders,
        body: req.body,
        contentType: req.get('content-type'),
        userAgent: req.get('user-agent'),
        ip: req.ip || req.connection.remoteAddress || req.socket.remoteAddress,
        protocol: req.protocol,
        secure: req.secure,
        xhr: req.xhr,
        cookies: req.cookies || {},
        rawBody: req.rawBody
    };
}

function createResponse(req, customMessage = null) {
    const requestDetails = extractRequestDetails(req);
    
    return {
        message: customMessage || `Hello ${getCurrentTime()}`,
        type: req.method,
        youSentMe: requestDetails.body || null,
        requestDetails: requestDetails,
        server: {
            name: "SayHello API Testing Server",
            version: "1.0.0",
            port: PORT,
            timestamp: getCurrentTime()
        }
    };
}

// Serve static assets (Material Design 3 themed landing and monitoring)
app.use(express.static(path.join(__dirname, 'public')));

// Metrics collection middleware
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const epochSec = Math.floor(Date.now() / 1000);

  // Capture response body by intercepting json() and send()
  const originalJson = res.json;
  const originalSend = res.send;
  let responseBody = null;

  res.json = function(data) {
    responseBody = data;
    return originalJson.call(this, data);
  };

  res.send = function(data) {
    if (!responseBody) {
      try {
        responseBody = typeof data === 'string' ? data : JSON.stringify(data);
      } catch (e) {
        responseBody = String(data);
      }
    }
    return originalSend.call(this, data);
  };

  res.on('finish', () => {
    // Do not include monitoring self-polls in metrics
    const pathOnly = (req.path || (req.originalUrl || '').split('?')[0] || '').toLowerCase();
    const fromUI = (req.headers['x-monitoring-ui'] || req.headers['x-ui-probe']) ? true : false;
    if (fromUI || pathOnly === '/metrics' || pathOnly === '/metrics/insights') {
      return; // ignore monitor polling traffic
    }
    const end = process.hrtime.bigint();
    const durationMs = Number(end - start) / 1e6;

    // Get response headers
    const responseHeaders = {};
    const headerNames = res.getHeaderNames();
    headerNames.forEach(name => {
      responseHeaders[name] = res.getHeader(name);
    });

    // Extract all possible IP addresses
    const forwardedFor = req.get('x-forwarded-for');
    const realIP = req.get('x-real-ip');
    const cfConnectingIP = req.get('cf-connecting-ip'); // Cloudflare
    const xClientIP = req.get('x-client-ip');
    const trueClientIP = req.get('true-client-ip');

    // Get the raw socket information
    const socketAddress = req.socket ? {
      remoteAddress: req.socket.remoteAddress,
      remotePort: req.socket.remotePort,
      localAddress: req.socket.localAddress,
      localPort: req.socket.localPort
    } : null;

    // Parse forwarded header if present
    const forwarded = req.get('forwarded');
    let forwardedData = null;
    if (forwarded) {
      forwardedData = {};
      forwarded.split(';').forEach(part => {
        const [key, value] = part.trim().split('=');
        if (key && value) {
          forwardedData[key] = value.replace(/"/g, '');
        }
      });
    }

    const entry = {
      time: getCurrentTime(),
      method: req.method,
      url: req.originalUrl,
      path: req.path,
      status: res.statusCode,
      statusMessage: res.statusMessage,
      durationMs: +durationMs.toFixed(2),
      contentLength: res.getHeader('content-length') ? Number(res.getHeader('content-length')) : undefined,

      // Enhanced IP address information
      ip: req.ip,
      clientIP: {
        express: req.ip, // What Express detected
        socket: req.socket ? req.socket.remoteAddress : null, // Direct socket connection
        forwardedFor: forwardedFor || null, // X-Forwarded-For chain
        realIP: realIP || null, // X-Real-IP
        cfConnectingIP: cfConnectingIP || null, // Cloudflare
        clientIP: xClientIP || null, // X-Client-IP
        trueClientIP: trueClientIP || null, // True-Client-IP
        forwarded: forwardedData // Parsed Forwarded header
      },

      // Network/Socket details
      connection: {
        socket: socketAddress,
        httpVersion: req.httpVersion,
        encrypted: req.socket ? req.socket.encrypted : undefined
      },

      userAgent: req.get('user-agent'),
      hostname: req.hostname,
      subdomains: req.subdomains,

      // Full request details
      request: {
        headers: req.headers,
        headersRaw: req.rawHeaders, // Raw headers array
        query: req.query,
        body: req.body,
        params: req.params,
        route: req.route ? req.route.path : null,
        baseUrl: req.baseUrl,
        originalUrl: req.originalUrl,
        contentType: req.get('content-type'),
        contentLength: req.get('content-length'),
        protocol: req.protocol,
        secure: req.secure,
        xhr: req.xhr,
        cookies: req.cookies || {},
        signedCookies: req.signedCookies || {},
        accepts: {
          types: req.accepts(),
          languages: req.acceptsLanguages(),
          encodings: req.acceptsEncodings(),
          charsets: req.acceptsCharsets()
        }
      },

      // Full response details
      response: {
        headers: responseHeaders,
        statusCode: res.statusCode,
        statusMessage: res.statusMessage,
        body: responseBody,
        sent: res.headersSent,
        finished: res.finished
      }
    };
    requestLog.push(entry);
    if (requestLog.length > MAX_REQUEST_LOG) requestLog.splice(0, requestLog.length - MAX_REQUEST_LOG);
    requestsPerSecond.set(epochSec, (requestsPerSecond.get(epochSec) || 0) + 1);
  });
  next();
});

// Root GET handled by static index.html. Keep JSON response for non-GET at root.
app.all('/', (req, res, next) => {
    if (req.method === 'GET') return next();
    const response = createResponse(req, `Hello ${getCurrentTime()} - Welcome to SayHello API Testing Server!`);
    res.json(response);
});


app.all('/test', (req, res) => {
    const response = createResponse(req, `Test endpoint hit at ${getCurrentTime()}`);
    res.json(response);
});

app.all('/echo', (req, res) => {
    const response = createResponse(req, `Echo response at ${getCurrentTime()}`);
    res.json(response);
});

app.get('/health', (req, res) => {
    res.json({
        status: 'healthy',
        message: `Server is running at ${getCurrentTime()}`,
        uptime: process.uptime(),
        port: PORT,
        environment: process.env.NODE_ENV || 'development'
    });
});

// Swagger/OpenAPI setup
const swaggerSpec = swaggerJSDoc({
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'SayHello Service API',
      version: '1.0.0',
      description: 'Endpoints for the SayHello test service'
    },
    servers: [
      { url: `http://localhost:${PORT}`, description: 'Local' }
    ]
  },
  apis: []
});

// Manually define a few basic paths
swaggerSpec.paths = {
  '/': {
    post: {
      summary: 'Root endpoint (non-GET returns JSON)',
      responses: { '200': { description: 'OK' } }
    },
  },
  '/test': {
    get: { summary: 'Test endpoint', responses: { '200': { description: 'OK' } } },
    post: { summary: 'Test endpoint', responses: { '200': { description: 'OK' } } }
  },
  '/echo': {
    get: { summary: 'Echo endpoint', responses: { '200': { description: 'OK' } } },
    post: { summary: 'Echo endpoint', responses: { '200': { description: 'OK' } } }
  },
  '/health': {
    get: { summary: 'Service health', responses: { '200': { description: 'OK' } } }
  },
  '/metrics': {
    get: { summary: 'Metrics summary and time series', responses: { '200': { description: 'OK' } } }
  },
  '/metrics/insights': {
    get: { summary: 'Heuristic insights over recent requests', responses: { '200': { description: 'OK' } } }
  }
};

app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customCssUrl: '/swagger-theme.css',
  customSiteTitle: 'SayHello API Docs',
  customfavIcon: '/assets/logo.png'
}));

// Metrics endpoints
function buildMetricsPayload() {
  const nowSec = Math.floor(Date.now() / 1000);
  const last60 = [];
  for (let i = 59; i >= 0; i--) {
    const sec = nowSec - i;
    last60.push({ t: sec, rps: requestsPerSecond.get(sec) || 0 });
  }
  return {
    timestamp: getCurrentTime(),
    process: {
      uptimeSec: process.uptime(),
      pid: process.pid,
      node: process.version,
      memory: process.memoryUsage()
    },
    timeSeries: {
      seconds: timeSeries.seconds,
      last60RPS: last60
    },
    lastRequests: requestLog
  };
}

app.get('/metrics', (req, res) => {
  res.json(buildMetricsPayload());
});

app.get('/metrics/insights', (req, res) => {
  const recent = requestLog.slice(-100);
  const total = recent.length;
  const byStatus = recent.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
  const errors = Object.entries(byStatus).filter(([k]) => Number(k) >= 400).reduce((s, [,v]) => s + v, 0);
  const avgLatency = total ? recent.reduce((s, r) => s + r.durationMs, 0) / total : 0;
  const routes = recent.reduce((acc, r) => { const key = `${r.method} ${r.url.split('?')[0]}`; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
  const topRoutes = Object.entries(routes).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([route, count])=>({route, count}));
  const slow = recent.filter(r => r.durationMs >= (avgLatency * 2 || 200)).slice(0, 10);
  const rpsNow = requestsPerSecond.get(Math.floor(Date.now()/1000)) || 0;
  const rpsAvg = Array.from(requestsPerSecond.values()).reduce((s,v)=>s+v,0) / (requestsPerSecond.size || 1);
  const spike = rpsNow > (rpsAvg * 2 + 5);
  res.json({
    generatedAt: getCurrentTime(),
    summary: {
      totalRecent: total,
      errorRate: total ? +(errors/total*100).toFixed(2) : 0,
      avgLatencyMs: +avgLatency.toFixed(2),
      spikeDetected: spike
    },
    topRoutes,
    byStatus,
    slowExamples: slow
  });
});

app.use((req, res, next) => {
    const response = createResponse(req, `Catch-all endpoint hit at ${getCurrentTime()}`);
    res.json(response);
});

app.use((err, req, res, next) => {
    console.error('Error:', err);
    res.status(500).json({
        message: `Error occurred at ${getCurrentTime()}`,
        type: req.method,
        error: {
            message: err.message,
            stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
        },
        requestDetails: extractRequestDetails(req)
    });
});

app.listen(PORT, async () => {
    console.log(`
🚀 SayHello API Testing Server is running!
📡 Port: ${PORT}
🌐 Local: http://localhost:${PORT}
⏰ Started at: ${getCurrentTime()}

📋 Available endpoints:
   GET                      /            - Landing page (Material Design 3)
   GET                      /docs        - Swagger UI
   GET                      /monitor.html- Monitoring dashboard
   GET/POST/PUT/DELETE/etc. /           - JSON response for non-GET
   GET/POST/PUT/DELETE/etc. /test       - Test endpoint
   GET/POST/PUT/DELETE/etc. /echo       - Echo endpoint
   GET                      /health     - Health check
   GET                      /metrics    - Metrics JSON
   GET                      /metrics/insights - Insights JSON
   GET/POST/PUT/DELETE/etc. /*          - Catch-all (handles all other paths)

🔧 Features:
   ✅ All HTTP methods supported
   ✅ CORS enabled for frontend testing
   ✅ Request logging with Morgan
   ✅ Material Design 3 landing & monitor
   ✅ Detailed request/response data
   ✅ Authentication header capture
   ✅ Swagger/OpenAPI docs
   ✅ Built-in metrics and insights
   ✅ JSON/URL-encoded/text/raw body parsing
   ✅ Query parameters and headers capture
   ✅ Error handling
`);

    // Setup ngrok tunnel
    if (process.env.NGROK_AUTHTOKEN && process.env.NGROK_DOMAIN) {
        try {
            console.log('\n🔗 Setting up ngrok tunnel...');
            const listener = await ngrok.forward({
                addr: PORT,
                authtoken: process.env.NGROK_AUTHTOKEN,
                domain: process.env.NGROK_DOMAIN
            });
            console.log(`✅ ngrok tunnel established!`);
            console.log(`🌍 Public URL: ${listener.url()}`);
            console.log(`🔐 Custom Domain: ${process.env.NGROK_DOMAIN}\n`);
        } catch (error) {
            console.error('❌ ngrok tunnel failed:', error.message);
            console.log('⚠️  Server is still accessible locally at http://localhost:' + PORT + '\n');
        }
    } else {
        console.log('\n⚠️  ngrok not configured (missing NGROK_AUTHTOKEN or NGROK_DOMAIN in .env)');
        console.log('💡 Server is accessible locally only\n');
    }
});
