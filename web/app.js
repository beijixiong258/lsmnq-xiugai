'use strict';

const $ = id => document.getElementById(id);
const by = (element, selector) => Array.from(element.querySelectorAll(selector));
const gameAddress = port => `http://127.0.0.1:${port}/v1`;
const promptRoleLabels = { system: '系统提示词', developer: '开发者提示词' };
const phaseLabels = { phase1: 'Phase 1', phase1_repair: 'Phase 1 修复', phase2: 'Phase 2', phase3: 'Phase 3' };

function node(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

async function api(route, method = 'GET', body) {
  const response = await fetch(route, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `网关返回 HTTP ${response.status}。`);
  return data;
}

function connect() {
  const source = new EventSource('/admin/events');
  const indicator = $('connection');
  function update(online) {
    indicator.textContent = online ? '已连接' : '重连中';
    indicator.classList.toggle('online', online);
  }
  source.addEventListener('open', () => update(true));
  source.addEventListener('error', () => update(false));
  return source;
}

function notice(element, text, style = '') {
  element.className = `notice ${style}`;
  element.textContent = text;
  element.hidden = !text;
}

async function copy(text, button) {
  if (!text) return;
  const label = button.textContent;
  try {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const field = node('textarea', 'clipboard-shadow');
      field.value = text;
      field.readOnly = true;
      document.body.append(field);
      field.select();
      try { if (!document.execCommand('copy')) throw new Error(); }
      finally { field.remove(); button.focus(); }
    }
    button.textContent = '已复制';
  } catch { button.textContent = '无法复制，请手动选择'; }
  setTimeout(() => { button.textContent = label; }, 1600);
}

function badge(value, style = '') { return node('span', `badge ${style}`, value); }
function status(row) {
  const failed = row.state === 'failed';
  return node('span', `status${failed ? ' bad' : row.statusCode ? ' good' : ''}`, row.statusCode ? `HTTP ${row.statusCode}` : failed ? '失败' : '进行中');
}
function duration(row) { return `${row.durationMs} ms`; }
function time(date) { return new Date(date).toLocaleTimeString('zh-CN', { hour12: false }); }
function pills(row, expanded = false) {
  const phase = phaseLabels[row.phase];
  const items = [badge(phase ? `${row.role} · ${phase}` : row.role, row.roleId)];
  if (row.changed) items.push(badge('已劫持', 'warn'));
  if (expanded && row.keyOverride) items.push(badge('Key 覆盖'));
  if (expanded && row.modelOverride) items.push(badge('模型覆盖'));
  if (expanded && row.responseType === 'sse') items.push(badge('SSE'));
  return items;
}

function encodedBody(body) {
  if (!body) return '';
  if (body.wireBase64) return `【原始字节 · Base64 · ${body.bytes} 字节】\n${body.wireBase64}`
    + (body.text !== null ? `\n\n【解码后的文本】\n${body.text}` : `\n\n${body.note || ''}`);
  return body.text || '';
}

function bodyJson(body) {
  if (!body || !body.bytes) return { 说明: '没有正文' };
  try { return JSON.parse(body.text.replace(/^\uFEFF/, '')); }
  catch { return { 说明: body.note || '正文不是 JSON。', 文本: body.text, 原始字节_Base64: body.wireBase64 }; }
}

function treeValue(value, key, level = 0) {
  const label = key === null ? '' : `${JSON.stringify(key)}: `;
  if (value !== null && typeof value === 'object' && level < 80) {
    const pairs = Object.entries(value).filter(([, val]) => val !== undefined);
    const isArray = Array.isArray(value);
    const root = node('details');
    root.open = level < 2;
    const name = node('summary');
    name.append(node('span', 'tree-key', label), node('span', 'muted', isArray ? `[${pairs.length} 项]` : `{${pairs.length} 个字段}`));
    const children = node('div', 'tree-children');
    const fragment = document.createDocumentFragment();
    for (const [field, val] of pairs) fragment.append(treeValue(val, isArray ? null : field, level + 1));
    children.append(fragment);
    root.append(name, children);
    return root;
  }
  const leaf = node('div', 'tree-value');
  const type = typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'literal';
  leaf.append(node('span', 'tree-key', label), node('span', `tree-${type}`, level >= 80 && typeof value === 'object' ? '当前展开深度已达上限，完整内容见原始视角。' : JSON.stringify(value)));
  return leaf;
}

function sseFrames(text) {
  const frames = [];
  let data = [];
  function push() {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    try { frames.push(JSON.parse(payload)); } catch { frames.push(payload); }
  }
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (!line) push();
    else if (line === 'data') data.push('');
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  push();
  return frames;
}

function forwardedBody(row) { return row.forwarded.sameBody ? row.original.body : row.forwarded.body; }

function structured(row, part) {
  let value;
  if (part === 'original') value = bodyJson(row.original.body);
  if (part === 'forwarded') value = bodyJson(forwardedBody(row));
  if (part === 'response') {
    const res = row.response;
    if (!res) return node('p', 'empty-content', row.error || '仍在等待下行响应。');
    value = res.format === 'sse' ? {
      类型: 'SSE', 状态码: res.statusCode, 事件数: res.eventCount, 已看到结束标记: res.done, 未解析事件数: res.unparsedEvents,
      完整回复: res.assembled, 事件: sseFrames(res.body.text),
    } : bodyJson(res.body);
  }
  const tree = node('div', 'tree');
  tree.append(treeValue(value, null));
  return tree;
}

function raw(row) {
  const { original: req, response: res } = row;
  const headerText = pairs => pairs.map(([name, value]) => `${name}: ${value}`).join('\n');
  const request = `${req.method} ${req.target} HTTP/${req.httpVersion}\n完整 URL：${req.url}\n${headerText(req.headers)}\n\n${encodedBody(req.body)}`;
  const response = res
    ? `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage || ''}\n${headerText(res.headers)}\n\n${encodedBody(res.body)}`
      + (res.trailers.length ? `\n\n【尾部响应头】\n${headerText(res.trailers)}` : '')
    : row.error || '仍在等待下行响应。';
  const stack = node('div', 'content-stack');
  const button = node('button', 'button subtle', '复制');
  button.type = 'button';
  button.addEventListener('click', () => copy(request, button));
  const requestHead = node('div', 'section-head');
  requestHead.append(node('h3', '', '原始上行'), button);
  const requestSection = node('section');
  requestSection.append(requestHead, node('pre', 'raw-body', request));
  const responseSection = node('section');
  responseSection.append(
    node('h3', 'section-head', res?.source === 'gateway' ? '网关错误响应' : '原始下行'),
    node('pre', 'raw-body', response),
  );
  stack.append(node('p', 'hint', '敏感请求头已脱敏'), requestSection, responseSection);
  return stack;
}

function messageText(content) {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '';
}

// Markdown 只生成固定的 DOM 节点；原始 HTML、链接和图片语法不执行。
const inlineTokens = /\\([\p{P}\p{S}]|\n)|(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\2(?!`)|([*_])\4*|\n/gu;
const punctuation = /[\p{P}\p{S}]/u;

function markdownInline(parent, text) {
  const stack = [{ body: parent }];
  const top = () => stack[stack.length - 1];
  function literal() {
    const frame = stack.pop();
    top().body.append(frame.marker.repeat(frame.count), frame.body);
  }
  let end = 0;
  for (const match of text.matchAll(inlineTokens)) {
    const [token, escaped, ticks, code, marker] = match;
    const start = match.index;
    if (start > end) top().body.append(text.slice(end, start));
    end = start + token.length;
    if (token === '\n' || escaped === '\n') top().body.append(node('br'));
    else if (escaped) top().body.append(escaped);
    else if (ticks) {
      let value = code.replace(/\n/g, ' ');
      if (value.startsWith(' ') && value.endsWith(' ') && /\S/.test(value)) value = value.slice(1, -1);
      top().body.append(node('code', '', value));
    } else if (marker && token.length <= 3) {
      const before = text[start - 1];
      const after = text[end];
      const prevSpace = !before || /\s/u.test(before);
      const nextSpace = !after || /\s/u.test(after);
      const prevPunct = punctuation.test(before || '');
      const nextPunct = punctuation.test(after || '');
      const left = !nextSpace && (!nextPunct || prevSpace || prevPunct);
      const right = !prevSpace && (!prevPunct || nextSpace || nextPunct);
      const open = left && (marker === '*' || !right || prevPunct);
      const close = right && (marker === '*' || !left || nextPunct);
      let count = token.length;
      while (close && count) {
        let index = stack.length - 1;
        while (index > 0 && stack[index].marker !== marker) index--;
        if (!index) break;
        while (stack.length - 1 > index) literal();
        const frame = top();
        const used = Math.min(count, frame.count) >= 2 ? 2 : 1;
        const emphasis = node(used === 2 ? 'strong' : 'em');
        emphasis.append(frame.body);
        count -= used;
        frame.count -= used;
        if (frame.count) frame.body.append(emphasis);
        else { stack.pop(); top().body.append(emphasis); }
      }
      if (count && open && stack.length < 16) stack.push({ marker, count, body: document.createDocumentFragment() });
      else if (count) top().body.append(marker.repeat(count));
    } else top().body.append(token);
  }
  if (end < text.length) top().body.append(text.slice(end));
  while (stack.length > 1) literal();
}

const mdFence = /^ {0,3}(`{3,}|~{3,})/;
const mdHeading = /^ {0,3}(#{1,6})(?:[\t ]+|$)(.*)$/;
const mdUnderline = /^ {0,3}(=+|-+)[\t ]*$/;
const mdRule = /^ {0,3}(?:(?:\*[\t ]*){3,}|(?:-[\t ]*){3,}|(?:_[\t ]*){3,})$/;
const mdQuote = /^ {0,3}>[\t ]?(.*)$/;
const mdList = /^( {0,3})([-+*]|\d{1,9}[.)])([\t ]{1,4}|$)(.*)$/;
const mdIndent = /^(?: {4}|\t)/;
const mdBlockStart = [mdFence, mdHeading, mdRule, mdQuote, mdList];

function markdownCells(line) {
  const text = line.trim();
  const cells = [];
  let start = 0;
  for (const match of text.matchAll(/\\[\\|`]|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\|/g)) {
    if (match[0] !== '|') continue;
    cells.push(text.slice(start, match.index).trim());
    start = match.index + 1;
  }
  if (!start) return [];
  if (text[0] === '|') cells.shift();
  if (start < text.length) cells.push(text.slice(start).trim());
  return cells;
}

function markdownTable(lines, start) {
  if (!lines[start].includes('|') || !/^[\t :|-]+$/.test(lines[start + 1] || '')) return null;
  const header = markdownCells(lines[start]);
  const separator = markdownCells(lines[start + 1]);
  if (!header.length || header.length !== separator.length || !separator.every(cell => /^:?-+:?$/.test(cell))) return null;
  return { header, align: separator.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'align-center' : 'align-right') : '') };
}

function markdownBlocks(parent, lines, depth = 0) {
  if (depth >= 12) { parent.append(node('pre', '', lines.join('\n'))); return; }
  function inline(tag, text) {
    const element = node(tag);
    markdownInline(element, text);
    parent.append(element);
  }
  function codeBlock(body) {
    const pre = node('pre');
    pre.append(node('code', '', body.join('\n')));
    parent.append(pre);
  }
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = mdFence.exec(line);
    const heading = mdHeading.exec(line);
    const list = mdList.exec(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[\\t ]*$`);
      const body = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      if (i < lines.length) i++;
      codeBlock(body);
    } else if (heading) {
      inline(`h${heading[1].length}`, heading[2].replace(/(?:^|[\t ])#+[\t ]*$/, '').trim());
      i++;
    } else if (mdRule.test(line)) {
      parent.append(node('hr'));
      i++;
    } else if (mdQuote.test(line)) {
      const quoted = [];
      for (; i < lines.length && mdQuote.test(lines[i]); i++) quoted.push(lines[i].replace(mdQuote, '$1'));
      const quote = node('blockquote');
      markdownBlocks(quote, quoted, depth + 1);
      parent.append(quote);
    } else if (list) {
      const ordered = /\d/.test(list[2]);
      const marker = list[2].slice(-1);
      const group = node(ordered ? 'ol' : 'ul');
      if (ordered) group.start = Number.parseInt(list[2], 10);
      while (i < lines.length) {
        const item = mdList.exec(lines[i]);
        if (!item || item[1] !== list[1] || item[2].slice(-1) !== marker || mdRule.test(lines[i])) break;
        const prefix = ' '.repeat(item[1].length + item[2].length + (item[3].length || 1));
        const body = [item[4]];
        i++;
        while (i < lines.length) {
          if (!lines[i].trim()) {
            while (i < lines.length && !lines[i].trim()) i++;
            if (!lines[i]?.startsWith(prefix)) break;
            body.push('');
          }
          if (!lines[i].startsWith(prefix)) break;
          body.push(lines[i++].slice(prefix.length));
        }
        const li = node('li');
        markdownBlocks(li, body, depth + 1);
        group.append(li);
      }
      parent.append(group);
    } else if (mdIndent.test(line)) {
      const body = [];
      while (i < lines.length && (!lines[i].trim() || mdIndent.test(lines[i]))) body.push(lines[i++].replace(mdIndent, ''));
      while (body.length && !body[body.length - 1].trim()) body.pop();
      codeBlock(body);
    } else {
      const spec = markdownTable(lines, i);
      if (spec) {
        const wrap = node('div', 'markdown-table');
        const table = node('table');
        const head = node('thead');
        const body = node('tbody');
        function addRow(values, container, tag) {
          const row = node('tr');
          spec.align.forEach((align, index) => {
            const cell = node(tag, align);
            if (tag === 'th') cell.scope = 'col';
            markdownInline(cell, values[index] || '');
            row.append(cell);
          });
          container.append(row);
        }
        addRow(spec.header, head, 'th');
        for (i += 2; i < lines.length && !mdBlockStart.some(pattern => pattern.test(lines[i])); i++) {
          const cells = markdownCells(lines[i]);
          if (!cells.length) break;
          addRow(cells, body, 'td');
        }
        table.append(head, body);
        wrap.append(table);
        parent.append(wrap);
      } else {
        const body = [line.trim()];
        let level = 0;
        for (i++; i < lines.length && lines[i].trim(); i++) {
          const next = lines[i];
          const underline = mdUnderline.exec(next);
          if (underline) { level = underline[1][0] === '=' ? 1 : 2; i++; break; }
          if (mdBlockStart.some(pattern => pattern.test(next)) || markdownTable(lines, i)) break;
          body.push(next.trim());
        }
        inline(level ? `h${level}` : 'p', body.join('\n'));
      }
    }
  }
}

function promptBody(text, formatted) {
  if (!formatted) return node('pre', '', text);
  const body = node('div', 'markdown');
  markdownBlocks(body, text.replace(/\r\n?/g, '\n').split('\n'));
  return body;
}

function promptCard(title, text, formatted) {
  const section = node('section', 'prompt-card');
  section.append(node('h3', '', title), promptBody(text, formatted));
  return section;
}

function prompts(row, formatted) {
  const sent = bodyJson(forwardedBody(row));
  const messages = Array.isArray(sent?.messages) ? sent.messages : [];
  const stack = node('div', 'content-stack');
  for (const message of messages) {
    const role = message?.role;
    if (!Object.hasOwn(promptRoleLabels, role)) continue;
    const text = messageText(message.content);
    if (text.trim()) stack.append(promptCard(promptRoleLabels[role], text, formatted));
  }

  if (row.changed) {
    const originalMessages = bodyJson(row.original.body)?.messages;
    const originalUser = Array.isArray(originalMessages) && originalMessages.findLast(message => message?.role === 'user');
    if (originalUser) {
      const prefix = messageText(originalUser.content) + '\n\n';
      // 阶段指令追加在最后一条玩家消息末尾，只取追加的内容。
      const sentUser = messageText(messages.findLast(message => message?.role === 'user')?.content);
      const appended = sentUser.startsWith(prefix) ? sentUser.slice(prefix.length) : '';
      if (appended.trim()) stack.append(promptCard('网关追加的阶段指令', appended, formatted));
    }
  }

  if (!stack.childElementCount) stack.append(node('p', 'empty-content', '这条请求没有可查看的提示词。'));
  return stack;
}

function runMonitor(source) {
  const limit = 50;
  const detailContent = $('detailContent');
  const detailControls = $('detail').querySelector('.detail-controls');
  let offset = 0;
  let total = 0;
  let selected = '';
  let items = [];
  let detail = null;
  let tab = 'pretty';
  let part = 'original';
  let format = 'markdown';
  let listVersion = 0;
  let detailVersion = 0;
  let delayed;

  function renderDetail({ resetScroll = false } = {}) {
    $('detail').hidden = !detail;
    $('detailEmpty').hidden = Boolean(detail);
    if (!detail) return;
    const tags = [...pills(detail, true), status(detail)];
    if (detail.durationMs !== null) tags.push(node('span', 'hint', duration(detail)));
    $('detailBadges').replaceChildren(...tags);
    $('detailTitle').textContent = $('detailTitle').title = detail.summary;
    $('detailSubtitle').textContent = [time(detail.startedAt), detail.model, detail.forwarded.url].filter(Boolean).join(' · ');
    for (const button of by($('detail'), '[data-tab]')) button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
    for (const button of by($('detail'), '[data-part]')) button.setAttribute('aria-pressed', String(button.dataset.part === part));
    for (const button of by($('detail'), '[data-format]')) button.setAttribute('aria-pressed', String(button.dataset.format === format));
    $('prettyToolbar').hidden = tab !== 'pretty';
    $('promptToolbar').hidden = tab !== 'prompt';
    detailContent.replaceChildren(tab === 'pretty' ? structured(detail, part) : tab === 'raw' ? raw(detail) : prompts(detail, format === 'markdown'));
    if (resetScroll) {
      detailContent.scrollTop = 0;
      const aboveControls = detailContent.getBoundingClientRect().top - detailControls.getBoundingClientRect().bottom;
      if (aboveControls < 0) window.scrollBy(0, aboveControls);
    }
  }

  function renderList() {
    const fragment = document.createDocumentFragment();
    const filtered = $('query').value.trim() || $('roleFilter').value;
    if (!items.length) fragment.append(node('li', 'empty-list', filtered ? '无匹配请求' : '暂无请求'));
    for (const row of items) {
      const entry = node('li');
      const button = node('button', 'log-card');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(row.id === selected));
      const tags = node('span', 'badges');
      tags.append(...pills(row));
      const meta = node('span', 'log-meta');
      meta.append(node('span', 'mono', time(row.startedAt)), status(row));
      if (row.durationMs !== null) meta.append(node('span', '', duration(row)));
      if (row.model) {
        const model = node('span', 'clip mono', row.model);
        model.title = row.model;
        meta.append(model);
      }
      button.append(tags, node('span', 'clip log-summary', row.summary), meta);
      button.title = row.summary;
      button.addEventListener('click', () => { selected = row.id; renderList(); loadDetail(row.id); });
      entry.append(button);
      fragment.append(entry);
    }
    $('logList').replaceChildren(fragment);
    $('logCount').textContent = `${total} 条`;
    $('pagination').hidden = total <= limit && offset === 0;
    $('prevPage').disabled = offset === 0;
    $('nextPage').disabled = offset + limit >= total;
    $('pageNumber').textContent = `第 ${Math.floor(offset / limit) + 1} 页`;
  }

  async function loadDetail(id) {
    const version = ++detailVersion;
    try {
      const result = await api(`/admin/logs/${id}`);
      if (version !== detailVersion || selected !== id) return;
      detail = result;
      renderDetail();
    } catch (error) {
      if (version !== detailVersion || selected !== id) return;
      detail = null;
      renderDetail();
      notice($('monitorWarning'), error.message, 'warning');
    }
  }

  async function loadList() {
    const version = ++listVersion;
    try {
      const params = new URLSearchParams({ role: $('roleFilter').value, q: $('query').value.trim(), offset, limit });
      const result = await api(`/admin/logs?${params}`);
      if (version !== listVersion) return;
      if (!result.items.length && result.total && offset >= result.total) {
        offset = Math.floor((result.total - 1) / limit) * limit;
        return loadList();
      }
      items = result.items;
      total = result.total;
      notice($('monitorWarning'), result.warning, 'warning');
      if (!selected && items.length) { selected = items[0].id; loadDetail(selected); }
      const current = items.find(row => row.id === selected);
      if (current && detail?.id === current.id && detail.state !== current.state) loadDetail(current.id);
      renderList();
    } catch (error) {
      if (version === listVersion) notice($('monitorWarning'), `暂时无法读取记录：${error.message}`, 'warning');
    }
  }

  function schedule(ms = 90) { clearTimeout(delayed); delayed = setTimeout(loadList, ms); }
  function reset() { selected = ''; detail = null; offset = 0; detailVersion++; renderDetail(); schedule(0); }
  $('query').addEventListener('input', () => { offset = 0; schedule(160); });
  $('roleFilter').addEventListener('change', () => { offset = 0; schedule(0); });
  $('prevPage').addEventListener('click', () => { offset = Math.max(0, offset - limit); schedule(0); });
  $('nextPage').addEventListener('click', () => { offset += limit; schedule(0); });
  $('clearLogs').addEventListener('click', async () => {
    if (!confirm('清空全部历史和当前看板记录？清空前已开始的请求不会重新写入日志。')) return;
    $('clearLogs').disabled = true;
    try { await api('/admin/logs', 'DELETE'); reset(); }
    catch (error) { notice($('monitorWarning'), error.message, 'warning'); }
    finally { $('clearLogs').disabled = false; }
  });
  for (const button of by(detailControls, '[data-tab]')) button.addEventListener('click', () => {
    if (tab === button.dataset.tab) return;
    tab = button.dataset.tab;
    renderDetail({ resetScroll: true });
  });
  for (const button of by(detailControls, '[data-part]')) button.addEventListener('click', () => {
    if (part === button.dataset.part) return;
    part = button.dataset.part;
    renderDetail({ resetScroll: true });
  });
  for (const button of by(detailControls, '[data-format]')) button.addEventListener('click', () => {
    if (format === button.dataset.format) return;
    format = button.dataset.format;
    renderDetail({ resetScroll: true });
  });
  $('treeExpand').addEventListener('click', () => { for (const branch of by(detailContent, 'details')) branch.open = true; });
  $('treeCollapse').addEventListener('click', () => { for (const branch of by(detailContent, 'details')) branch.open = false; });

  api('/admin/config').then(current => { $('dashboardAddress').textContent = gameAddress(current.activePort); }).catch(() => {});
  source.addEventListener('open', () => {
    schedule(0);
    if (selected && detail?.state === 'pending') loadDetail(selected);
  });
  source.addEventListener('change', event => {
    const { kind, id } = JSON.parse(event.data);
    if (kind === 'cleared') return reset();
    if (kind === 'finished' && id === selected) loadDetail(id);
    schedule();
  });
  loadList();
}

function runHome() {
  const address = $('homeAddress');
  const button = $('copyHomeAddress');
  button.addEventListener('click', () => copy(address.textContent, button));
  api('/admin/config').then(data => {
    setupModeSwitch($('homeModeSwitch'), data.hijackMode);
    address.textContent = gameAddress(data.activePort);
    button.disabled = false;
  }).catch(error => notice($('modeError'), error.message, 'error'));
}

function runSettings() {
  const form = $('settingsForm');
  const baseUrl = $('upstreamBaseUrl');
  const keyMode = $('keyMode');
  const keyOverride = $('keyOverride');
  const testKey = $('testKey');
  const model = $('modelOverride');
  const modelButton = $('getModels');
  const modelNotice = $('modelListNotice');
  let current;
  let modelListVersion = 0;

  function matchesSavedBase() {
    return baseUrl.value.trim().replace(/\/+$/, '') === current?.upstreamBaseUrl;
  }
  function updateKeyField() {
    const overrideKey = keyMode.value === 'override';
    const keepAllowed = current?.hasApiKeyOverride && matchesSavedBase();
    $('keyField').hidden = !overrideKey;
    keyOverride.required = overrideKey && !keepAllowed;
    $('keyHint').textContent = keepAllowed ? '留空保留；切回透传会清除。' : '仅填 Key 本身，将明文保存在本机。';
  }
  function showModelChoices(ids) {
    const selection = model.value;
    const savedModel = matchesSavedBase() ? current.modelOverride : '';
    const options = document.createDocumentFragment();
    options.append(new Option('跟随游戏（透传）', ''));
    if (savedModel && !ids.includes(savedModel)) options.append(new Option(`${savedModel}（已保存）`, savedModel));
    for (const id of ids) options.append(new Option(id, id));
    model.replaceChildren(options);
    model.value = selection;
    if (model.selectedIndex === -1) model.value = '';
  }
  function resetModelList() {
    modelListVersion++;
    showModelChoices([]);
    modelButton.disabled = false;
    notice(modelNotice, '');
  }
  function fill(data) {
    current = data;
    baseUrl.value = data.upstreamBaseUrl;
    keyMode.value = data.apiKeyMode;
    keyOverride.value = '';
    $('port').value = data.port;
    $('timeoutMs').value = data.timeoutMs;
    $('settingsFields').disabled = $('testButton').disabled = false;
    notice($('configNotice'), data.notice, 'warning');
    resetModelList();
    model.value = data.modelOverride;
    updateKeyField();
  }
  function saveFeedback(text, error = false) {
    $('saveNotice').textContent = text;
    $('saveNotice').classList.toggle('error', error);
  }
  keyMode.addEventListener('change', () => { updateKeyField(); resetModelList(); });
  baseUrl.addEventListener('input', () => { updateKeyField(); resetModelList(); });
  keyOverride.addEventListener('input', resetModelList);
  testKey.addEventListener('input', resetModelList);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    $('saveConfig').disabled = true;
    saveFeedback('正在保存…');
    try {
      const modelOverride = model.value;
      const data = await api('/admin/config', 'PUT', {
        upstreamBaseUrl: baseUrl.value, apiKeyMode: keyMode.value, apiKeyOverride: keyOverride.value,
        modelMode: modelOverride ? 'override' : 'passthrough', modelOverride,
        port: Number($('port').value), timeoutMs: Number($('timeoutMs').value),
      });
      fill(data);
      saveFeedback(data.port === data.activePort ? '已保存并生效' : '已保存，端口将在重启后生效');
    } catch (error) { saveFeedback(error.message, true); }
    finally { $('saveConfig').disabled = false; }
  });
  modelButton.addEventListener('click', async () => {
    if (!baseUrl.reportValidity()) return;
    const version = ++modelListVersion;
    const useSavedKey = keyMode.value === 'override';
    modelButton.disabled = true;
    notice(modelNotice, '正在获取模型列表…');
    try {
      const data = await api('/admin/test', 'POST', {
        upstreamBaseUrl: baseUrl.value, listModels: true, useSavedKey,
        testKey: testKey.value.trim() || (useSavedKey ? keyOverride.value : ''),
      });
      if (version !== modelListVersion) return;
      if (!data.reachable) throw new Error(`连接失败：${data.error}。`);
      if (data.statusCode === 401 || data.statusCode === 403) {
        throw new Error(`上游鉴权失败（HTTP ${data.statusCode}）。请检查覆盖 Key，或填写右侧的临时 Key。`);
      }
      if (data.statusCode < 200 || data.statusCode >= 300) throw new Error(`上游返回 HTTP ${data.statusCode}。`);
      if (data.modelError) throw new Error(data.modelError);
      if (!Array.isArray(data.models)) throw new Error('网关未返回模型列表，请重启网关后重试。');
      showModelChoices(data.models);
      if (data.models.length) notice(modelNotice, `已获取 ${data.models.length} 个模型，可在下拉框中选择。`, 'success');
      else notice(modelNotice, '上游没有提供可选的模型。', 'warning');
    } catch (error) {
      if (version === modelListVersion) notice(modelNotice, error.message, 'error');
    } finally {
      if (version === modelListVersion) modelButton.disabled = false;
    }
  });
  $('testButton').addEventListener('click', async () => {
    if (!baseUrl.reportValidity()) return;
    $('testButton').disabled = true;
    notice($('testResult'), '正在连接上游…');
    try {
      const data = await api('/admin/test', 'POST', { upstreamBaseUrl: baseUrl.value, testKey: testKey.value });
      if (!data.reachable) notice($('testResult'), `连接失败：${data.error}（${data.durationMs} ms）`, 'error');
      else {
        const ok = data.statusCode >= 200 && data.statusCode < 300;
        let explanation = '端点可达，未验证 Key 或模型';
        if (ok) explanation = data.attemptedWithKey ? '模型列表可访问，未验证推理' : '模型列表可访问，未验证 Key';
        else if ([401, 403].includes(data.statusCode)) explanation = '鉴权失败或权限不足';
        notice($('testResult'), `HTTP ${data.statusCode} · ${data.durationMs} ms · ${explanation}`, ok ? 'success' : 'warning');
      }
    } catch (error) { notice($('testResult'), error.message, 'error'); }
    finally { testKey.value = ''; $('testButton').disabled = false; }
  });
  api('/admin/config').then(fill).catch(error => notice($('configNotice'), `无法读取配置：${error.message}`, 'error'));
}

function setupModeSwitch(group, initialMode) {
  const buttons = by(group, 'button');
  const modeError = $('modeError');
  let drag = null;

  function positionThumb(position) {
    group.style.setProperty('--mode-offset', `${position * 100}%`);
  }

  function showMode(mode) {
    buttons.forEach((button, index) => {
      const selected = button.value === mode;
      button.setAttribute('aria-pressed', String(selected));
      if (selected) positionThumb(index);
    });
  }

  function selectedIndex() {
    return buttons.findIndex(button => button.getAttribute('aria-pressed') === 'true');
  }

  async function selectMode(index) {
    if (group.disabled) return;
    group.classList.add('animate-thumb');
    positionThumb(index);
    if (index === selectedIndex()) return;
    group.disabled = true;
    notice(modeError, '');
    try {
      const data = await api('/admin/mode', 'POST', { hijackMode: buttons[index].value });
      showMode(data.hijackMode);
    } catch (error) {
      positionThumb(selectedIndex());
      notice(modeError, error.message, 'error');
    } finally {
      group.disabled = false;
    }
  }

  function dragPosition(clientX) {
    const position = drag.index + (clientX - drag.startX) / drag.width;
    return Math.max(0, Math.min(buttons.length - 1, position));
  }

  function endDrag() {
    drag = null;
    group.classList.remove('dragging');
  }

  buttons.forEach((button, index) => button.addEventListener('click', () => selectMode(index)));
  group.addEventListener('pointerdown', event => {
    if (group.disabled || drag || !event.isPrimary || event.button !== 0) return;
    const index = selectedIndex();
    const thumb = buttons[index];
    if (!thumb?.contains(event.target)) return;
    drag = { id: event.pointerId, index, startX: event.clientX, width: thumb.getBoundingClientRect().width };
    group.classList.add('animate-thumb', 'dragging');
    group.setPointerCapture(event.pointerId);
  });
  group.addEventListener('pointermove', event => {
    if (event.pointerId === drag?.id && !group.disabled) positionThumb(dragPosition(event.clientX));
  });
  group.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.id) return;
    const index = Math.round(dragPosition(event.clientX));
    endDrag();
    selectMode(index);
  });
  group.addEventListener('lostpointercapture', event => {
    if (event.pointerId !== drag?.id) return;
    endDrag();
    positionThumb(selectedIndex());
  });
  window.addEventListener('pagehide', () => group.classList.remove('animate-thumb'));

  showMode(initialMode);
  group.disabled = false;
}

const [page, title, run] = {
  '/': ['Home', '', runHome],
  '/monitor': ['Monitor', '实时监控', runMonitor],
  '/settings': ['Settings', '上游配置', runSettings],
}[location.pathname];
$(`${page.toLowerCase()}Page`).hidden = false;
$(`nav${page}`).setAttribute('aria-current', 'page');
if (title) document.title += ` · ${title}`;
run(connect());
