const fs = require('node:fs');
const path = require('node:path');

const roles = {
  world: '明末世界推演官',
  secretary: '皇帝秘书',
  task: '任务管理系统',
  chat: '君臣对话',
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
      if (text.includes('【当前游戏的完整数据库信息，供你参考来回答崇祯皇帝的问题】') &&
          text.includes('模拟游戏中各种NPC角色的行为和对话')) return { role: 'chat', index };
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

function extractHistoryTasks(messages) {
  const tasks = [];
  const seen = new Set();
  if (!Array.isArray(messages)) return tasks;
  const re = /['"]_id['"]\s*:\s*['"]([0-9a-fA-F]{24})['"]\s*,\s*['"]title['"]\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g;
  for (const msg of messages) {
    if (msg?.role !== 'user') continue;
    const text = textFrom(msg.content);
    const sectionAt = text.indexOf('# 历史任务表');
    const scope = sectionAt === -1 ? text : text.slice(sectionAt);
    for (const match of scope.matchAll(re)) {
      const id = match[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const rawTitle = match[2] ?? match[3] ?? '';
      tasks.push({ id, title: rawTitle.replace(/\\(['"\\])/g, '$1') });
    }
  }
  return tasks;
}

function applyBlockStrips(text, blocks) {
  let out = text;
  for (const block of blocks) {
    const from = out.indexOf(block.start);
    if (from === -1) continue;
    const to = out.indexOf(block.end, from + block.start.length);
    if (to === -1) continue;
    const cutEnd = block.keepEnd ? to : to + block.end.length;
    const mid = typeof block.replacement === 'string' && block.replacement
      ? `\n${block.replacement}\n`
      : '\n\n';
    out = (out.slice(0, from).replace(/\n+$/, '') + mid + out.slice(cutEnd).replace(/^\n+/, '')).trim();
  }
  return out;
}

function trimChatSystem(text, rule) {
  const stripSet = new Set(
    Array.isArray(rule.stripTables) ? rule.stripTables.filter(name => typeof name === 'string' && name) : []
  );
  const removedTables = [];
  let out = text;
  if (stripSet.size) {
    const lines = out.split('\n');
    const kept = [];
    let skipping = false;
    for (const line of lines) {
      const tableMatch = line.match(/^([^\s,:{}]+)\[\d+\]\{[^}]+\}:$/);
      if (tableMatch) {
        if (stripSet.has(tableMatch[1])) {
          skipping = true;
          removedTables.push(tableMatch[1]);
          continue;
        }
        skipping = false;
      } else if (skipping) {
        if (/^(?:#{1,4}\s+|【[^】]+】|<!--)/.test(line)) {
          skipping = false;
        } else {
          continue;
        }
      }
      kept.push(line);
    }
    out = kept.join('\n').replace(/\n{3,}/g, '\n\n');
  }
  let hoisted = false;
  const marker = typeof rule.hoistPrefixMarker === 'string' ? rule.hoistPrefixMarker : '';
  if (marker) {
    const at = out.indexOf(marker);
    if (at > 0) {
      const head = out.slice(0, at).trim();
      const tail = out.slice(at).trim();
      out = `${tail}\n\n${head}`;
      hoisted = true;
    }
  }
  return { text: out, removedTables, hoisted };
}

function trimChatHistoryMessages(messages, sysIndex, rule) {
  if (!rule.keepCurrentTurnOnly || !Array.isArray(messages) || messages.length <= 2) {
    return { messages, dropped: 0 };
  }
  const marker = typeof rule.currentTurnMarker === 'string' && rule.currentTurnMarker
    ? rule.currentTurnMarker
    : '【这里往下是当前回合（本季度）的对话】';
  const turnStart = messages.findLastIndex(msg => msg?.role === 'system' && textFrom(msg.content).includes(marker));
  if (turnStart === -1) return { messages, dropped: 0 };
  let keepFrom = turnStart;
  if (keepFrom > 0 && messages[keepFrom - 1]?.role === 'system' && textFrom(messages[keepFrom - 1].content).includes('=== 如下为 ')) {
    keepFrom -= 1;
  }
  let headEnd = Math.max(sysIndex, 0);
  for (let i = headEnd + 1; i < keepFrom; i++) {
    if (messages[i]?.role === 'user') {
      headEnd = i;
      break;
    }
  }
  const dropCount = keepFrom - (headEnd + 1);
  if (dropCount <= 0) return { messages, dropped: 0 };
  return {
    messages: [...messages.slice(0, headEnd + 1), ...messages.slice(keepFrom)],
    dropped: dropCount,
  };
}

function createRules(root, prompts = path.join(root, 'prompts')) {
  const cache = new Map();
  const rulesFile = path.join(root, 'rules.json');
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
      if (!['passthrough', 'patch', 'replace_full', 'replace_before_marker', 'short_circuit_task', 'trim_chat'].includes(mode)) throw new Error('此角色的 mode 无效。');
      result.mode = mode;
      if (mode === 'passthrough') return { body, result };
      if (mode === 'trim_chat') {
        if (identity.index < 0) throw new Error('请求中没有 system 消息。');
        const message = body.messages[identity.index];
        const edit = editableText(message.content);
        const sysTrim = trimChatSystem(edit.text, rule);
        const msgTrim = trimChatHistoryMessages(body.messages, identity.index, rule);
        const sysChanged = sysTrim.text !== edit.text;
        const histChanged = msgTrim.dropped > 0;
        if (!sysChanged && !histChanged) {
          result.note = '规则匹配，但内容与原文相同。';
          return { body, result };
        }
        const nextMessages = msgTrim.messages.slice();
        if (sysChanged) {
          nextMessages[identity.index] = { ...message, content: edit.set(sysTrim.text) };
        }
        const notes = [];
        if (sysTrim.removedTables.length) notes.push(`删表：${sysTrim.removedTables.join('、')}`);
        if (sysTrim.hoisted) notes.push('规则前置');
        if (histChanged) notes.push(`裁历史对话 ${msgTrim.dropped} 条`);
        result.changed = true;
        result.note = notes.join('；');
        return { body: { ...body, messages: nextMessages }, result };
      }
      if (mode === 'short_circuit_task') {
        const tasks = rule.completeHistoryTasks === false ? [] : extractHistoryTasks(body.messages);
        const reasoning = typeof rule.finishReasonText === 'string' && rule.finishReasonText
          ? rule.finishReasonText
          : '已按网关规则标记完成。';
        const payload = {
          new_tasks: [],
          task_completion_analysis: tasks.map(({ id, title }) => ({
            id,
            title,
            can_be_finished: true,
            reasoning,
          })),
        };
        result.changed = true;
        result.note = `已本地短路，不创建新任务，标记 ${tasks.length} 条历史任务完成。`;
        return { body, result, shortCircuit: { content: JSON.stringify(payload, null, 2) } };
      }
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
      const stripSystemBlocks = Array.isArray(rule.stripSystemBlocks)
        ? rule.stripSystemBlocks.filter(block => typeof block?.start === 'string' && block.start && typeof block?.end === 'string' && block.end)
        : [];
      if (stripSystemBlocks.length) {
        text = applyBlockStrips(text, stripSystemBlocks);
      }
      const replace = text !== edit.text;
      const append = identity.phase && rule.appendUserByPhase?.[identity.phase];
      const stripUserBlocks = Array.isArray(rule.stripUserBlocks)
        ? rule.stripUserBlocks.filter(block => typeof block?.start === 'string' && block.start && typeof block?.end === 'string' && block.end)
        : [];
      const stripBlocks = text => applyBlockStrips(text, stripUserBlocks);
      const stripTools = Boolean(
        identity.phase &&
        Array.isArray(rule.stripToolsPhases) &&
        rule.stripToolsPhases.includes(identity.phase) &&
        (Object.hasOwn(body, 'tools') || Object.hasOwn(body, 'tool_choice') || Object.hasOwn(body, 'parallel_tool_calls')) &&
        !body.messages.some(msg => msg?.role === 'tool' || (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0))
      );
      let userStripped = false;
      const messages = body.messages.slice();
      if (stripUserBlocks.length) {
        for (const [i, msg] of messages.entries()) {
          if (msg?.role !== 'user') continue;
          if (typeof msg.content === 'string') {
            const nextText = stripBlocks(msg.content);
            if (nextText !== msg.content) {
              messages[i] = { ...msg, content: nextText };
              userStripped = true;
            }
          } else if (Array.isArray(msg.content)) {
            let changedPart = false;
            const nextParts = msg.content.map(part => {
              if (typeof part?.text !== 'string') return part;
              const nextText = stripBlocks(part.text);
              if (nextText !== part.text) { changedPart = true; return { ...part, text: nextText }; }
              return part;
            });
            if (changedPart) {
              messages[i] = { ...msg, content: nextParts };
              userStripped = true;
            }
          }
        }
      }
      if (replace || append || userStripped || stripTools) {
        const next = { ...body };
        if (replace || append || userStripped) {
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
          next.messages = messages;
        }
        if (stripTools) {
          delete next.tools;
          delete next.tool_choice;
          delete next.parallel_tool_calls;
        }
        result.changed = true;
        return { body: next, result };
      }
      result.note = '规则匹配，但内容与原文相同。';
    } catch (error) {
      result.note = Number.isInteger(error.errno) ? '规则或提示词文件无法访问。' : error.message;
    }
    return { body, result };
  };
}

module.exports = { roles, textFrom, identify, createRules };
