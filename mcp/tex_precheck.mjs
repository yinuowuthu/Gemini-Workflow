import path from 'node:path';

// Scan ordinary LaTeX source. Comments and literal examples do not define labels or environments.
const literalEnvironments = new Set([
  'verbatim', 'verbatim*', 'Verbatim', 'Verbatim*', 'BVerbatim', 'LVerbatim',
  'lstlisting', 'minted', 'comment', 'filecontents', 'filecontents*', 'luacode', 'luacode*',
]);
const singletonEnvironments = new Set(['abstract', 'IEEEkeywords']);
const safeLabel = /^[\p{L}\p{N}:_.+/@-]+$/u;
const macroDeclaration = /^(?:newcommand|renewcommand|providecommand|DeclareRobustCommand|def|gdef|edef|xdef|NewDocumentCommand|newenvironment|renewenvironment)$/;
const literalCommand = /^(?:verb|lstinline|mintinline|url|path|nolinkurl)$/;
const titleArgument = /\\(?:caption|(?:sub){0,2}section|chapter|(?:sub)?paragraph|title)\*?(?:\[[^\]]*\])?\s*$/;
const conditional = /^if(?:cat|num|dim|odd|vmode|hmode|mmode|inner|void|hbox|vbox|x|eof|true|false|case|defined|csname|fontchar|incsname)?$/;

export function scanTex(content) {
  const definitions = [];
  const issues = [];
  const groups = [];
  const inputs = [];
  let documentRoot = false;
  let line = 1;
  let literal = '';
  let disabled = 0;
  const control = /[A-Za-z@]+|./y;
  const lines = content.split(/\r\n|\n|\r/);
  for (const raw of lines) {
    if (literal) {
      if (!raw.trimStart().startsWith('\\end{' + literal + '}')) {
        line++;
        continue;
      }
      literal = '';
      line++;
      continue;
    }
    // TeX category-code changes can redefine any of the syntax this scanner relies on.
    let definesMacro = false;
    for (let i = 0; i < raw.length; i++) {
      const char = raw[i];
      if (char === '\\') {
        control.lastIndex = i + 1;
        const command = control.exec(raw)?.[0] || '';
        i += command.length;
        if (literalCommand.test(command)) {
          const prefix = command === 'verb' ? /^\*?/ : /^\*?(?:\[[^\]]*\])?/;
          i += prefix.exec(raw.slice(i + 1))[0].length;
          if (command === 'mintinline') i += /^\{[^{}]*\}/.exec(raw.slice(i + 1))?.[0].length ?? 0;
          const delimiter = raw[i + 1];
          if (delimiter === '{' && command !== 'verb') {
            const end = raw.indexOf('}', i + 2);
            i = end < 0 ? raw.length : end;
          } else {
            const end = delimiter ? raw.indexOf(delimiter, i + 2) : -1;
            i = end < 0 ? raw.length : end;
          }
          continue;
        }
        if (command === 'catcode') return { definitions: [], issues: [], inputs: [], documentRoot: false };
        if (conditional.test(command)) {
          disabled++;
          continue;
        }
        if (disabled && command === 'fi') disabled--;
        if (disabled) continue;
        if (macroDeclaration.test(command)) definesMacro = true;
        if (definesMacro || groups.at(-1)?.macro) continue;
        if (command === 'documentclass') documentRoot = true;
        if (!['begin', 'label', 'input', 'include'].includes(command)) continue;
        const remainder = raw.slice(i + 1);
        const sameLine = /^\s*\{([^{}]+)\}/.exec(remainder);
        const arg = sameLine ?? (/^\s*(?:%.*)?$/.test(remainder) ? /^\s*\{([^{}]+)\}/.exec(lines[line] || '') : null);
        if (!arg) continue;
        const value = arg[1].trim();
        if (sameLine) i += sameLine[0].length;
        if (command === 'input' || command === 'include') {
          if (/^[\w./-]+$/.test(value)) inputs.push(/\.tex$/i.test(value) ? value : value + '.tex');
        } else if (command === 'begin' && literalEnvironments.has(value)) {
          const end = raw.indexOf('\\end{' + value + '}', i + 1);
          if (end >= 0 && value === 'comment') i = end + value.length + 5;
          else {
            literal = value;
            break;
          }
        } else if (command === 'label' ? safeLabel.test(value) : singletonEnvironments.has(value)) {
          definitions.push({ kind: command === 'label' ? 'label' : 'environment', value, line });
        }
      } else if (char === '%') {
        if (!disabled && /\d/.test(raw[i - 1] || '')) {
          // Flag only a closing brace swallowed by this comment when the live group remains open.
          // A number followed by a real trailing comment is valid and cannot be inferred from prose alone.
          const tail = raw.slice(i + 1);
          const group = groups.at(-1);
          if (group && !group.macro) {
            const brace = /(?<!\\)(?:\\\\)*\}/.test(tail);
            if (brace || (group.title && /^\s*[\p{L}]+\s+[\p{L}]/u.test(tail))) {
              group.swallowed ??= { line, brace };
            }
          }
        }
        break;
      } else if (!disabled && char === '{') {
        groups.push({ macro: definesMacro || groups.at(-1)?.macro, title: titleArgument.test(raw.slice(Math.max(0, i - 512), i)) });
      } else if (!disabled && char === '}') {
        groups.pop();
      }
    }
    line++;
  }
  for (const { swallowed } of groups) {
    if (!swallowed) continue;
    const afterPercent = swallowed.brace ? '右花括号' : '后续文字';
    issues.push({ line: swallowed.line, message: '数字后的未转义 % 注释掉了同行的' + afterPercent + '，对应分组未闭合。百分号应写作 \\%。' });
  }
  return { definitions, issues, inputs, documentRoot };
}

function duplicateDefinitions(definitions) {
  const groups = new Map();
  for (const entry of definitions) {
    const key = entry.kind + ':' + entry.value;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

const commandText = ({ kind, value }) => (kind === 'label' ? '\\label{' : '\\begin{') + value + '}';

export function checkTexFile(content) {
  const { issues, definitions } = scanTex(content);
  for (const [first, ...rest] of duplicateDefinitions(definitions.filter(({ kind }) => kind === 'label'))) {
    for (const duplicate of rest) {
      issues.push({ line: duplicate.line, message: '重复的 ' + commandText(first) + '，首次定义在第 ' + first.line + ' 行。' });
    }
  }
  return issues;
}

export function checkTexArtifacts(files) {
  const scannedFiles = files.map((file) => ({ ...file, ...scanTex(file.content) }));
  const documents = scannedFiles.filter(({ documentRoot }) => documentRoot);
  const issues = [];
  for (const file of scannedFiles) {
    for (const { line, message } of file.issues) {
      issues.push({ location: file.taskId + '/' + file.path + ':L' + line, taskIds: [file.taskId], issue: message,
        fix: '转义正文中的百分号，保留参数的右花括号和原有内容。' });
    }
  }
  const duplicateGroups = new Map();
  const mergeDefinitions = (candidates) => {
    const definitions = candidates.flatMap((file) => file.definitions.map((entry) => ({ ...entry, path: file.path, taskId: file.taskId })));
    for (const group of duplicateDefinitions(definitions)) duplicateGroups.set(JSON.stringify(group), group);
  };
  if (documents.length <= 1) {
    mergeDefinitions(scannedFiles);
  } else {
    // Separate standalone documents have independent namespaces. Follow their literal includes.
    const assigned = new Set();
    for (const document of documents) {
      const scope = new Set();
      const visit = (file) => {
        if (scope.has(file)) return;
        scope.add(file);
        assigned.add(file);
        for (const input of file.inputs) {
          const relative = path.posix.join(path.posix.dirname(file.path), input);
          const matches = scannedFiles.filter((candidate) => !candidate.documentRoot &&
            (candidate.path === relative || candidate.path === input));
          const own = matches.filter(({ taskId }) => taskId === file.taskId);
          if (own.length === 1) visit(own[0]);
          else if (matches.length === 1) visit(matches[0]);
        }
      };
      visit(document);
      mergeDefinitions(scannedFiles.filter((file) => scope.has(file)));
    }
    for (const file of scannedFiles.filter((file) => !assigned.has(file))) mergeDefinitions([file]);
  }
  for (const group of duplicateGroups.values()) {
    const [first, ...rest] = group;
    const location = (entry) => entry.taskId + '/' + entry.path + ':L' + entry.line;
    const command = commandText(first);
    issues.push({
      location: location(first),
      taskIds: [...new Set(group.map(({ taskId }) => taskId))],
      issue: '重复定义 ' + command + '。其他位置：' + rest.map(location).join('、'),
      fix: first.kind === 'label'
        ? '按共享契约确定标签归属，修正其余定义和相关引用。契约未指定时，保留 ' + location(first) + ' 的定义。'
        : '按共享契约保留所属正文，移除重复环境或占位。契约未指定时，保留 ' + location(first) + ' 的环境。',
    });
  }
  return issues;
}
