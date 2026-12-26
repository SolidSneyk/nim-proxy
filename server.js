const express = require('express');
const axios = require('axios');
const app = express();

// ---------------------------------------------------------------------------
// CORS primero: así, incluso si algo falla después, la respuesta lleva las
// cabeceras CORS y el navegador puede leer el error real.
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] || 'Content-Type, Authorization'
  );
  res.header('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Repara un JSON con comillas "sueltas" dentro de los textos (lo que manda Chub
// a veces). Solo se usa si el JSON normal falla.
function repairJson(s) {
  let out = '';
  let inStr = false;
  let strStart = 0;
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const c = s[i];
    if (!inStr) {
      out += c;
      if (c === '"') { inStr = true; strStart = out.length; }
      continue;
    }
    if (c === '\\') {
      out += c + (i + 1 < n ? s[i + 1] : '');
      i++;
      continue;
    }
    if (c === '"') {
      const rest = s.slice(i + 1, i + 60);
      const content = out.slice(strStart);
      const endsString =
        /^\s*(,\s*("|\{|\[|-?\d|true|false|null)|\}|\]|$)/.test(rest) ||
        (/^\s*:/.test(rest) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(content));
      if (endsString) { out += c; inStr = false; }
      else { out += '\\"'; }
      continue;
    }
    if (c === '\n') { out += '\\n'; continue; }
    if (c === '\r') { out += '\\r'; continue; }
    if (c === '\t') { out += '\\t'; continue; }
    out += c;
  }
  return out;
}

// Lee el cuerpo como texto y lo convierte a JSON (reparándolo si hace falta).
app.use(express.text({ type: () => true, limit: '20mb' }));
app.use((req, res, next) => {
  if (typeof req.body !== 'string') { req.body = req.body || {}; return next(); }
  const raw = req.body;
  if (!raw.trim()) { req.body = {}; return next(); }
  try {
    req.body = JSON.parse(raw);
    return next();
  } catch (e1) {
    try {
      req.body = JSON.parse(repairJson(raw));
      console.log('  JSON roto reparado automáticamente (comillas sin escapar)');
      return next();
    } catch (e2) {
      const m = /position (\d+)/.exec(e1.message || '');
      let ctx = '';
      if (m) {
        const pos = parseInt(m[1], 10);
        ctx = JSON.stringify(raw.slice(Math.max(0, pos - 80), pos + 80));
      }
      console.error('JSON inválido y no se pudo reparar | largo:', raw.length, '| cerca del error:', ctx);
      return res.status(400).json({
        error: { message: 'Invalid JSON body sent by the client', type: 'invalid_request_error' }
      });
    }
  }
});

// Registro simple de peticiones (pestaña Logs gratuita de Render).
// No muestra la API key ni el contenido de los mensajes.
app.use((req, res, next) => {
  const model = req.body && req.body.model ? ` model=${req.body.model}` : '';
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}${model}`);
  res.on('finish', () => {
    console.log(`  -> ${req.method} ${req.url} respondió ${res.statusCode}`);
  });
  next();
});

// ---------------------------------------------------------------------------
// Modelos. IDs EXACTOS de build.nvidia.com; si alguno da 404, corrígelo aquí.
// Los Llama 3.x y Mixtral se quitaron porque NVIDIA los retiró del nivel gratis.
// ---------------------------------------------------------------------------
const MODEL_IDS = [
  'moonshotai/kimi-k3.1-pro',
  'z-ai/glm-5.3-flash',
  'deepseek-ai/deepseek-v4.1-flash',
  'deepseek-ai/deepseek-v4-pro',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3-super-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'minimaxai/minimax-m3.1-flash',
  'mistralai/mistral-large-4-1t-a52b'
];

// Modelo de respaldo: se usa si el cliente (por ejemplo Chub) manda un nombre
// que no es un ID de NVIDIA (sin "/"), como "gpt-4o".
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'moonshotai/kimi-k3.1-pro';

const NIM_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const RETRYABLE = new Set([429, 502, 503, 504]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lee el cuerpo de un error de NVIDIA (puede venir como stream, texto u objeto)
async function readErrorBody(data) {
  if (data && typeof data.pipe === 'function') {
    return new Promise((resolve) => {
      let body = '';
      data.on('data', (chunk) => { body += chunk.toString(); });
      data.on('end', () => resolve(body));
      data.on('error', () => resolve(body));
    });
  }
  if (typeof data === 'string') return data;
  try { return JSON.stringify(data); } catch (e) { return ''; }
}

// Envía la petición a NVIDIA.
//  - Si responde 400 con "`X` is fixed at Y", corrige el parámetro y reintenta.
//  - Si responde 429/502/503/504 (saturación), reintenta hasta 2 veces.
async function postToNim(body, apiKey, stream) {
  const fixed = new Set();
  let retries = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    const t0 = Date.now();
    try {
      const response = await axios.post(NIM_URL, body, {
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...(stream ? { 'Accept': 'text/event-stream' } : {})
        },
        responseType: stream ? 'stream' : 'json'
      });
      console.log(`  NVIDIA respondió ${response.status} en ${Date.now() - t0} ms`);
      return response;
    } catch (error) {
      if (!error.response) throw error;
      const status = error.response.status;
      console.log(`  NVIDIA respondió ${status} en ${Date.now() - t0} ms`);

      const raw = await readErrorBody(error.response.data);

      if (RETRYABLE.has(status) && retries < 2) {
        retries++;
        console.log(`  reintento ${retries} por error ${status}`);
        await sleep(1500 * retries);
        continue;
      }

      if (status === 400) {
        const m = raw.match(/`([a-z_]+)` is fixed at ([-\d.]+)/i);
        if (m && !fixed.has(m[1])) {
          fixed.add(m[1]);
          console.log(`  auto-fix: ${m[1]} -> ${m[2]}`);
          body[m[1]] = Number(m[2]);
          continue;
        }
      }

      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) {
        parsed = { error: { message: raw || 'Upstream error', type: 'upstream_error' } };
      }
      error.upstream = { status, data: parsed };
      throw error;
    }
  }
  throw new Error('Demasiados reintentos al corregir parámetros');
}

// Lee el stream (SSE) de NVIDIA y lo junta en una sola respuesta tipo OpenAI.
// Solo interpreta las líneas con texto final, motivo de fin o uso de tokens;
// las de "razonamiento" se saltan.
function streamToJson(stream, onActivity) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let content = '';
    let finish = null;
    let id = null;
    let modelName = null;
    let created = null;
    let usage = null;
    let reasoningApprox = 0;

    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      onActivity();
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;

        const hasContent = data.includes('"content":"');
        const hasFinish = data.includes('"finish_reason":"');
        const hasUsage = data.includes('"usage":{');
        if (!hasContent && !hasFinish && !hasUsage) {
          if (data.includes('"reasoning')) reasoningApprox += data.length;
          continue;
        }
        let obj;
        try { obj = JSON.parse(data); } catch (e) { continue; }
        id = id || obj.id;
        modelName = modelName || obj.model;
        created = created || obj.created;
        const ch = obj.choices && obj.choices[0];
        if (ch) {
          if (ch.delta && typeof ch.delta.content === 'string') content += ch.delta.content;
          if (ch.finish_reason) finish = ch.finish_reason;
        }
        if (obj.usage) usage = obj.usage;
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      const result = {
        id: id || 'chatcmpl-proxy',
        object: 'chat.completion',
        created: created || Math.floor(Date.now() / 1000),
        model: modelName || 'nvidia-nim',
        choices: [{
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: finish || 'stop'
        }]
      };
      if (usage) result.usage = usage;
      resolve({ result, contentChars: content.length, reasoningApprox, finish: finish || 'stop' });
    });
  });
}

// Health check endpoint
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    message: 'NVIDIA NIM to OpenAI API Proxy',
    endpoints: {
      chat: '/v1/chat/completions',
      models: '/v1/models'
    }
  });
});

// Models endpoint
app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: MODEL_IDS.map((id) => ({
      id,
      object: 'model',
      created: 1686935002,
      owned_by: 'nvidia'
    }))
  });
});

// Main chat completions endpoint
app.post('/v1/chat/completions', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: { message: 'Missing or invalid Authorization header', type: 'invalid_request_error' }
      });
    }

    const apiKey = authHeader.substring(7);
    const { messages, model, stream, temperature, max_tokens, top_p, frequency_penalty, presence_penalty } = req.body;

    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({
        error: { message: 'Messages array is required', type: 'invalid_request_error' }
      });
    }

    // Si el modelo trae "/" se respeta (ID real de NVIDIA). Si no, se usa el de respaldo.
    const nimModel = (model && model.includes('/')) ? model : DEFAULT_MODEL;
    const clientWantsStream = !!stream;

    const nimRequest = {
      model: nimModel,
      messages: messages,
      temperature: temperature !== undefined ? temperature : 0.7,
      top_p: top_p !== undefined ? top_p : 1,
      max_tokens: max_tokens !== undefined ? max_tokens : 1024,
      stream: true // siempre en stream hacia NVIDIA: evita cortes por respuestas lentas
    };
    if (frequency_penalty !== undefined) nimRequest.frequency_penalty = frequency_penalty;
    if (presence_penalty !== undefined) nimRequest.presence_penalty = presence_penalty;

    // Kimi K3.1 Pro: top_p fijo en 0.95 y penalizaciones en 0.
    const modelLower = nimModel.toLowerCase();
    if (modelLower.includes('kimi-k3')) {
      nimRequest.top_p = 0.95;
      delete nimRequest.frequency_penalty;
      delete nimRequest.presence_penalty;
    }
    // Modelos de razonamiento (Kimi K3 y GLM-5.3): mínimo de tokens para que no se
    // gasten todos pensando y la respuesta llegue vacía o cortada.
    if (modelLower.includes('kimi-k3') || modelLower.includes('glm-5.3')) {
      const minTokens = parseInt(process.env.KIMI_MIN_TOKENS || '8000', 10);
      if (!nimRequest.max_tokens || nimRequest.max_tokens < minTokens) {
        nimRequest.max_tokens = minTokens;
      }
    }

    console.log(
      '  params:',
      JSON.stringify({
        model: nimModel,
        temperature: nimRequest.temperature,
        top_p: nimRequest.top_p,
        max_tokens: nimRequest.max_tokens,
        cliente_stream: clientWantsStream,
        n_messages: messages.length,
        roles: messages.map((m) => m.role).join(',')
      })
    );

    // Si el cliente NO pidió stream y NVIDIA tarda en responder (cola), se abre la
    // respuesta con espacios en blanco (JSON válido) para que el navegador no
    // cierre la conexión por inactividad. Si luego hay un error, se entrega como
    // JSON dentro de esa misma respuesta.
    const keepAfterMs = parseInt(process.env.KEEPALIVE_AFTER_MS || '15000', 10);
    let committed = false;
    let keepTimer = null;
    const stopKeep = () => {
      if (keepTimer) { clearTimeout(keepTimer); clearInterval(keepTimer); keepTimer = null; }
    };
    if (!clientWantsStream) {
      keepTimer = setTimeout(() => {
        committed = true;
        res.status(200);
        res.setHeader('Content-Type', 'application/json');
        res.write(' ');
        keepTimer = setInterval(() => { try { res.write(' '); } catch (e) { /* ignorar */ } }, 10000);
      }, keepAfterMs);
    }

    let response;
    try {
      response = await postToNim(nimRequest, apiKey, true);
    } catch (e) {
      stopKeep();
      if (committed) {
        let data = e.upstream ? e.upstream.data : null;
        if (!data && e.response) {
          const raw = await readErrorBody(e.response.data);
          try { data = JSON.parse(raw); } catch (e2) {
            data = { error: { message: raw || 'Upstream error', type: 'upstream_error' } };
          }
        }
        if (!data) data = { error: { message: e.message || 'Upstream error', type: 'upstream_error' } };
        console.error('NVIDIA respondió con error (tras espera):',
          e.response ? e.response.status : '-', JSON.stringify(data).slice(0, 1500));
        res.end(JSON.stringify(data));
        return;
      }
      throw e;
    }
    stopKeep();

    if (clientWantsStream) {
      // El cliente pidió stream: se reenvía tal cual.
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      response.data.pipe(res);
      return;
    }

    // El cliente NO pidió stream: se junta todo y se responde como JSON normal.
    // Mientras tanto se envían espacios en blanco (JSON válido) para que la
    // conexión no se corte por inactividad.
    if (!committed) {
      res.status(200);
      res.setHeader('Content-Type', 'application/json');
      res.write(' ');
    }
    let last = Date.now();
    try {
      const agg = await streamToJson(response.data, () => {
        const now = Date.now();
        if (now - last > 5000) { last = now; res.write(' '); }
      });
      console.log(
        '  resultado:',
        JSON.stringify({
          finish_reason: agg.finish,
          content_chars: agg.contentChars,
          reasoning_bytes_aprox: agg.reasoningApprox
        })
      );
      res.end(JSON.stringify(agg.result));
    } catch (e) {
      console.error('Error leyendo la respuesta de NVIDIA:', e && e.message);
      res.end(JSON.stringify({
        error: { message: (e && e.message) || 'Upstream error', type: 'upstream_error' }
      }));
    }
  } catch (error) {
    console.error('Error proxying request:', error.message);

    if (res.headersSent) {
      try { res.end(); } catch (e) { /* ignorar */ }
      return;
    }

    if (error.response) {
      const status = error.response.status;
      let data = error.upstream ? error.upstream.data : null;
      if (!data) {
        const raw = await readErrorBody(error.response.data);
        try { data = JSON.parse(raw); } catch (e) {
          data = { error: { message: raw || 'Upstream error', type: 'upstream_error' } };
        }
      }
      console.error('NVIDIA respondió con error:', status, JSON.stringify(data).slice(0, 1500));
      return res.status(status).json(data);
    }

    res.status(500).json({
      error: {
        message: error.message || 'Internal server error',
        type: 'server_error'
      }
    });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (res.headersSent) return;
  res.status(500).json({
    error: {
      message: 'Internal server error',
      type: 'server_error'
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`NVIDIA NIM Proxy Server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/`);
  console.log(`Chat endpoint: http://localhost:${PORT}/v1/chat/completions`);
});
