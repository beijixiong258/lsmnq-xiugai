const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { textFrom } = require('./rules');

const decompressors = new Map([
  ['gzip', zlib.gunzipSync],
  ['x-gzip', zlib.gunzipSync],
  ['br', zlib.brotliDecompressSync],
  ['deflate', zlib.inflateSync],
  ['zstd', zlib.zstdDecompressSync],
]);

function maskHeaders(raw) {
  const hidden = /authorization|cookie|(^|-)(?:api-?key|access-?token|auth-?token|secret)(?:-|$)/i;
  const result = [];
  for (let i = 0; i < raw.length; i += 2) result.push([raw[i], hidden.test(raw[i]) ? '【已隐藏】' : raw[i + 1]]);
  return result;
}

function describeBody(buffer, encodingHeader) {
  const encoding = encodingHeader || 'identity';
  const body = { bytes: buffer.length, encoding, text: '' };
  if (!buffer.length) return body;
  let decoded = buffer;
  try {
    if (encoding.toLowerCase() !== 'identity') body.wireBase64 = buffer.toString('base64');
    for (const coding of encoding.toLowerCase().split(',').map(s => s.trim()).filter(Boolean).reverse()) {
      if (coding === 'identity') continue;
      const decompress = decompressors.get(coding);
      if (!decompress) throw new Error('编码不支持');
      decoded = decompress(decoded, { maxOutputLength: 128 * 1024 * 1024 });
    }
    body.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decoded);
  } catch {
    body.text = null;
    body.wireBase64 ??= buffer.toString('base64');
    body.note = '不能解码为 UTF-8 文本；已保留原始字节（Base64）。';
  }
  return body;
}

function parseJson(text) {
  if (typeof text !== 'string' || !text) return null;
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
}

function responseView(body, contentType) {
  const choices = new Map();
  function add(payload) {
    if (!Array.isArray(payload?.choices)) return;
    for (const [i, choice] of payload.choices.entries()) {
      if (!choice || typeof choice !== 'object') continue;
      const index = Number.isInteger(choice.index) ? choice.index : i;
      let item = choices.get(index);
      if (!item) {
        item = { index, content: '', reasoning_content: '', finish_reason: null };
        choices.set(index, item);
      }
      const part = choice.delta ?? choice.message ?? choice;
      item.content += textFrom(part.content ?? choice.text);
      item.reasoning_content += textFrom(part.reasoning_content);
      if (typeof choice.finish_reason === 'string') item.finish_reason = choice.finish_reason;
    }
  }
  if (typeof body.text !== 'string') return { format: 'binary', assembled: [] };
  const isSse = /^text\/event-stream(?:\s*;|\s*$)/i.test(contentType || '');
  let details;
  if (isSse) {
    details = { format: 'sse', eventCount: 0, unparsedEvents: 0, done: false };
    let fields = [];
    function event() {
      if (!fields.length) return;
      const data = fields.join('\n');
      fields = [];
      details.eventCount++;
      if (data.trim() === '[DONE]') return void (details.done = true);
      const payload = parseJson(data);
      if (payload === null) details.unparsedEvents++;
      else add(payload);
    }
    for (const line of body.text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
      if (!line) event();
      else if (line === 'data') fields.push('');
      else if (line.startsWith('data:')) fields.push(line.slice(5).replace(/^ /, ''));
    }
    event();
  } else {
    const payload = parseJson(body.text);
    if (payload !== null) add(payload);
    details = { format: payload !== null || /\bjson\b/i.test(contentType || '') ? 'json' : body.bytes ? 'text' : 'empty' };
  }
  return { ...details, assembled: [...choices.values()].sort((a, b) => a.index - b.index) };
}

function restoreZstdResponse(record) {
  const response = record.response;
  const body = response?.body;
  if (!zlib.zstdDecompressSync || body?.text !== null || typeof body.wireBase64 !== 'string'
      || !/(?:^|,)\s*zstd\s*(?:,|$)/i.test(body.encoding)) return record;

  const bytes = Buffer.from(body.wireBase64, 'base64');
  if (!bytes.length || bytes.length !== body.bytes) return record;
  const decoded = describeBody(bytes, body.encoding);
  if (decoded.text === null) return record;

  const view = responseView(decoded, response.contentType);
  Object.assign(response, { body: decoded }, view);
  record.responseType = view.format;
  return record;
}

function summary(record) {
  const { id, startedAt, role, roleId, phase, summary, model, hijackMode, mode, changed, keyOverride, modelOverride, statusCode,
    durationMs, state, target, responseType, error } = record;
  return { id, startedAt, role, roleId, phase, summary, model, hijackMode, mode, changed, keyOverride, modelOverride, statusCode,
    durationMs, state, target, responseType, error };
}

async function createMonitor(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'requests.jsonl');
  await (await fs.promises.open(file, 'a')).close();
  const index = new Map();
  const active = new Map();
  const listeners = new Set();
  let offset = 0;
  let generation = 0;
  let warning = '';
  let queue = Promise.resolve();

  // 只索引历史摘要和字节位置，查看详情时才读取一整行。
  let pieces = [];
  let length = 0;
  function indexLine() {
    if (length) {
      try {
        const record = JSON.parse(Buffer.concat(pieces, length).toString('utf8'));
        if (typeof record?.id !== 'string' || typeof record.startedAt !== 'string') throw new Error();
        index.set(record.id, { start: offset, length, summary: summary(record) });
      } catch { warning = '已忽略一条无法读取的历史日志。'; }
    }
    offset += length + 1;
    pieces = [];
    length = 0;
  }
  for await (const chunk of fs.createReadStream(file)) {
    let start = 0;
    for (let nl; (nl = chunk.indexOf(10, start)) !== -1; start = nl + 1) {
      pieces.push(chunk.subarray(start, nl));
      length += nl - start;
      indexLine();
    }
    if (start < chunk.length) {
      pieces.push(chunk.subarray(start));
      length += chunk.length - start;
    }
  }
  if (length) {
    // 非正常退出留下的尾行与下一次正常写入隔开。
    await fs.promises.appendFile(file, '\n');
    indexLine();
  }

  function enqueue(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }
  function push(res, frame) {
    if (res.destroyed || res.writableEnded) listeners.delete(res);
    else if (res.writableLength > 65536) res.destroy();
    else res.write(frame);
  }
  function notify(kind, id) {
    const frame = `event: change\ndata: ${JSON.stringify({ kind, id })}\n\n`;
    for (const res of listeners) push(res, frame);
  }
  const heartbeat = setInterval(() => { for (const res of listeners) push(res, ': 心跳\n\n'); }, 15000);
  heartbeat.unref();

  return {
    begin(record) {
      active.set(record.id, record);
      notify('started', record.id);
      return generation;
    },
    finish(record, version) {
      return enqueue(async () => {
        if (version !== generation) return;
        try {
          const line = Buffer.from(`${JSON.stringify(record)}\n`);
          await fs.promises.appendFile(file, line);
          index.set(record.id, { start: offset, length: line.length - 1, summary: summary(record) });
          offset += line.length;
        } catch (error) {
          warning = '有请求未能写入历史日志，请检查磁盘空间和目录权限。';
          console.error(`${warning} ${error.code || error.name}`);
          // 如果写入过程中只落了一部分，回滚到最后一个有效位置。
          await fs.promises.truncate(file, offset).catch(() => {});
        }
        active.delete(record.id);
        notify('finished', record.id);
      });
    },
    list(role, q, start, limit) {
      const items = [...index.values()].map(item => item.summary).concat([...active.values()].map(summary));
      const words = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
      const matched = items.filter(item => {
        if (role && item.role !== role) return false;
        if (!words.length) return true;
        const hay = [item.summary, item.model, item.role, item.target, item.error, item.statusCode].join(' ').toLowerCase();
        return words.every(word => hay.includes(word));
      }).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
      return { items: matched.slice(start, start + limit), total: matched.length, offset: start, limit, warning };
    },
    detail(id) {
      return enqueue(async () => {
        if (active.has(id)) return active.get(id);
        const item = index.get(id);
        if (!item) return null;
        const handle = await fs.promises.open(file, 'r');
        try {
          const buffer = Buffer.alloc(item.length);
          let pos = 0;
          while (pos < buffer.length) {
            const { bytesRead } = await handle.read(buffer, pos, buffer.length - pos, item.start + pos);
            if (!bytesRead) throw new Error('日志条目不完整。');
            pos += bytesRead;
          }
          return restoreZstdResponse(JSON.parse(buffer.toString('utf8')));
        } finally { await handle.close(); }
      });
    },
    clear() {
      return enqueue(async () => {
        await fs.promises.truncate(file, 0);
        generation++;
        offset = 0;
        warning = '';
        index.clear();
        active.clear();
        notify('cleared');
      });
    },
    subscribe(res) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Content-Type-Options': 'nosniff' });
      listeners.add(res);
      res.once('close', () => listeners.delete(res));
      push(res, 'retry: 1500\nevent: ready\ndata: {}\n\n');
    },
    disconnect() {
      for (const res of listeners) res.end();
    },
  };
}

module.exports = { maskHeaders, describeBody, parseJson, responseView, createMonitor };
