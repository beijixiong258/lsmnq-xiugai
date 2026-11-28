const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { roles, textFrom, identify, createRules } = require('./rules');
const { maskHeaders, describeBody, parseJson, responseView, createMonitor } = require('./monitor');

const ROOT = __dirname;
const HOST = '127.0.0.1';
const DEFAULT_PORT = 1145;
const DESKTOP = process.argv.includes('--desktop');
const DESKTOP_EXE = DESKTOP ? process.env.CHONGZHEN_GATEWAY_DESKTOP_EXE : undefined;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const LOG_DIR = path.join(DESKTOP_EXE ? process.env.CHONGZHEN_GATEWAY_USER_DATA : ROOT, 'logs');
const BODY_LIMIT = 64 * 1024 * 1024;
const ADMIN_LIMIT = 16 * 1024;
const MODEL_LIST_LIMIT = 4 * 1024 * 1024;
const hop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const files = {
  '/': ['index.html', 'text/html'],
  '/monitor': ['index.html', 'text/html'],
  '/settings': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
  '/logo.webp': ['logo.webp', 'image/webp'],
  '/home-bg.webp': ['home-bg.webp', 'image/webp'],
};
const applyRules = createRules(ROOT, path.join(DESKTOP_EXE ? path.dirname(DESKTOP_EXE) : ROOT, 'prompts'));
let config;
let monitor;
let activePort;

function problem(status, message) { return Object.assign(new Error(message), { status }); }

function validateBase(value) {
  if (typeof value !== 'string') throw problem(400, '请填写上游 Base URL。');
  let url;
  try { url = new URL(value.trim()); } catch { throw problem(400, '上游 Base URL 不是有效网址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw problem(400, '只支持不含账号、查询参数或片段的 HTTP(S) Base URL。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (/\/(?:chat\/completions|models)$/i.test(url.pathname)) throw problem(400, '只填 Base URL，不要附加 /chat/completions 或 /models。');
  return url.href.replace(/\/$/, '');
}

function validateKey(value) {
  if (typeof value !== 'string') throw problem(400, 'API Key 必须为文本。');
  const key = value.trim();
  if (/^Bearer\s/i.test(key) || key.length > 4096) throw problem(400, '请只填 Key 本身，不要附加 Bearer 前缀。');
  try { http.validateHeaderValue('Authorization', `Bearer ${key}`); } catch { throw problem(400, 'API Key 包含非法字符。'); }
  return key;
}

function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, '配置必须是 JSON 对象。');
  const upstreamBaseUrl = input.upstreamBaseUrl === '' ? '' : validateBase(input.upstreamBaseUrl);
  const apiKeyOverride = validateKey(input.apiKeyOverride ?? '');
  if (typeof input.modelOverride !== 'string' || input.modelOverride.length > 512) throw problem(400, '模型名称必须是 512 字符以内的文本。');
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw problem(400, '监听端口必须是 1 至 65535 的整数。');
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 3600000) throw problem(400, '请求超时必须是 1000 至 3600000 毫秒的整数。');
  return { upstreamBaseUrl, apiKeyOverride, modelOverride: input.modelOverride.trim(), port: input.port, timeoutMs: input.timeoutMs };
}

function validateHijackMode(mode) {
  if (!['passthrough', 'optimized', 'dictator'].includes(mode)) throw problem(400, '请选择有效的提示词档位。');
  return mode;
}

function desktopSettings(command, input) {
  return execFileSync(DESKTOP_EXE, [command], { input, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: 'pipe' });
}

function readConfig() {
  if (DESKTOP_EXE) {
    return desktopSettings('--read-settings') || fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8');
  }
  return fs.readFileSync(CONFIG_FILE, 'utf8');
}

function writeConfig(next) {
  if (DESKTOP_EXE) {
    desktopSettings('--write-settings', JSON.stringify(next));
    return;
  }
  const temporary = `${CONFIG_FILE}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, CONFIG_FILE);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function publicConfig() {
  const { apiKeyOverride, ...rest } = config;
  return {
    ...rest, activePort, hasApiKeyOverride: Boolean(apiKeyOverride),
    apiKeyMode: apiKeyOverride ? 'override' : 'passthrough',
    modelMode: config.modelOverride ? 'override' : 'passthrough',
    notice: activePort === config.port ? '' : `当前监听 ${activePort}。重启网关后将使用端口 ${config.port}，届时请更新游戏 API 地址。`,
  };
}

function checkSelf(base, ...ports) {
  const url = new URL(base);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (ports.includes(port) && (url.hostname === 'localhost' || url.hostname.startsWith('127.') || url.hostname === '[::1]' || url.hostname.startsWith('[::ffff:7f'))) {
    throw problem(400, '上游地址不能指向网关自己的监听端口。');
  }
}

function endpoint(base, route) {
  const target = new URL(base);
  target.pathname = target.pathname.replace(/\/+$/, '') + route.pathname.replace(/^\/v1(?=\/)/, '');
  target.search = route.search;
  return target;
}

function forwardedHeaders(headers) {
  const excluded = new Set([...hop, ...(headers.connection || '').split(',').map(s => s.trim().toLowerCase())]);
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !excluded.has(key)));
}

function flatten(headers) {
  return Object.entries(headers).flatMap(([name, value]) => Array.isArray(value) ? value.flatMap(v => [name, v]) : [name, String(value)]);
}

function readBytes(req, limit) {
  return new Promise((resolve, reject) => {
    let parts = [];
    let bytes = 0;
    let exceeded = false;
    function overflow() {
      exceeded = true;
      parts = [];
      reject(problem(413, `请求体超过 ${limit === ADMIN_LIMIT ? '16 KiB' : '64 MiB'}。`));
    }
    if (Number(req.headers['content-length']) > limit) overflow();
    req.on('data', chunk => {
      if (exceeded) return;
      bytes += chunk.length;
      if (bytes > limit) overflow();
      else parts.push(chunk);
    });
    req.once('end', () => { if (!exceeded) resolve(Buffer.concat(parts, bytes)); });
    req.once('aborted', () => reject(problem(400, '客户端提前断开。')));
    req.once('error', reject);
  });
}

const jsonHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
function sendJson(res, status, data) {
  const bytes = Buffer.from(JSON.stringify(data));
  const headers = { ...jsonHeaders, 'Content-Length': bytes.length };
  res.writeHead(status, headers);
  res.end(bytes);
  return { bytes, headers };
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) throw problem(415, '管理接口只接受 application/json。');
  const data = parseJson((await readBytes(req, ADMIN_LIMIT)).toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw problem(400, '请输入有效的 JSON 对象。');
  return data;
}

function upstreamError(message) { return { error: { message, type: 'local_gateway_error' } }; }

function relay(req, res, target, headers, body, timeoutMs) {
  return new Promise(resolve => {
    let upstream;
    let outgoing;
    let response;
    let finished = false;
    let timer;
    const chunks = [];
    const resume = () => upstream?.resume();
    const dropped = () => { if (!res.writableFinished) finish('客户端提前断开。', 499); };

    function finish(error = '', gatewayStatus = 502) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      res.off('close', dropped);
      res.off('drain', resume);
      if (error) {
        upstream?.destroy();
        outgoing?.destroy();
        if (res.headersSent) res.destroy();
        else if (!res.destroyed && gatewayStatus !== 499) {
          const { bytes, headers: sent } = sendJson(res, gatewayStatus, upstreamError(error));
          chunks.push(bytes);
          response = {
            source: 'gateway', statusCode: gatewayStatus, statusMessage: http.STATUS_CODES[gatewayStatus], httpVersion: req.httpVersion,
            headers: maskHeaders(flatten(sent)), contentType: sent['Content-Type'], trailers: [],
          };
        }
      }
      if (response) {
        response.body = describeBody(Buffer.concat(chunks), response.encoding);
        Object.assign(response, responseView(response.body, response.contentType));
      }
      resolve({ response: response || null, error, statusCode: response?.statusCode ?? gatewayStatus });
    }

    if (res.destroyed) return finish('客户端提前断开。', 499);
    res.on('close', dropped);
    res.on('drain', resume);
    try {
      const transport = target.protocol === 'https:' ? https : http;
      outgoing = transport.request(target, { method: req.method, headers }, incoming => {
        upstream = incoming;
        const { statusCode, statusMessage, httpVersion, rawHeaders, headers: received } = incoming;
        response = {
          source: 'upstream', statusCode, statusMessage, httpVersion, headers: maskHeaders(rawHeaders),
          contentType: received['content-type'] || '', encoding: received['content-encoding'], trailers: [],
        };
        incoming.on('error', () => finish('读取上游响应时连接中断。'));
        incoming.once('aborted', () => finish('上游响应提前断开。'));
        incoming.on('data', chunk => {
          chunks.push(chunk);
          if (!res.write(chunk)) incoming.pause();
        });
        incoming.once('end', () => {
          response.trailers = maskHeaders(incoming.rawTrailers);
          res.end();
          finish();
        });
        const outHeaders = forwardedHeaders(received);
        if (req.headers.origin) {
          outHeaders['access-control-allow-origin'] = req.headers.origin;
          outHeaders['access-control-allow-credentials'] = 'true';
          outHeaders['vary'] = outHeaders['vary'] ? `${outHeaders['vary']}, Origin` : 'Origin';
        }
        res.writeHead(statusCode, statusMessage, outHeaders);
        res.flushHeaders();
      });
      outgoing.on('error', error => finish(`连接上游失败（${error.code || '请求错误'}）。`));
      outgoing.once('upgrade', (_, socket) => {
        socket.destroy();
        finish('上游返回了不支持的协议升级。');
      });
      timer = setTimeout(() => finish(`超过上游请求时限（${timeoutMs} 毫秒）。`, 504), timeoutMs);
      outgoing.end(body.length ? body : undefined);
    } catch { finish('无法发起上游请求，请检查地址和请求头。'); }
  });
}

function respondShortCircuit(req, res, model, stream, content) {
  const completionId = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
  const created = Math.floor(Date.now() / 1000);
  const outHeaders = stream
    ? { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
    : { ...jsonHeaders };
  if (req.headers.origin) {
    outHeaders['access-control-allow-origin'] = req.headers.origin;
    outHeaders['access-control-allow-credentials'] = 'true';
    outHeaders['vary'] = outHeaders['vary'] ? `${outHeaders['vary']}, Origin` : 'Origin';
  }
  let bytes;
  if (stream) {
    const chunk1 = {
      id: completionId, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { role: 'assistant', content }, logprobs: null, finish_reason: null }],
    };
    const chunk2 = {
      id: completionId, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: 'stop' }],
    };
    bytes = Buffer.from(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`);
  } else {
    bytes = Buffer.from(JSON.stringify({
      id: completionId, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content }, logprobs: null, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  }
  outHeaders['Content-Length'] = bytes.length;
  res.writeHead(200, outHeaders);
  res.end(bytes);
  const body = describeBody(bytes, 'identity');
  const response = {
    source: 'gateway', statusCode: 200, statusMessage: http.STATUS_CODES[200], httpVersion: req.httpVersion,
    headers: maskHeaders(flatten(outHeaders)), contentType: outHeaders['Content-Type'], trailers: [], body,
  };
  Object.assign(response, responseView(body, response.contentType));
  return { response, error: '', statusCode: 200 };
}

async function proxy(req, res, route) {
  const now = performance.now();
  const startedAt = new Date().toISOString();
  const settings = config;
  const originalBytes = await readBytes(req, BODY_LIMIT);
  const originalBody = describeBody(originalBytes, req.headers['content-encoding']);
  const original = parseJson(originalBody.text);
  const object = original && typeof original === 'object' && !Array.isArray(original);
  const identity = identify(original);
  let { body: toSend, result: rule, shortCircuit } = applyRules(original, identity, settings.hijackMode);
  const modelOverride = Boolean(object && settings.modelOverride && original.model !== settings.modelOverride);
  if (modelOverride) toSend = { ...toSend, model: settings.modelOverride };
  if (shortCircuit) {
    const model = typeof toSend?.model === 'string' && toSend.model ? toSend.model : 'gateway-local';
    const player = Array.isArray(original?.messages) ? [...original.messages].reverse().find(msg => msg?.role === 'user') : null;
    const brief = textFrom(player?.content).replace(/\s+/g, ' ').trim();
    const record = {
      id: randomUUID(), startedAt, role: roles[identity.role], roleId: identity.role, phase: identity.phase || '',
      summary: brief ? brief.slice(0, 180) : `${req.method} ${route.pathname}${player ? ' · 非文本玩家消息' : ''}`,
      model, modelOverride, keyOverride: false,
      hijackMode: settings.hijackMode, mode: rule.mode, changed: rule.changed, rule, statusCode: null, durationMs: null, state: 'pending', target: 'local://short-circuit',
      response: null, responseType: null, error: '',
      original: { method: req.method, target: req.url, url: `http://${req.headers.host}${req.url}`, httpVersion: req.httpVersion,
        headers: maskHeaders(req.rawHeaders), body: originalBody },
      forwarded: { method: req.method, url: 'local://short-circuit', headers: [], sameBody: true, body: null },
    };
    const version = monitor.begin(record);
    const outcome = respondShortCircuit(req, res, model, Boolean(original?.stream), shortCircuit.content);
    Object.assign(record, outcome, {
      state: 'done',
      responseType: outcome.response?.format ?? null,
      durationMs: Math.round(performance.now() - now),
      endedAt: new Date().toISOString(),
    });
    await monitor.finish(record, version);
    return;
  }
  if (!settings.upstreamBaseUrl) throw problem(503, '请先在上游配置中填写并保存 Base URL。');
  const target = endpoint(settings.upstreamBaseUrl, route);
  checkSelf(settings.upstreamBaseUrl, activePort);
  const isDeepSeek = target.hostname === 'deepseek.com' || target.hostname.endsWith('.deepseek.com') ||
    (typeof toSend?.model === 'string' && toSend.model.toLowerCase().includes('deepseek'));
  const toolChoiceCompat = Boolean(
    object && isDeepSeek && toSend && Object.hasOwn(toSend, 'tool_choice') &&
    toSend.tool_choice !== 'auto' && toSend.tool_choice !== 'none'
  );
  const thinkingOff = Boolean(object && isDeepSeek && toSend && toSend.thinking?.type !== 'disabled');
  if (toolChoiceCompat || thinkingOff) {
    toSend = {
      ...toSend,
      ...(toolChoiceCompat ? { tool_choice: 'auto' } : {}),
      ...(thinkingOff ? { thinking: { type: 'disabled' } } : {}),
    };
  }
  const bodyChanged = rule.changed || modelOverride || toolChoiceCompat || thinkingOff;
  const outBytes = bodyChanged ? Buffer.from(JSON.stringify(toSend)) : originalBytes;
  const headers = forwardedHeaders(req.headers);
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  for (const k of Object.keys(headers)) {
    if (k.startsWith('sec-fetch-') || k.startsWith('sec-ch-ua')) delete headers[k];
  }
  if (bodyChanged) {
    for (const name of ['content-encoding', 'content-md5', 'digest', 'content-digest']) delete headers[name];
    headers['content-type'] = 'application/json; charset=utf-8';
  }
  if (headers['content-length'] !== undefined || outBytes.length) headers['content-length'] = outBytes.length;
  if (settings.apiKeyOverride) headers.authorization = `Bearer ${settings.apiKeyOverride}`;
  const player = Array.isArray(original?.messages) ? [...original.messages].reverse().find(msg => msg?.role === 'user') : null;
  const brief = textFrom(player?.content).replace(/\s+/g, ' ').trim();
  const record = {
    id: randomUUID(), startedAt, role: roles[identity.role], roleId: identity.role, phase: identity.phase || '',
    summary: brief ? brief.slice(0, 180) : `${req.method} ${route.pathname}${player ? ' · 非文本玩家消息' : ''}`,
    model: typeof toSend?.model === 'string' ? toSend.model : '', modelOverride, keyOverride: Boolean(settings.apiKeyOverride),
    hijackMode: settings.hijackMode, mode: rule.mode, changed: rule.changed, rule, statusCode: null, durationMs: null, state: 'pending', target: target.href,
    response: null, responseType: null, error: '',
    original: { method: req.method, target: req.url, url: `http://${req.headers.host}${req.url}`, httpVersion: req.httpVersion,
      headers: maskHeaders(req.rawHeaders), body: originalBody },
    forwarded: { method: req.method, url: target.href, headers: maskHeaders(flatten({ ...headers, host: target.host })),
      sameBody: !bodyChanged, body: bodyChanged ? describeBody(outBytes) : null },
  };
  const version = monitor.begin(record);
  const outcome = await relay(req, res, target, headers, outBytes, settings.timeoutMs);
  Object.assign(record, outcome, {
    state: outcome.error || outcome.statusCode >= 400 ? 'failed' : 'done',
    responseType: outcome.response?.format ?? null,
    durationMs: Math.round(performance.now() - now),
    endedAt: new Date().toISOString(),
  });
  await monitor.finish(record, version);
}

async function save(req, res) {
  const input = await readJson(req);
  const base = validateBase(input.upstreamBaseUrl);
  if (!['passthrough', 'override'].includes(input.apiKeyMode) || !['passthrough', 'override'].includes(input.modelMode)) throw problem(400, '请选择有效的 Key 和模型策略。');
  let key = '';
  if (input.apiKeyMode === 'override') {
    key = validateKey(input.apiKeyOverride ?? '');
    if (!key && base === config.upstreamBaseUrl) key = config.apiKeyOverride;
    if (!key) throw problem(400, '覆盖模式需要 API Key；切换上游也需重新填写 Key。');
  }
  const model = input.modelMode === 'override' && typeof input.modelOverride === 'string' ? input.modelOverride.trim() : '';
  if (input.modelMode === 'override' && !model) throw problem(400, '模型覆盖模式需要填写模型名称。');
  const next = validateConfig({ ...input, upstreamBaseUrl: base, apiKeyOverride: key, modelOverride: model });
  checkSelf(base, activePort, next.port);
  next.hijackMode = config.hijackMode;
  writeConfig(next);
  config = next;
  sendJson(res, 200, publicConfig());
}

async function testUpstream(req, res) {
  const input = await readJson(req);
  const base = validateBase(input.upstreamBaseUrl);
  checkSelf(base, activePort);
  const listModels = input.listModels === true;
  const useSavedKey = listModels && input.useSavedKey === true && base === config.upstreamBaseUrl;
  const key = validateKey(input.testKey ?? '') || (useSavedKey ? config.apiKeyOverride : '');
  const target = endpoint(base, { pathname: '/models', search: '' });
  const now = performance.now();
  const result = await new Promise(resolve => {
    const transport = target.protocol === 'https:' ? https : http;
    const outgoing = transport.request(target, { method: 'GET', headers: key ? { Authorization: `Bearer ${key}` } : {} }, async incoming => {
      const { statusCode } = incoming;
      const response = { reachable: true, statusCode };
      try {
        if (listModels && statusCode >= 200 && statusCode < 300) {
          const bytes = await readBytes(incoming, MODEL_LIST_LIMIT);
          const items = parseJson(describeBody(bytes, incoming.headers['content-encoding']).text)?.data;
          if (!Array.isArray(items)) {
            response.modelError = '上游没有返回可识别的模型列表。';
          } else {
            const ids = items.map(item => typeof item?.id === 'string' ? item.id.trim() : '');
            response.models = [...new Set(ids.filter(id => id && id.length <= 512))];
          }
        }
      } catch (error) {
        response.modelError = error.status === 413 ? '上游模型列表超过 4 MiB。' : '未能完整读取上游模型列表。';
      } finally {
        clearTimeout(timer);
        incoming.destroy();
      }
      resolve(response);
    });
    const timer = setTimeout(() => outgoing.destroy(Object.assign(new Error(), { code: 'ETIMEDOUT' })), 10000);
    outgoing.on('error', error => {
      clearTimeout(timer);
      resolve({ reachable: false, error: error.code || '连接失败' });
    });
    outgoing.end();
  });
  sendJson(res, 200, { ...result, attemptedWithKey: Boolean(key), url: target.href, durationMs: Math.round(performance.now() - now) });
}

async function routeServer(req, res) {
  const host = (req.headers.host || `${HOST}:${activePort}`).toLowerCase();
  if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw problem(400, '请求路径无效。');
  const route = new URL(req.url, `http://${host}`);
  const name = route.pathname;
  const method = req.method;
  if (Object.hasOwn(files, name) && ['GET', 'HEAD'].includes(method)) {
    const [file, type] = files[name];
    const content = await fs.promises.readFile(path.join(ROOT, 'web', file));
    res.writeHead(200, {
      'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type,
      'Content-Length': content.length, 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    });
    return res.end(method === 'HEAD' ? undefined : content);
  }
  if (name === '/admin/config' && method === 'GET') return sendJson(res, 200, publicConfig());
  if (name === '/admin/config' && method === 'PUT') return save(req, res);
  if (name === '/admin/mode' && method === 'POST') {
    const { hijackMode } = await readJson(req);
    const next = { ...config, hijackMode: validateHijackMode(hijackMode) };
    writeConfig(next);
    config = next;
    return sendJson(res, 200, publicConfig());
  }
  if (name === '/admin/test' && method === 'POST') return testUpstream(req, res);
  if (name === '/admin/events' && method === 'GET') return monitor.subscribe(res);
  if (name === '/admin/logs' && method === 'GET') {
    const role = route.searchParams.get('role') || '';
    if (role && !Object.hasOwn(roles, role)) throw problem(400, '角色筛选值无效。');
    const offset = Math.max(0, Math.min(Number.parseInt(route.searchParams.get('offset'), 10) || 0, Number.MAX_SAFE_INTEGER));
    const limit = Math.min(100, Math.max(1, Number.parseInt(route.searchParams.get('limit'), 10) || 50));
    const result = monitor.list(role ? roles[role] : '', (route.searchParams.get('q') || '').slice(0, 250), offset, limit);
    return sendJson(res, 200, result);
  }
  if (name === '/admin/logs' && method === 'DELETE') {
    await monitor.clear();
    return sendJson(res, 200, { cleared: true, total: 0 });
  }
  const log = /^\/admin\/logs\/([a-f0-9-]{36})$/i.exec(name);
  if (log && method === 'GET') {
    const result = await monitor.detail(log[1]);
    if (!result) throw problem(404, '这条记录不存在或已清空。');
    return sendJson(res, 200, result);
  }
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Authorization, Content-Type',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }
  return proxy(req, res, route);
}

const server = http.createServer((req, res) => {
  routeServer(req, res).catch(error => {
    if (!error.status) console.error(`网关内部错误：${error.code || error.name}`);
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else sendJson(res, error.status || 500, upstreamError(error.status ? error.message : '网关发生内部错误，请查看控制台。'));
  });
});

function listen(port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      server.on('error', error => console.error(`监听失败：${error.code || error.name}`));
      resolve();
    });
  });
}

if (DESKTOP) {
  const stop = () => {
    if (!server.listening) return process.exit(0);
    monitor.disconnect();
    server.close();
    server.closeAllConnections();
    // 桌面进程退出时管道收到 EOF，先收尾，最多等待短暂的日志写入。
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.stdin.once('end', stop);
  process.stdin.once('error', stop);
  process.stdin.resume();
}

async function main() {
  try {
    const input = JSON.parse(readConfig().replace(/^\uFEFF/, ''));
    if (input && input.port === undefined) input.port = DEFAULT_PORT;
    config = validateConfig(input);
    const { hijackMode = 'passthrough' } = input;
    config.hijackMode = validateHijackMode(hijackMode);
  } catch (error) {
    const detail = error.status ? error.message : error.code || (DESKTOP_EXE ? '请检查 Windows 用户设置。' : '请检查 JSON 格式。');
    throw new Error(`${DESKTOP_EXE ? '网关配置' : 'config.json'} 无法加载：${detail}`);
  }
  activePort = config.port;
  if (config.upstreamBaseUrl) checkSelf(config.upstreamBaseUrl, activePort);
  monitor = await createMonitor(LOG_DIR);
  try { await listen(activePort); }
  catch (error) {
    const advice = DESKTOP_EXE ? '若端口已被占用，请释放端口后重启网关。' : '请修改 config.json 中的 port。';
    throw new Error(`无法在本机监听 ${activePort}（${error.code}）。${advice}`);
  }
  const address = `http://${HOST}:${activePort}`;
  console.log(`\n白龙娘陪你玩游戏\n  首页：${address}/\n  实时监控：${address}/monitor\n  上游配置：${address}/settings\n  游戏 API：${address}/v1\n  ${DESKTOP ? '关闭桌面窗口停止。' : '按 Ctrl+C 停止。'}\n`);
  if (DESKTOP) console.log(`@CHONGZHEN_PORT ${activePort}`);
}

main().catch(error => {
  console.error(`网关启动失败：${error.message}`);
  if (DESKTOP) process.stdin.destroy();
  process.exitCode = 1;
});
