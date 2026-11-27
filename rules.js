const fs = require('node:fs');
const path = require('node:path');

const roles = {
  world: '明末世界推演官',
  secretary: '皇帝秘书',
  task: '任务管理系统',
  unknown: '其他/未知角色',
};
const phases = [
  ['phase1_repair', '（系统补全修复指令）'],
  ['phase1_repair', '【Phase 1 按 op 修复】'],
  ['phase1', '（Harness 当前阶段：Phase 1）'],
  ['phase2', '（Harness 当前阶段：Phase 2）'],
  ['phase3', '（Harness 当前阶段：Phase 3）'],
];

function textFrom(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part?.text === 'string' ? part.text : '').join('');
}

function identify(body) {
  const messages = body?.messages;
  let firstSystem = -1;
  if (Array.isArray(messages)) {
    for (const [index, message] of messages.entries()) {
      if (message?.role !== 'system') continue;
      if (firstSystem === -1) firstSystem = index;
      const text = textFrom(message.content);
      if (text.includes('你是明末世界推演官') && text.includes('# Harness Agent 能力契约') &&
          Array.isArray(body?.tools) && body.tools.length > 0 &&
          messages.some(msg => msg?.role === 'user' && textFrom(msg.content).includes('Harness 稳定前缀锚点'))) {
        const lastUser = textFrom(messages.findLast(msg => msg?.role === 'user').content);
        const phase = phases.find(([, marker]) => lastUser.includes(marker))?.[0];
        return { role: 'world', index, phase };
      }
      if (text.includes('你是明朝皇帝的秘书') && text.includes('政务总结')) return { role: 'secretary', index };
      if (text.includes('你是明朝崇祯帝国的任务管理系统')) return { role: 'task', index };
    }
  }
  return { role: 'unknown', index: firstSystem };
}

function uniqueIndex(text, needle, label) {
  if (typeof needle !== 'string' || !needle) throw new Error(`${label}不能为空。`);
  const at = text.indexOf(needle);
  if (at === -1) throw new Error(`未找到${label}。`);
  if (text.indexOf(needle, at + 1) !== -1) throw new Error(`${label}出现不止一次。`);
  return at;
}

function editableText(content) {
  if (typeof content === 'string') return { text: content, set: text => text };
  if (Array.isArray(content)) {
    const indexes = content.flatMap((part, index) => typeof part?.text === 'string' ? [index] : []);
    if (indexes.length === 1) {
      const at = indexes[0];
      return { text: content[at].text, set: text => content.map((part, i) => i === at ? { ...part, text } : part) };
    }
  }
  throw new Error('系统消息不是字符串，也不恰好包含一个可编辑文本分块。');
}

function createRules(root) {
  const cache = new Map();
  const rulesFile = path.join(root, 'rules.json');
  const prompts = path.join(root, 'prompts');
  function load(file, parse = text => text) {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > 4n * 1024n * 1024n) throw new Error('规则或提示词文件不是普通文件，或超过 4 MiB。');
    const stamp = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`;
    let entry = cache.get(file);
    if (entry?.stamp !== stamp) {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
        entry = { stamp, value: parse(text) };
      } catch (error) {
        entry = { stamp, error: error instanceof SyntaxError ? 'rules.json 不是有效的 JSON。' : '文件无法读取或不是 UTF-8。' };
      }
      cache.set(file, entry);
    }
    if (entry.error) throw new Error(entry.error);
    return entry.value;
  }

  function readPrompt(file) {
    if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.includes(':')) throw new Error('file 必须是 prompts/ 中的相对路径。');
    const within = (from, to) => {
      const relative = path.relative(from, to);
      return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const requested = path.resolve(prompts, file);
    if (!within(prompts, requested)) throw new Error('file 不能跳出 prompts/。');
    const base = fs.realpathSync(prompts);
    const resolved = fs.realpathSync(requested);
    if (!within(base, resolved)) throw new Error('file 不能链接到 prompts/ 之外。');
    return load(resolved);
  }

  return (body, identity, modeName) => {
    const result = { hijackMode: modeName, mode: 'passthrough', changed: false, index: identity.index, note: '' };
    if (modeName === 'passthrough' || identity.role === 'unknown') return { body, result };
    try {
      const rules = load(rulesFile, JSON.parse).modes[modeName];
      if (!Object.hasOwn(rules, identity.role)) return { body, result };
      const rule = rules[identity.role];
      const mode = rule?.mode;
      if (!['passthrough', 'patch', 'replace_full', 'replace_before_marker'].includes(mode)) throw new Error('此角色的 mode 无效。');
      result.mode = mode;
      if (mode === 'passthrough') return { body, result };
      if (identity.index < 0) throw new Error('请求中没有 system 消息。');
      const message = body.messages[identity.index];
      const edit = editableText(message.content);
      let text = edit.text;
      if (mode === 'replace_full') {
        text = readPrompt(rule.file);
      } else if (mode === 'replace_before_marker') {
        const at = uniqueIndex(text, rule.marker, '指定标记');
        text = readPrompt(rule.file) + text.slice(at);
      } else {
        if (!Array.isArray(rule.operations) || !rule.operations.length) throw new Error('patch 需要至少一项 operations。');
        for (const [i, op] of rule.operations.entries()) {
          if (!['replace', 'insert_before', 'insert_after'].includes(op?.type) || typeof op.text !== 'string') throw new Error(`第 ${i + 1} 项操作无效。`);
          const needle = op.type === 'replace' ? op.find : op.anchor;
          const at = uniqueIndex(text, needle, `第 ${i + 1} 项${op.type === 'replace' ? '待替换文字' : '锚点'}`);
          const end = at + needle.length;
          if (op.type === 'replace') text = text.slice(0, at) + op.text + text.slice(end);
          if (op.type === 'insert_before') text = text.slice(0, at) + op.text + text.slice(at);
          if (op.type === 'insert_after') text = text.slice(0, end) + op.text + text.slice(end);
        }
      }
      const replace = text !== edit.text;
      const append = identity.phase && rule.appendUserByPhase?.[identity.phase];
      if (replace || append) {
        const messages = body.messages.slice();
        if (replace) messages[identity.index] = { ...message, content: edit.set(text) };
        if (append) {
          const index = messages.findLastIndex(msg => msg?.role === 'user');
          const user = messages[index];
          const tail = `\n\n${readPrompt(append)}`;
          const content = Array.isArray(user.content)
            ? [...user.content, { type: 'text', text: tail }]
            : user.content + tail;
          messages[index] = { ...user, content };
        }
        result.changed = true;
        return { body: { ...body, messages }, result };
      }
      result.note = '规则匹配，但内容与原文相同。';
    } catch (error) {
      result.note = Number.isInteger(error.errno) ? '规则或提示词文件无法访问。' : error.message;
    }
    return { body, result };
  };
}

module.exports = { roles, textFrom, identify, createRules };
