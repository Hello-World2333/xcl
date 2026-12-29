import fs from 'node:fs';
import path from 'node:path';

/**
 * EXCL / XCL source formatters.
 *
 * EXCL is whitespace-sensitive: calls/member access/indexing/type applications and
 * bindings (`name:Type=value`) rely on token adjacency. The EXCL formatter therefore
 * works on a lossless token stream and only changes whitespace that is known to be
 * syntactically insignificant (indentation, spacing between separated tokens, inner
 * brace padding and line wrapping). Macro definitions and macro-key adjacency are
 * preserved, including macro keys defined in files pulled in via `#include`.
 *
 * XCL is whitespace-insensitive; the XCL formatter parses top-level expressions and
 * structural calls, reflows them within the configured width and keeps `line()` as
 * the only semantic line break.
 */

export type FormatLanguage = 'excl' | 'xcl';
export type LineEnding = 'lf' | 'crlf' | 'preserve';
export type WrapMode = 'fill' | 'onePerLine';
export type ObjectWrap = 'preserve' | 'always' | 'never';

export interface FormatOptions {
  /** Spaces per indentation level (default 4). */
  indentSize?: number;
  /** Use tabs instead of spaces for indentation (default false). */
  useTabs?: boolean;
  /** Preferred maximum line width; 0 disables wrapping (default 100). */
  printWidth?: number;
  /** Add spaces inside single-line braces `{ a=1 }` (default true). */
  spaceInsideBraces?: boolean;
  /** Keep a final newline in non-empty output (default true). */
  finalNewline?: boolean;
  /** Strip trailing whitespace from output lines (default true). */
  trimTrailingWhitespace?: boolean;
  /** Maximum consecutive blank lines to keep (default 1; 0 removes them). */
  maxBlankLines?: number;
  /** Break and indent after semantic newline followed by `|` (default true). */
  linePipeIndent?: boolean;
  /** Force a source line break after `line()` / `newline` (default true). */
  breakAfterNewline?: boolean;
  /** Extra indent width for continuation lines; defaults to `indentSize`. */
  continuationIndentSize?: number;
  /** Output line ending (default `lf`). */
  lineEnding?: LineEnding;
  /** Long-line wrapping style (default `fill`). */
  wrapMode?: WrapMode;
  /** Add spaces inside brackets `[ 1 2 ]` (default false). */
  spaceInsideBrackets?: boolean;
  /** Put closing brackets on their own line when multiline (default true). */
  closingBracketOnOwnLine?: boolean;
  /** Object literal wrapping style (default `preserve`). */
  objectWrap?: ObjectWrap;
  /** Blank lines after a directive block before code (default 0). */
  blankLinesAfterDirectives?: number;
  /** Blank lines between top-level declarations (default 0). */
  blankLinesBetweenDeclarations?: number;
  /** Align consecutive trailing line comments (default false). */
  alignTrailingComments?: boolean;
  /** Spaces between code and a trailing `//` comment (default 1). */
  spaceBeforeLineComment?: number;
}

/** Formatting context (not stored in `.exclfmt.json`). */
export interface FormatContext {
  /** Path of the EXCL file being formatted, used to resolve relative `#include`s. */
  filePath?: string;
  /** Optional file reader (e.g. unsaved editor buffers); defaults to `node:fs`. */
  readFile?: (filePath: string) => string | undefined;
}

export interface FormatResult {
  text: string;
  changed: boolean;
}

interface ResolvedFormatOptions {
  indentSize: number;
  useTabs: boolean;
  printWidth: number;
  spaceInsideBraces: boolean;
  finalNewline: boolean;
  trimTrailingWhitespace: boolean;
  maxBlankLines: number;
  linePipeIndent: boolean;
  breakAfterNewline: boolean;
  continuationIndentSize: number;
  lineEnding: LineEnding;
  wrapMode: WrapMode;
  spaceInsideBrackets: boolean;
  closingBracketOnOwnLine: boolean;
  objectWrap: ObjectWrap;
  blankLinesAfterDirectives: number;
  blankLinesBetweenDeclarations: number;
  alignTrailingComments: boolean;
  spaceBeforeLineComment: number;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function resolveOptions(options: FormatOptions = {}): ResolvedFormatOptions {
  const indentSize = clampInt(options.indentSize, 4, 1, 16);
  return {
    indentSize,
    useTabs: options.useTabs === true,
    printWidth: options.printWidth === undefined ? 100 : clampInt(options.printWidth, 100, 0, 10000),
    spaceInsideBraces: options.spaceInsideBraces !== false,
    finalNewline: options.finalNewline !== false,
    trimTrailingWhitespace: options.trimTrailingWhitespace !== false,
    maxBlankLines: options.maxBlankLines === undefined ? 1 : clampInt(options.maxBlankLines, 1, 0, 1000),
    linePipeIndent: options.linePipeIndent !== false,
    breakAfterNewline: options.breakAfterNewline !== false,
    continuationIndentSize:
      options.continuationIndentSize === undefined
        ? indentSize
        : clampInt(options.continuationIndentSize, indentSize, 0, 16),
    lineEnding: options.lineEnding ?? 'lf',
    wrapMode: options.wrapMode ?? 'fill',
    spaceInsideBrackets: options.spaceInsideBrackets === true,
    closingBracketOnOwnLine: options.closingBracketOnOwnLine !== false,
    objectWrap: options.objectWrap ?? 'preserve',
    blankLinesAfterDirectives: clampInt(options.blankLinesAfterDirectives, 0, 0, 3),
    blankLinesBetweenDeclarations: clampInt(options.blankLinesBetweenDeclarations, 0, 0,3),
    alignTrailingComments: options.alignTrailingComments === true,
    spaceBeforeLineComment: clampInt(options.spaceBeforeLineComment, 1, 1, 4),
  };
}

function renderIndentColumns(columns: number, opts: ResolvedFormatOptions): string {
  if (columns <= 0) return '';
  if (!opts.useTabs) return ' '.repeat(columns);
  const tabs = Math.floor(columns / opts.indentSize);
  const spaces = columns % opts.indentSize;
  return '\t'.repeat(tabs) + ' '.repeat(spaces);
}

function indentText(level: number, opts: ResolvedFormatOptions): string {
  return renderIndentColumns(level * opts.indentSize, opts);
}

function indentWithExtra(level: number, extraColumns: number, opts: ResolvedFormatOptions): string {
  return renderIndentColumns(level * opts.indentSize + extraColumns, opts);
}

function visualWidth(text: string, opts: ResolvedFormatOptions): number {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? opts.indentSize : 1;
  return width;
}

function resolveEol(source: string, opts: ResolvedFormatOptions): string {
  if (opts.lineEnding === 'crlf') return '\r\n';
  if (opts.lineEnding === 'preserve') return source.includes('\r\n') ? '\r\n' : '\n';
  return '\n';
}

function findTrailingLineComment(line: string): number {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') return i;
  }
  return -1;
}

function alignTrailingComments(lines: string[], opts: ResolvedFormatOptions): string[] {
  if (!opts.alignTrailingComments) return lines;
  const result = lines.slice();
  const entryOf = (line: string): { code: string; comment: string } | null => {
    if (line.trimStart().startsWith('#')) return null;
    const idx = findTrailingLineComment(line);
    if (idx < 0) return null;
    const code = line.slice(0, idx).replace(/[ \t]+$/g, '');
    if (code.trim() === '') return null;
    return { code, comment: line.slice(idx) };
  };
  let i = 0;
  while (i < result.length) {
    const first = entryOf(result[i]);
    if (!first) {
      i++;
      continue;
    }
    const group: Array<{ index: number; code: string; comment: string }> = [];
    let maxWidth = 0;
    let j = i;
    while (j < result.length) {
      const entry = entryOf(result[j]);
      if (!entry) break;
      group.push({ index: j, ...entry });
      maxWidth = Math.max(maxWidth, visualWidth(entry.code, opts));
      j++;
    }
    const target = maxWidth + opts.spaceBeforeLineComment;
    for (const entry of group) {
      const gap = Math.max(opts.spaceBeforeLineComment, target - visualWidth(entry.code, opts));
      result[entry.index] = entry.code + ' '.repeat(gap) + entry.comment;
    }
    i = j;
  }
  return result;
}

function normalizeOutputLines(lines: string[], opts: ResolvedFormatOptions, source: string): string {
  const eol = resolveEol(source, opts);
  const aligned = alignTrailingComments(lines, opts);
  // Drop leading/trailing empty lines; formatter output is always compact at file edges.
  let start = 0;
  let end = aligned.length;
  while (start < end && aligned[start].trim() === '') start++;
  while (end > start && aligned[end - 1].trim() === '') end--;
  if (start >= end) return '';
  const slice = aligned.slice(start, end);
  const cleaned: string[] = [];
  const maxBlankLimit = Math.max(
    opts.maxBlankLines,
    opts.blankLinesAfterDirectives,
    opts.blankLinesBetweenDeclarations,
  );
  let blankRun = 0;
  for (const line of slice) {
    const text = opts.trimTrailingWhitespace ? line.replace(/[ \t]+$/g, '') : line;
    if (text.trim() === '') {
      blankRun++;
      if (blankRun <= maxBlankLimit) cleaned.push(text);
    } else {
      blankRun = 0;
      cleaned.push(text);
    }
  }
  return cleaned.join(eol) + (opts.finalNewline ? eol : '');
}

/* ================================================================== *
 * EXCL formatter
 * ================================================================== */

type ExclTokenKind =
  | 'ident'
  | 'number'
  | 'string'
  | 'punct'
  | 'lineComment'
  | 'blockComment'
  | 'directive';

interface ExclToken {
  kind: ExclTokenKind;
  raw: string;
  start: number;
  end: number;
  /** Number of newline characters in the whitespace gap before this token. */
  newlinesBefore: number;
  /** True when any whitespace (horizontal or newline) preceded this token. */
  whitespaceBefore: boolean;
}

const EXCL_PUNCT1 = new Set('()[]{}<>=:$,.|-@?+*/%;'.split(''));

function scanExclTokens(source: string): ExclToken[] {
  const tokens: ExclToken[] = [];
  const len = source.length;
  let i = 0;
  let newlines = 0;
  let hadWhitespace = false;

  const push = (kind: ExclTokenKind, start: number) => {
    tokens.push({
      kind,
      raw: source.slice(start, i),
      start,
      end: i,
      newlinesBefore: newlines,
      whitespaceBefore: hadWhitespace,
    });
    newlines = 0;
    hadWhitespace = false;
  };

  while (i < len) {
    while (i < len && /\s/.test(source[i])) {
      if (source[i] === '\n') newlines++;
      hadWhitespace = true;
      i++;
    }
    if (i >= len) break;
    const start = i;
    const ch = source[i];

    if (source.startsWith('//', i)) {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
      push('lineComment', start);
      continue;
    }

    if (source.startsWith('/*', i)) {
      i += 2;
      while (i < len && !source.startsWith('*/', i)) i++;
      if (i < len) i += 2;
      push('blockComment', start);
      continue;
    }

    if (ch === '#' && /^#(?:define|include)\b/.test(source.slice(i))) {
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
      push('directive', start);
      continue;
    }

    if (ch === '"') {
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        if (source[i] === '\n') break;
        i++;
      }
      push('string', start);
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(source[i + 1] ?? ''))) {
      const m = /^-?[0-9]+(?:\.[0-9]+)?(?:en[0-9]+|e[+-]?[0-9]+)?/.exec(source.slice(i));
      if (m) {
        i += m[0].length;
        push('number', start);
        continue;
      }
    }

    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
      const text = m ? m[0] : ch;
      i += text.length;
      push('ident', start);
      continue;
    }

    if (source.startsWith('...', i)) {
      i += 3;
      push('punct', start);
      continue;
    }
    if (source.startsWith(':=', i)) {
      i += 2;
      push('punct', start);
      continue;
    }
    if (EXCL_PUNCT1.has(ch)) {
      i++;
      push('punct', start);
      continue;
    }

    // Unknown character: keep it as an atomic token instead of throwing.
    i += ch.length;
    push('punct', start);
  }
  return tokens;
}

function unescapeIncludePath(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const esc = raw[++i] ?? '';
    if (esc === 'n') out += '\n';
    else if (esc === 't') out += '\t';
    else if (esc === 'r') out += '\r';
    else if (esc === '"') out += '"';
    else if (esc === '\\') out += '\\';
    else if (esc === '0') out += '\0';
    else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      out += esc;
    }
  }
  return out;
}

/** Extract the macro key and replacement body from a `#define` directive. */
function parseDefineDirective(directiveRaw: string): { key: string; body: string } | undefined {
  const rest = directiveRaw.replace(/^#define\b/, '').trimStart();
  const parts = scanExclTokens(rest);
  if (parts.length === 0) return undefined;
  let key = parts[0].raw;
  let last = 0;
  for (let i = 1; i < parts.length; i++) {
    if (parts[last].end !== parts[i].start) break;
    key += parts[i].raw;
    last = i;
  }
  const after = rest.slice(parts[last].end);
  const bodyTokens = scanExclTokens(after);
  let commentStart: number | undefined;
  for (const tok of bodyTokens) {
    if (tok.kind === 'lineComment') {
      commentStart = tok.start;
      break;
    }
  }
  const body = after.slice(0, commentStart).trim();
  return { key, body };
}

/** Collect macro definitions from the file and its recursive `#include`s. */
function collectMacroDefinitions(
  source: string,
  context: FormatContext,
  rootTokens?: ExclToken[],
): Map<string, string> {
  const macros = new Map<string, string>();
  const visited = new Set<string>();
  const readSource = (filePath: string): string | undefined => {
    if (context.readFile) {
      const content = context.readFile(filePath);
      return typeof content === 'string' ? content : undefined;
    }
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  };
  const visit = (text: string, filePath: string | undefined, preScanned?: ExclToken[]) => {
    const current = filePath ? path.resolve(filePath) : undefined;
    if (current) {
      if (visited.has(current)) return;
      visited.add(current);
    }
    const scanned = preScanned ?? scanExclTokens(text);
    const baseDir = current ? path.dirname(current) : process.cwd();
    for (const tok of scanned) {
      if (tok.kind !== 'directive') continue;
      if (/^#define\b/.test(tok.raw)) {
        const define = parseDefineDirective(tok.raw);
        if (define) macros.set(define.key, define.body);
      } else if (/^#include\b/.test(tok.raw)) {
        const m = /^#include\s+"((?:\\.|[^"\\])*)"/.exec(tok.raw.replace(/\r$/, ''));
        if (!m) continue;
        const includeName = unescapeIncludePath(m[1]);
        const target = path.isAbsolute(includeName)
          ? path.resolve(includeName)
          : path.resolve(baseDir, includeName);
        if (visited.has(target)) continue;
        const included = readSource(target);
        if (included !== undefined) visit(included, target);
      }
    }
  };
  visit(source, context.filePath, rootTokens);
  return macros;
}

function isCodeToken(tok: ExclToken): boolean {
  return tok.kind !== 'lineComment' && tok.kind !== 'blockComment' && tok.kind !== 'directive';
}

function matchMacroAt(
  tokens: ExclToken[],
  startIdx: number,
  macros: Map<string, string>,
): { endIdx: number; key: string } | null {
  let concat = '';
  let matched: { endIdx: number; key: string } | null = null;
  let prevEnd = -1;
  for (let j = startIdx; j < tokens.length; j++) {
    const tok = tokens[j];
    if (!isCodeToken(tok)) break;
    if (j > startIdx && prevEnd !== tok.start) break;
    concat += tok.raw;
    if (concat.length > 256) break;
    if (macros.has(concat)) matched = { endIdx: j, key: concat };
    prevEnd = tok.end;
  }
  return matched;
}

function replaceFirstMacro(text: string, macros: Map<string, string>): string | undefined {
  const tokens = scanExclTokens(text);
  for (let i = 0; i < tokens.length; i++) {
    if (!isCodeToken(tokens[i])) continue;
    const match = matchMacroAt(tokens, i, macros);
    if (!match) continue;
    const body = macros.get(match.key)!;
    return text.slice(0, tokens[i].start) + body + text.slice(tokens[match.endIdx].end);
  }
  return undefined;
}

function expandMacroText(text: string, macros: Map<string, string>, maxDepth = 32): string {
  let cur = text;
  const seen = new Set<string>([cur]);
  for (let depth = 0; depth < maxDepth; depth++) {
    const next = replaceFirstMacro(cur, macros);
    if (next === undefined || next === cur || next.length > 4096 || seen.has(next)) return cur;
    seen.add(next);
    cur = next;
  }
  return cur;
}

type SemanticKind = 'newline' | 'pipe' | null;

function classifyMacroSemantic(body: string, macros: Map<string, string>): SemanticKind {
  const expanded = expandMacroText(body, macros);
  const toks = scanExclTokens(expanded).filter(isCodeToken);
  if (toks.length === 1 && toks[0].kind === 'punct' && toks[0].raw === '|') return 'pipe';
  if (toks.length === 1 && toks[0].kind === 'ident' && toks[0].raw === 'newline') return 'newline';
  if (
    toks.length === 3 &&
    toks[0].kind === 'ident' &&
    toks[0].raw === 'line' &&
    toks[1].raw === '(' &&
    toks[2].raw === ')' &&
    toks[0].end === toks[1].start &&
    toks[1].end === toks[2].start
  ) {
    return 'newline';
  }
  return null;
}

interface SemanticGroup {
  start: number;
  end: number;
}

interface ExclSemanticInfo {
  protectedIdx: Set<number>;
  macroMatches: Map<number, { endIdx: number; key: string }>;
  newlineGroups: SemanticGroup[];
  pipeGroups: SemanticGroup[];
  newlineStartIdx: Map<number, SemanticGroup>;
  pipeStartIdx: Map<number, SemanticGroup>;
}

function analyzeExclSemantics(
  tokens: ExclToken[],
  source: string,
  context: FormatContext,
): ExclSemanticInfo {
  const macros = collectMacroDefinitions(source, context, tokens);
  const protectedIdx = new Set<number>();
  const macroMatches = new Map<number, { endIdx: number; key: string }>();
  const newlineGroups: SemanticGroup[] = [];
  const pipeGroups: SemanticGroup[] = [];
  const newlineStartIdx = new Map<number, SemanticGroup>();
  const pipeStartIdx = new Map<number, SemanticGroup>();

  const codeIndexes: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (isCodeToken(tokens[i])) codeIndexes.push(i);
  }

  // Match macro keys first so macro occurrences are never re-classified as plain tokens.
  let k = 0;
  while (k < codeIndexes.length) {
    const tokenIdx = codeIndexes[k];
    const match = macros.size > 0 ? matchMacroAt(tokens, tokenIdx, macros) : null;
    if (match) {
      macroMatches.set(tokenIdx, match);
      let consumed = 0;
      for (let p = tokenIdx; p <= match.endIdx; p++) {
        if (isCodeToken(tokens[p])) {
          protectedIdx.add(p);
          consumed++;
        }
      }
      const kind = classifyMacroSemantic(macros.get(match.key)!, macros);
      if (kind === 'newline') {
        const group = { start: tokenIdx, end: match.endIdx };
        newlineGroups.push(group);
        newlineStartIdx.set(group.start, group);
      } else if (kind === 'pipe') {
        const group = { start: tokenIdx, end: match.endIdx };
        pipeGroups.push(group);
        pipeStartIdx.set(group.start, group);
      }
      k += Math.max(1, consumed);
    } else {
      k++;
    }
  }

  const isBareNewlineEligible = (idx: number): boolean => {
    const tok = tokens[idx];
    if (tok.kind !== 'ident' || tok.raw !== 'newline' || protectedIdx.has(idx)) return false;
    const prev = tokens[idx - 1];
    if (prev && prev.end === tok.start && prev.raw === '.') return false;
    const next = tokens[idx + 1];
    if (next && next.start === tok.end && (next.raw === '=' || next.raw === ':=' || next.raw === ':' || next.raw === '(')) {
      return false;
    }
    return true;
  };

  // Classify literal `line()`, `newline` word, and `|` tokens.
  for (let ci = 0; ci < codeIndexes.length; ci++) {
    const idx = codeIndexes[ci];
    if (protectedIdx.has(idx)) continue;
    const tok = tokens[idx];
    if (tok.raw === 'line' && tok.kind === 'ident') {
      const t1 = tokens[idx + 1];
      const t2 = tokens[idx + 2];
      if (
        t1 && t2 &&
        t1.raw === '(' && t2.raw === ')' &&
        tok.end === t1.start && t1.end === t2.start &&
        !protectedIdx.has(idx + 1) && !protectedIdx.has(idx + 2)
      ) {
        const group = { start: idx, end: idx + 2 };
        newlineGroups.push(group);
        newlineStartIdx.set(group.start, group);
        protectedIdx.add(idx);
        protectedIdx.add(idx + 1);
        protectedIdx.add(idx + 2);
        continue;
      }
    }
    if (tok.kind === 'punct' && tok.raw === '|') {
      const group = { start: idx, end: idx };
      pipeGroups.push(group);
      pipeStartIdx.set(group.start, group);
      continue;
    }
    if (isBareNewlineEligible(idx)) {
      const group = { start: idx, end: idx };
      newlineGroups.push(group);
      newlineStartIdx.set(group.start, group);
    }
  }

  newlineGroups.sort((a, b) => a.start - b.start);
  pipeGroups.sort((a, b) => a.start - b.start);
  return {
    protectedIdx,
    macroMatches,
    newlineGroups,
    pipeGroups,
    newlineStartIdx,
    pipeStartIdx,
  };
}

function findFnParenOpen(tokens: ExclToken[], openParenIdx: number): boolean {
  let i = openParenIdx - 1;
  while (i >= 0 && (tokens[i].kind === 'blockComment' || tokens[i].kind === 'lineComment')) i--;
  if (i < 0) return false;
  const prev = tokens[i];
  if (prev.raw === 'fn' && tokens[openParenIdx].start === prev.end) return true;
  if (prev.raw !== '>') return false;
  // Walk back to the matching '<' of a `fn<...>` generic parameter list.
  let depth = 0;
  for (let j = i - 1; j >= 0; j--) {
    const tok = tokens[j];
    if (tok.kind === 'lineComment' || tok.kind === 'blockComment' || tok.kind === 'directive') continue;
    if (tok.raw === '>' && !(tokens[j - 1]?.raw === '-' && tokens[j - 1].end === tok.start)) {
      depth++;
      continue;
    }
    if (tok.raw === '<') {
      if (depth === 0) {
        let p = j - 1;
        while (p >= 0 && (tokens[p].kind === 'lineComment' || tokens[p].kind === 'blockComment')) p--;
        return p >= 0 && tokens[p].raw === 'fn' && tokens[p].end === tok.start;
      }
      depth--;
    }
  }
  return false;
}

const EXCL_OPEN_FOR_CLOSE: Record<string, '(' | '[' | '{'> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

function prevCodeTokenIndex(tokens: ExclToken[], from: number): number {
  for (let i = from; i >= 0; i--) {
    if (isCodeToken(tokens[i])) return i;
  }
  return -1;
}

function isObjectOpenToken(
  tokens: ExclToken[],
  idx: number,
  stack: Array<{ raw: '(' | '[' | '{'; idx: number }>,
): boolean {
  const p = prevCodeTokenIndex(tokens, idx - 1);
  if (p < 0) return false;
  const prev = tokens[p];
  if (prev.raw === '(') return !findFnParenOpen(tokens, p);
  if (prev.raw === ')' || prev.raw === 'fn') return false;
  const top = stack.length > 0 ? stack[stack.length - 1] : null;
  if (top && top.raw === '(' && findFnParenOpen(tokens, top.idx)) {
    return (
      prev.raw === ':' ||
      prev.raw === ':=' ||
      prev.raw === '=' ||
      prev.raw === '[' ||
      prev.raw === '<' ||
      prev.raw === ','
    );
  }
  return (
    prev.raw === '=' ||
    prev.raw === ':=' ||
    prev.raw === ':' ||
    prev.raw === '[' ||
    prev.raw === '<' ||
    prev.raw === ',' ||
    prev.raw === '}' ||
    prev.raw === ']'
  );
}

interface ExclStructureInfo {
  matchingClose: Map<number, number>;
  objectOpens: Set<number>;
  declarationStarts: Set<number>;
}

function analyzeExclStructure(tokens: ExclToken[]): ExclStructureInfo {
  const matchingClose = new Map<number, number>();
  const objectOpens = new Set<number>();
  const declarationStarts = new Set<number>();
  const stack: Array<{ raw: '(' | '[' | '{'; idx: number }> = [];
  const isOpen = (raw: string): raw is '(' | '[' | '{' => raw === '(' || raw === '[' || raw === '{';

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!isCodeToken(tok)) continue;
    const raw = tok.raw;

    if (stack.length === 0 && (i === 0 || tok.newlinesBefore > 0) && tok.kind === 'ident') {
      const local: string[] = [];
      for (let j = i; j < tokens.length; j++) {
        const t = tokens[j];
        if (t.kind === 'directive') break;
        if (!isCodeToken(t)) continue;
        if (j > i && t.newlinesBefore > 0) break;
        if (t.raw === ')' || t.raw === ']' || t.raw === '}') {
          if (local.length > 0) local.pop();
        } else if (isOpen(t.raw)) {
          local.push(t.raw);
        } else if (local.length === 0 && (t.raw === '=' || t.raw === ':=')) {
          declarationStarts.add(i);
          break;
        }
      }
    }

    if (isOpen(raw)) {
      if (raw === '{' && isObjectOpenToken(tokens, i, stack)) objectOpens.add(i);
      stack.push({ raw, idx: i });
    } else if (raw === ')' || raw === ']' || raw === '}') {
      const need = EXCL_OPEN_FOR_CLOSE[raw];
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].raw === need) {
          matchingClose.set(stack[s].idx, i);
          stack.splice(s, 1);
          break;
        }
      }
    }
  }
  return { matchingClose, objectOpens, declarationStarts };
}

function estimateContainerFlatWidth(
  tokens: ExclToken[],
  openIdx: number,
  closeIdx: number,
  opts: ResolvedFormatOptions,
): number {
  let width = 0;
  let hasPrev = false;
  for (let i = openIdx; i <= closeIdx; i++) {
    const tok = tokens[i];
    if (!isCodeToken(tok)) continue;
    if (hasPrev && tok.whitespaceBefore) width += 1;
    width += visualWidth(tokFirstLine(tok.raw), opts);
    hasPrev = true;
  }
  return width;
}

interface ExclFrame {
  kind: '(' | '[' | '{';
  /** Indentation level of the line on which the opener was emitted. */
  openerLineIndent: number;
  /** Indentation level for lines inside this frame. */
  indent: number;
  /** Whether a newline / wrap occurred directly inside this frame. */
  broken: boolean;
  /** Object literal frame (vs block/call). */
  object: boolean;
  /** wrapMode=onePerLine applies inside this frame. */
  forceOnePerLine: boolean;
}

function nextCodeTokenIndex(tokens: ExclToken[], from: number): number {
  for (let i = from; i < tokens.length; i++) {
    if (isCodeToken(tokens[i])) return i;
  }
  return -1;
}

function isCloserRaw(raw: string): boolean {
  return raw === ')' || raw === ']' || raw === '}';
}

function formatExclSource(
  source: string,
  options: FormatOptions = {},
  context: FormatContext = {},
): string {
  const opts = resolveOptions(options);
  const tokens = scanExclTokens(source);
  if (tokens.length === 0) return '';

  const semantic = analyzeExclSemantics(tokens, source, context);
  const protectedIdx = semantic.protectedIdx;
  const structure = analyzeExclStructure(tokens);
  const arrowDash = new Set<number>();
  const arrowGt = new Set<number>();
  for (let i = 0; i + 1 < tokens.length; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (a.raw === '-' && b.raw === '>' && a.end === b.start) {
      arrowDash.add(i);
      arrowGt.add(i + 1);
    }
  }

  // Precompute semantic newline / `|` layout: `line()`/`newline` followed by `|`
  // (including macro expansions) becomes an indented continuation line.
  const forcedBreakKind = new Map<number, 'newline' | 'pipe' | 'object' | 'onePerLine'>();
  const pipeIndentStarts = new Set<number>();
  const suppressBreakBefore = new Set<number>();

  for (const group of semantic.newlineGroups) {
    const nextIdx = nextCodeTokenIndex(tokens, group.end + 1);
    if (nextIdx < 0) continue;
    const nextPipe = semantic.pipeStartIdx.get(nextIdx);
    if (nextPipe && opts.linePipeIndent) {
      pipeIndentStarts.add(nextIdx);
      if (tokens[nextIdx].newlinesBefore === 0) {
        forcedBreakKind.set(nextIdx, 'pipe');
      }
      const afterPipeIdx = nextPipe.end + 1;
      const afterPipe = tokens[afterPipeIdx];
      if (
        afterPipe &&
        isCodeToken(afterPipe) &&
        afterPipe.newlinesBefore === 1 &&
        !semantic.newlineStartIdx.has(afterPipeIdx)
      ) {
        suppressBreakBefore.add(afterPipeIdx);
      }
    } else if (opts.breakAfterNewline) {
      let t = group.end + 1;
      // Keep a same-line comment attached to the newline-producing token; the
      // comment itself forces the following line break.
      if (t < tokens.length && tokens[t].kind === 'lineComment' && tokens[t].newlinesBefore === 0) {
        continue;
      }
      while (t < tokens.length && tokens[t].kind === 'blockComment' && tokens[t].newlinesBefore === 0) t++;
      if (
        t < tokens.length &&
        isCodeToken(tokens[t]) &&
        tokens[t].newlinesBefore === 0 &&
        !isCloserRaw(tokens[t].raw)
      ) {
        forcedBreakKind.set(t, 'newline');
      }
    }
  }

  const out: string[] = [];
  let cur = '';
  let pendingIndent = 0;
  let pendingExtraCols = 0;
  let curIndentLevel = 0;
  let curExtraCols = 0;
  let lineHasContent = false;
  let prev: ExclToken | null = null;
  let prevIdx = -1;
  let angleDepth = 0;
  let seenTopLevelDeclaration = false;
  const frames: ExclFrame[] = [];

  const finishLine = () => {
    out.push(opts.trimTrailingWhitespace ? cur.replace(/[ \t]+$/g, '') : cur);
    cur = '';
    lineHasContent = false;
  };

  const topIndent = () => (frames.length > 0 ? frames[frames.length - 1].indent : 0);

  const separator = (tok: ExclToken, idx: number): string => {
    if (!prev) return '';
    const p = prev;
    const pIdx = prevIdx;
    const pRaw = p.raw;
    const cRaw = tok.raw;
    const pProtected = protectedIdx.has(pIdx);
    const cProtected = protectedIdx.has(idx);

    if (tok.kind === 'directive' || p.kind === 'directive') return '';
    if (tok.kind === 'lineComment') return ' '.repeat(opts.spaceBeforeLineComment);
    if (p.kind === 'lineComment') return '';
    if (tok.kind === 'blockComment') {
      if (pRaw === '(' || pRaw === '[') return '';
      if (pRaw === '{') return ' ';
      return ' ';
    }
    if (p.kind === 'blockComment') {
      if (cRaw === ')') return '';
      if (cRaw === ']') return '';
      if (cRaw === '}') return ' ';
      return ' ';
    }

    // Any token belonging to a macro key occurrence keeps its original surrounding
    // spacing: multi-token keys (e.g. `a|b`, `123abc`, `:::`) must stay contiguous,
    // and single-token operator macros (e.g. `.`) must not get pulled into neighbors.
    if (pProtected || cProtected) return tok.whitespaceBefore ? ' ' : '';

    if (cRaw === ')') return '';
    if (cRaw === ']') {
      if (pRaw === '[') return '';
      return opts.spaceInsideBrackets ? ' ' : '';
    }
    if (cRaw === '}') {
      if (pRaw === '{') return '';
      return opts.spaceInsideBraces ? ' ' : '';
    }
    if (cRaw === ',') return '';
    if (pRaw === ',') return ' ';
    if (pRaw === '(') return '';
    if (pRaw === '[') {
      if (cRaw === ']') return '';
      return opts.spaceInsideBrackets ? ' ' : '';
    }
    if (pRaw === '{') {
      if (cRaw === '}') return '';
      return opts.spaceInsideBraces ? ' ' : '';
    }

    if (cRaw === '=' || cRaw === ':=' || cRaw === ':') return '';
    if (pRaw === '=' || pRaw === ':=' || pRaw === ':') return '';

    if (cRaw === '.') return '';
    if (pRaw === '.') return '';

    if (cRaw === '<') return '';
    if (pRaw === '<') return '';
    if (cRaw === '>') return '';
    if (arrowDash.has(idx)) return '';
    if (arrowGt.has(idx)) return '';
    if (arrowGt.has(pIdx)) return '';

    if (cRaw === '{') return ' ';

    if (cRaw === '$') return tok.whitespaceBefore ? ' ' : '';
    if (pRaw === '$') return '';

    if (cRaw === '(') return '';
    if (cRaw === '[') {
      if (pRaw === '>') return '';
      return tok.whitespaceBefore ? ' ' : '';
    }

    if (pRaw === '>') return ' ';

    if (pRaw === '...' || cRaw === '...') return tok.whitespaceBefore ? ' ' : '';

    if (cRaw === '|') return ' ';
    if (pRaw === '|') return ' ';

    return tok.whitespaceBefore ? ' ' : '';
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const raw = tok.raw;
    const isCloser = isCloserRaw(raw);
    const closerKind = isCloser ? EXCL_OPEN_FOR_CLOSE[raw] : null;
    let frameIdx = -1;
    if (closerKind) {
      for (let f = frames.length - 1; f >= 0; f--) {
        if (frames[f].kind === closerKind) {
          frameIdx = f;
          break;
        }
      }
    }
    const closerFrame = frameIdx >= 0 ? frames[frameIdx] : null;
    const forcedKind = forcedBreakKind.get(idx);

    let wantBreak =
      idx > 0 &&
      (tok.newlinesBefore > 0 || prev?.kind === 'lineComment' || prev?.kind === 'directive');

    if (idx > 0 && tok.kind === 'directive' && lineHasContent) wantBreak = true;
    if (suppressBreakBefore.has(idx) && tok.newlinesBefore === 1 && prev?.kind !== 'lineComment') {
      wantBreak = false;
    }

    const topFrameBefore = frames.length > 0 ? frames[frames.length - 1] : null;
    if (
      opts.objectWrap === 'never' &&
      topFrameBefore &&
      topFrameBefore.object &&
      !topFrameBefore.forceOnePerLine &&
      wantBreak &&
      tok.newlinesBefore > 0 &&
      tok.kind !== 'lineComment' &&
      tok.kind !== 'blockComment' &&
      tok.kind !== 'directive' &&
      prev?.kind !== 'lineComment' &&
      prev?.kind !== 'directive'
    ) {
      wantBreak = false;
    }

    let insertedBreak = false;
    if (forcedKind && lineHasContent) {
      wantBreak = true;
      insertedBreak = true;
    }
    if (
      topFrameBefore &&
      topFrameBefore.forceOnePerLine &&
      lineHasContent &&
      !isCloser &&
      tok.kind !== 'lineComment' &&
      tok.kind !== 'blockComment' &&
      tok.kind !== 'directive' &&
      tok.whitespaceBefore
    ) {
      if (tok.newlinesBefore === 0) insertedBreak = true;
      wantBreak = true;
    }

    let closerOwnLine = false;
    if (isCloser && closerFrame && lineHasContent) {
      if (!opts.closingBracketOnOwnLine && prev?.kind !== 'lineComment' && !forcedKind) {
        wantBreak = false;
      } else if (opts.closingBracketOnOwnLine && closerFrame.broken) {
        wantBreak = true;
        closerOwnLine = true;
      }
    }

    if (wantBreak) {
      let blankCount =
        !closerOwnLine && tok.newlinesBefore > 1
          ? Math.min(opts.maxBlankLines, tok.newlinesBefore - 1)
          : 0;
      if (insertedBreak) blankCount = 0;
      if (prev?.kind === 'directive' && tok.kind !== 'directive') {
        blankCount = opts.blankLinesAfterDirectives;
      }
      if (
        opts.blankLinesBetweenDeclarations > 0 &&
        structure.declarationStarts.has(idx) &&
        seenTopLevelDeclaration &&
        !insertedBreak
      ) {
        blankCount = Math.max(blankCount, opts.blankLinesBetweenDeclarations);
      }

      const continuationBreak =
        (forcedKind === 'pipe' || pipeIndentStarts.has(idx)) && opts.linePipeIndent;
      const breakIndent = isCloser && closerFrame ? closerFrame.openerLineIndent : topIndent();
      const breakExtra = isCloser && closerFrame
        ? 0
        : continuationBreak
          ? opts.continuationIndentSize
          : 0;
      if (frames.length > 0) frames[frames.length - 1].broken = true;
      finishLine();
      for (let b = 0; b < blankCount; b++) out.push('');
      pendingIndent = breakIndent;
      pendingExtraCols = breakExtra;
      curIndentLevel = breakIndent;
      curExtraCols = breakExtra;
    }

    if (isCloser && frameIdx >= 0) frames.splice(frameIdx, 1);

    const sep = lineHasContent ? separator(tok, idx) : '';
    if (
      lineHasContent &&
      sep === ' ' &&
      !isCloser &&
      raw !== '{' &&
      frames.length > 0 &&
      opts.printWidth > 0 &&
      angleDepth === 0 &&
      tok.kind !== 'directive' &&
      visualWidth(cur, opts) + 1 + visualWidth(tokFirstLine(raw), opts) > opts.printWidth
    ) {
      let wrapIndent = topIndent();
      if (isCloser && closerFrame) wrapIndent = closerFrame.openerLineIndent;
      const wrapExtra = frames.length === 0 ? opts.continuationIndentSize : 0;
      if (frames.length > 0) frames[frames.length - 1].broken = true;
      finishLine();
      pendingIndent = wrapIndent;
      pendingExtraCols = wrapExtra;
      curIndentLevel = wrapIndent;
      curExtraCols = wrapExtra;
    }

    let tokenRaw = raw;
    if ((tok.kind === 'lineComment' || tok.kind === 'directive') && opts.trimTrailingWhitespace) {
      tokenRaw = tokenRaw.replace(/[ \t]+$/g, '');
    }

    const beforeContent = lineHasContent;
    const useSep = beforeContent ? separator(tok, idx) : '';
    if (!lineHasContent) {
      cur = indentWithExtra(pendingIndent, pendingExtraCols, opts) + tokFirstLine(tokenRaw);
      curIndentLevel = pendingIndent;
      curExtraCols = pendingExtraCols;
      lineHasContent = true;
    } else {
      cur += useSep + tokFirstLine(tokenRaw);
    }

    // Block comments may span multiple lines; keep their interior text verbatim.
    if (tokenRaw.includes('\n')) {
      const parts = tokenRaw.split('\n').map((part) => part.replace(/\r$/g, ''));
      cur = (beforeContent ? cur.slice(0, cur.length - parts[0].length) : indentWithExtra(curIndentLevel, curExtraCols, opts)) + parts[0];
      for (let p = 1; p < parts.length; p++) {
        out.push(opts.trimTrailingWhitespace ? cur.replace(/[ \t]+$/g, '') : cur);
        cur = parts[p];
        lineHasContent = true;
      }
    }

    if (raw === '(' || raw === '[' || raw === '{') {
      const top = frames.length > 0 ? frames[frames.length - 1].indent : 0;
      let frame: ExclFrame;
      if (raw === '(') {
        const isFnParen = findFnParenOpen(tokens, idx);
        frame = {
          kind: '(',
          openerLineIndent: curIndentLevel,
          indent: isFnParen ? top : top + 1,
          broken: false,
          object: false,
          forceOnePerLine: false,
        };
      } else if (raw === '[') {
        frame = {
          kind: '[',
          openerLineIndent: curIndentLevel,
          indent: top + 1,
          broken: false,
          object: false,
          forceOnePerLine: false,
        };
      } else {
        const isObject = structure.objectOpens.has(idx);
        frame = {
          kind: '{',
          openerLineIndent: curIndentLevel,
          indent: curIndentLevel + 1,
          broken: false,
          object: isObject,
          forceOnePerLine: false,
        };
      }
      const closeIdx = structure.matchingClose.get(idx);
      const hasInner = closeIdx !== undefined && closeIdx > idx + 1;
      if (raw === '{' && frame.object && opts.objectWrap === 'always' && hasInner) {
        frame.broken = true;
        frame.forceOnePerLine = true;
        if (!forcedBreakKind.has(idx + 1)) forcedBreakKind.set(idx + 1, 'object');
      }
      if (
        opts.wrapMode === 'onePerLine' &&
        opts.printWidth > 0 &&
        hasInner &&
        closeIdx !== undefined &&
        (raw !== '{' || frame.object)
      ) {
        const est = estimateContainerFlatWidth(tokens, idx, closeIdx, opts);
        const existing = visualWidth(cur, opts) - visualWidth(tokFirstLine(raw), opts);
        if (existing + est > opts.printWidth) {
          frame.forceOnePerLine = true;
          frame.broken = true;
          if (!forcedBreakKind.has(idx + 1)) forcedBreakKind.set(idx + 1, 'onePerLine');
        }
      }
      frames.push(frame);
    }

    if (raw === '<' && !protectedIdx.has(idx)) {
      angleDepth++;
    } else if (raw === '>' && !protectedIdx.has(idx) && !arrowGt.has(idx) && angleDepth > 0) {
      angleDepth--;
    }

    if (structure.declarationStarts.has(idx)) seenTopLevelDeclaration = true;
    prev = tok;
    prevIdx = idx;
  }

  if (lineHasContent || cur.trim() !== '') finishLine();
  return normalizeOutputLines(out, opts, source);
}

function tokFirstLine(raw: string): string {
  const nl = raw.indexOf('\n');
  return nl < 0 ? raw : raw.slice(0, nl);
}

/* ================================================================== *
 * XCL formatter
 * ================================================================== */

interface XclToken {
  raw: string;
  start: number;
  end: number;
  newlinesBefore: number;
  whitespaceBefore: boolean;
  paren: boolean;
}

interface XclAtomNode {
  kind: 'atom';
  raw: string;
}

interface XclCallNode {
  kind: 'call';
  name: string;
  args: XclNode[];
  hadClose: boolean;
}

type XclNode = XclAtomNode | XclCallNode;

interface XclTopNode {
  node: XclNode;
  leadingNewlines: number;
}

function scanXclTokens(source: string): XclToken[] {
  const tokens: XclToken[] = [];
  const len = source.length;
  let i = 0;
  let newlines = 0;
  let hadWhitespace = false;

  const push = (raw: string, start: number, paren = false) => {
    tokens.push({
      raw,
      start,
      end: i,
      newlinesBefore: newlines,
      whitespaceBefore: hadWhitespace,
      paren,
    });
    newlines = 0;
    hadWhitespace = false;
  };

  while (i < len) {
    while (i < len && /\s/.test(source[i])) {
      if (source[i] === '\n') newlines++;
      hadWhitespace = true;
      i++;
    }
    if (i >= len) break;
    const start = i;
    const ch = source[i];

    if (ch === '(' || ch === ')') {
      i++;
      push(ch, start, true);
      continue;
    }

    if (ch === '+' || ch === '-') {
      if (/[0-9]/.test(source[i + 1] ?? '')) {
        const m = /^[+-][0-9]+(?:\.[0-9]+)?/.exec(source.slice(i));
        if (m) {
          i += m[0].length;
          push(m[0], start);
          continue;
        }
      }
      i++;
      push(ch, start);
      continue;
    }

    if (/[A-Za-z0-9_.]/.test(ch)) {
      const m = /^[A-Za-z0-9_.]+/.exec(source.slice(i));
      const raw = m ? m[0] : ch;
      i += raw.length;
      push(raw, start);
      continue;
    }

    // Blank word and any unexpected characters are kept as atoms.
    i += ch.length;
    push(ch, start);
  }
  return tokens;
}

function parseXclSource(source: string): XclTopNode[] {
  const tokens = scanXclTokens(source);
  let pos = 0;

  const parseExpr = (): XclNode => {
    const tok = tokens[pos++];
    if (!tok) return { kind: 'atom', raw: '' };
    if (tok.paren) return { kind: 'atom', raw: tok.raw };
    const next = tokens[pos];
    if (next && next.paren && next.raw === '(' && !next.whitespaceBefore && next.start === tok.end) {
      pos++;
      const args: XclNode[] = [];
      let hadClose = false;
      while (pos < tokens.length) {
        const cur = tokens[pos];
        if (cur.paren && cur.raw === ')') {
          pos++;
          hadClose = true;
          break;
        }
        if (cur.paren && cur.raw === '(') {
          // Unexpected '(' inside args: preserve as atom to avoid an endless loop.
          pos++;
          args.push({ kind: 'atom', raw: cur.raw });
          continue;
        }
        args.push(parseExpr());
      }
      return { kind: 'call', name: tok.raw, args, hadClose };
    }
    return { kind: 'atom', raw: tok.raw };
  };

  const tops: XclTopNode[] = [];
  while (pos < tokens.length) {
    const leadingNewlines = tokens[pos].newlinesBefore;
    tops.push({ node: parseExpr(), leadingNewlines });
  }
  return tops;
}

function isXclLineCall(node: XclNode): boolean {
  return node.kind === 'call' && node.name === 'line' && node.args.length === 0 && node.hadClose;
}

function flatXclNode(node: XclNode): string {
  if (node.kind === 'atom') return node.raw;
  const inner = node.args.map(flatXclNode).join(' ');
  return node.hadClose ? `${node.name}(${inner})` : `${node.name}(${inner}`;
}

function formatXclSource(source: string, options: FormatOptions = {}): string {
  const opts = resolveOptions(options);
  const tops = parseXclSource(source);
  if (tops.length === 0) return '';

  const flatCache = new WeakMap<XclCallNode, string>();
  const flatOf = (node: XclNode): string => {
    if (node.kind === 'atom') return node.raw;
    const cached = flatCache.get(node);
    if (cached !== undefined) return cached;
    const value = flatXclNode(node);
    flatCache.set(node, value);
    return value;
  };

  const renderNodeLines = (node: XclNode, indentCols: number): string[] => {
    const flat = flatOf(node);
    if (node.kind === 'atom' || opts.printWidth <= 0) return [flat];
    if (visualWidth(renderIndentColumns(indentCols, opts) + flat, opts) <= opts.printWidth) return [flat];
    return renderMultiline(node, indentCols);
  };

  const renderMultiline = (node: XclNode, indentCols: number): string[] => {
    if (node.kind === 'atom') return [node.raw];
    if (node.args.length === 0) return [flatOf(node)];
    const argCols = indentCols + opts.indentSize;
    const argIndent = renderIndentColumns(argCols, opts);
    const lines: string[] = [`${node.name}(`];
    const pushChild = (arg: XclNode) => {
      const childLines = renderNodeLines(arg, argCols);
      lines.push(argIndent + childLines[0]);
      for (let k = 1; k < childLines.length; k++) lines.push(childLines[k]);
    };

    if (opts.wrapMode === 'onePerLine') {
      for (const arg of node.args) pushChild(arg);
    } else {
      const argBudget = opts.printWidth > 0 ? opts.printWidth - argCols : Infinity;
      let curLine = argIndent;
      let hasArg = false;
      const flushArgs = () => {
        if (!hasArg) return;
        lines.push(curLine);
        curLine = argIndent;
        hasArg = false;
      };
      for (const arg of node.args) {
        const flat = flatOf(arg);
        const flatWidth = visualWidth(flat, opts);
        if (arg.kind === 'call' && opts.printWidth > 0 && flatWidth > argBudget) {
          flushArgs();
          const childLines = renderNodeLines(arg, argCols);
          lines.push(argIndent + childLines[0]);
          for (let k = 1; k < childLines.length; k++) lines.push(childLines[k]);
          continue;
        }
        if (
          hasArg &&
          opts.printWidth > 0 &&
          visualWidth(curLine, opts) + 1 + flatWidth > opts.printWidth
        ) {
          flushArgs();
        }
        curLine += (hasArg ? ' ' : '') + flat;
        hasArg = true;
      }
      flushArgs();
    }

    if (opts.closingBracketOnOwnLine) {
      lines.push(renderIndentColumns(indentCols, opts) + ')');
    } else if (lines.length > 0) {
      lines[lines.length - 1] += ')';
    }
    return lines;
  };

  const out: string[] = [];
  let cur = '';
  let hasContent = false;
  let continuation = false;
  let lastWasLine = false;
  let pendingPipe = false;

  const flushLine = () => {
    const line = cur.replace(/[ \t]+$/g, '');
    out.push(line);
    cur = '';
    hasContent = false;
    continuation = false;
    lastWasLine = false;
  };

  const pushBlankLines = (count: number) => {
    for (let k = 0; k < count; k++) out.push('');
  };

  for (let i = 0; i < tops.length; i++) {
    const { node, leadingNewlines } = tops[i];
    const blankNode = node.kind === 'atom' && node.raw === '|';
    let pipeContinuation = false;
    if (pendingPipe) {
      if (blankNode) pipeContinuation = true;
      pendingPipe = false;
    }

    const bareNewline = node.kind === 'atom' && node.raw === 'newline';
    if (isXclLineCall(node) || bareNewline) {
      const token = bareNewline ? 'newline' : 'line()';
      if (!hasContent) {
        const baseCols = continuation ? opts.continuationIndentSize : 0;
        cur = renderIndentColumns(baseCols, opts) + token;
        hasContent = true;
      } else if (
        opts.printWidth > 0 &&
        visualWidth(cur, opts) + 1 + token.length > opts.printWidth
      ) {
        flushLine();
        continuation = true;
        cur = renderIndentColumns(opts.continuationIndentSize, opts) + token;
        hasContent = true;
      } else {
        cur += ' ' + token;
      }
      const nextNode = tops[i + 1]?.node;
      const nextIsBlank = nextNode !== undefined && nextNode.kind === 'atom' && nextNode.raw === '|';
      const shouldBreak = opts.breakAfterNewline || (opts.linePipeIndent && nextIsBlank);
      if (shouldBreak) {
        flushLine();
        lastWasLine = true;
        pendingPipe = opts.linePipeIndent && nextIsBlank;
      } else {
        pendingPipe = false;
      }
      continue;
    }

    if (
      !hasContent &&
      !continuation &&
      !pipeContinuation &&
      out.length > 0 &&
      leadingNewlines > 1 &&
      !lastWasLine
    ) {
      pushBlankLines(Math.min(1, leadingNewlines - 1));
    }

    if (pipeContinuation) continuation = true;

    const flat = flatOf(node);
    const flatWidth = visualWidth(flat, opts);

    if (hasContent) {
      if (
        opts.printWidth > 0 &&
        visualWidth(cur, opts) + 1 + flatWidth > opts.printWidth
      ) {
        flushLine();
        continuation = true;
      } else {
        cur += ' ' + flat;
        continue;
      }
    }

    const baseCols = continuation ? opts.continuationIndentSize : 0;
    const indentWidth = visualWidth(renderIndentColumns(baseCols, opts), opts);
    const available = opts.printWidth > 0 ? opts.printWidth - indentWidth : Infinity;

    if (node.kind === 'call' && opts.printWidth > 0 && flatWidth > available) {
      const renderedLines = renderMultiline(node, baseCols);
      const first = renderedLines[0] ?? flat;
      cur = renderIndentColumns(baseCols, opts) + first;
      hasContent = true;
      if (renderedLines.length > 1) {
        for (let k = 0; k < renderedLines.length - 1; k++) {
          out.push(cur.replace(/[ \t]+$/g, ''));
          cur = renderedLines[k + 1];
        }
        hasContent = true;
      }
      continue;
    }

    cur = renderIndentColumns(baseCols, opts) + flat;
    hasContent = true;
  }

  if (hasContent) flushLine();
  return normalizeOutputLines(out, opts, source);
}

/* ================================================================== *
 * Public API
 * ================================================================== */

export function formatExcl(
  source: string,
  options: FormatOptions = {},
  context: FormatContext = {},
): FormatResult {
  const text = formatExclSource(source, options, context);
  return { text, changed: text !== source };
}

export function formatXcl(source: string, options: FormatOptions = {}): FormatResult {
  const text = formatXclSource(source, options);
  return { text, changed: text !== source };
}

export function formatCode(
  source: string,
  language: FormatLanguage,
  options: FormatOptions = {},
  context: FormatContext = {},
): FormatResult {
  return language === 'xcl' ? formatXcl(source, options) : formatExcl(source, options, context);
}
