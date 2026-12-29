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
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function resolveOptions(options: FormatOptions = {}): ResolvedFormatOptions {
  return {
    indentSize: clampInt(options.indentSize, 4, 1, 16),
    useTabs: options.useTabs === true,
    printWidth: options.printWidth === undefined ? 100 : clampInt(options.printWidth, 100, 0, 10000),
    spaceInsideBraces: options.spaceInsideBraces !== false,
    finalNewline: options.finalNewline !== false,
    trimTrailingWhitespace: options.trimTrailingWhitespace !== false,
    maxBlankLines: options.maxBlankLines === undefined ? 1 : clampInt(options.maxBlankLines, 1, 0, 1000),
  };
}

function indentText(level: number, opts: ResolvedFormatOptions): string {
  if (level <= 0) return '';
  return opts.useTabs ? '\t'.repeat(level) : ' '.repeat(level * opts.indentSize);
}

function visualWidth(text: string, opts: ResolvedFormatOptions): number {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? opts.indentSize : 1;
  return width;
}

function normalizeOutputLines(lines: string[], opts: ResolvedFormatOptions): string {
  // Drop leading/trailing empty lines; formatter output is always compact at file edges.
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  if (start >= end) return '';
  const slice = lines.slice(start, end);
  const cleaned: string[] = [];
  let blankRun = 0;
  for (const line of slice) {
    const text = opts.trimTrailingWhitespace ? line.replace(/[ \t]+$/g, '') : line;
    if (text.trim() === '') {
      blankRun++;
      if (blankRun <= opts.maxBlankLines) cleaned.push(text);
    } else {
      blankRun = 0;
      cleaned.push(text);
    }
  }
  return cleaned.join('\n') + (opts.finalNewline ? '\n' : '');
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

/** Extract the macro key: the contiguous token sequence right after `#define`. */
function parseDefineKey(directiveRaw: string): string | undefined {
  const rest = directiveRaw.replace(/^#define\b/, '').trimStart();
  const parts = scanExclTokens(rest);
  if (parts.length === 0) return undefined;
  let key = parts[0].raw;
  let prev = parts[0];
  for (let i = 1; i < parts.length; i++) {
    if (prev.end !== parts[i].start) break;
    key += parts[i].raw;
    prev = parts[i];
  }
  return key;
}

/** Collect every macro key defined in the file and in its recursive `#include`s. */
function collectMacroKeys(
  source: string,
  context: FormatContext,
  rootTokens?: ExclToken[],
): Set<string> {
  const keys = new Set<string>();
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
        const key = parseDefineKey(tok.raw);
        if (key) keys.add(key);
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
  return keys;
}

function collectProtectedMacroTokens(
  tokens: ExclToken[],
  source: string,
  context: FormatContext,
): Set<number> {
  const keys = collectMacroKeys(source, context, tokens);
  const protectedIdx = new Set<number>();
  if (keys.size === 0) return protectedIdx;
  const codeIndexes: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'lineComment' || tok.kind === 'blockComment' || tok.kind === 'directive') continue;
    codeIndexes.push(i);
  }
  let k = 0;
  while (k < codeIndexes.length) {
    const first = tokens[codeIndexes[k]];
    let matchedCount = keys.has(first.raw) ? 1 : 0;
    let concat = first.raw;
    for (let j = k + 1; j < codeIndexes.length; j++) {
      const prev = tokens[codeIndexes[j - 1]];
      const cur = tokens[codeIndexes[j]];
      if (prev.end !== cur.start) break;
      concat += cur.raw;
      if (concat.length > 256) break;
      if (keys.has(concat)) matchedCount = j - k + 1;
    }
    if (matchedCount > 0) {
      for (let p = k; p < k + matchedCount; p++) protectedIdx.add(codeIndexes[p]);
      k += matchedCount;
    } else {
      k++;
    }
  }
  return protectedIdx;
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

interface ExclFrame {
  kind: '(' | '[' | '{';
  /** Indentation level of the line on which the opener was emitted. */
  openerLineIndent: number;
  /** Indentation level for lines inside this frame. */
  indent: number;
  /** Whether a newline / wrap occurred directly inside this frame. */
  broken: boolean;
}

function formatExclSource(
  source: string,
  options: FormatOptions = {},
  context: FormatContext = {},
): string {
  const opts = resolveOptions(options);
  const tokens = scanExclTokens(source);
  if (tokens.length === 0) return '';

  const protectedIdx = collectProtectedMacroTokens(tokens, source, context);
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

  const out: string[] = [];
  let cur = '';
  let pendingIndent = 0;
  let curIndentLevel = 0;
  let lineHasContent = false;
  let prev: ExclToken | null = null;
  let prevIdx = -1;
  let angleDepth = 0;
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
    if (tok.kind === 'lineComment') return ' ';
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
    if (cRaw === ']') return '';
    if (cRaw === '}') {
      if (pRaw === '{') return '';
      return opts.spaceInsideBraces ? ' ' : '';
    }
    if (cRaw === ',') return '';
    if (pRaw === ',') return ' ';
    if (pRaw === '(' || pRaw === '[') return '';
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
    const isCloser = raw === ')' || raw === ']' || raw === '}';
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

    let wantBreak =
      idx > 0 &&
      (tok.newlinesBefore > 0 || prev?.kind === 'lineComment' || prev?.kind === 'directive');
    if (idx > 0 && tok.kind === 'directive' && lineHasContent) wantBreak = true;
    let closerOwnLine = false;
    if (isCloser && closerFrame && closerFrame.broken && lineHasContent) {
      wantBreak = true;
      closerOwnLine = true;
    }

    let justBroke = false;
    if (wantBreak) {
      const blankCount =
        !closerOwnLine && tok.newlinesBefore > 1
          ? Math.min(opts.maxBlankLines, tok.newlinesBefore - 1)
          : 0;
      const breakIndent =
        isCloser && closerFrame
          ? closerFrame.openerLineIndent
          : topIndent();
      if (frames.length > 0) frames[frames.length - 1].broken = true;
      finishLine();
      for (let b = 0; b < blankCount; b++) out.push('');
      pendingIndent = breakIndent;
      curIndentLevel = breakIndent;
      justBroke = true;
    }

    if (isCloser && frameIdx >= 0) frames.splice(frameIdx, 1);

    const sep = lineHasContent && !justBroke ? separator(tok, idx) : '';
    if (
      lineHasContent &&
      sep === ' ' &&
      !justBroke &&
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
      if (frames.length > 0) frames[frames.length - 1].broken = true;
      finishLine();
      pendingIndent = wrapIndent;
      curIndentLevel = wrapIndent;
      justBroke = true;
    }

    let tokenRaw = raw;
    if ((tok.kind === 'lineComment' || tok.kind === 'directive') && opts.trimTrailingWhitespace) {
      tokenRaw = tokenRaw.replace(/[ \t]+$/g, '');
    }

    const beforeContent = lineHasContent;
    const useSep = beforeContent && !justBroke ? separator(tok, idx) : '';
    if (!lineHasContent) {
      cur = indentText(pendingIndent, opts) + tokFirstLine(tokenRaw);
      curIndentLevel = pendingIndent;
      lineHasContent = true;
    } else {
      cur += useSep + tokFirstLine(tokenRaw);
    }

    // Block comments may span multiple lines; keep their interior text verbatim.
    if (tokenRaw.includes('\n')) {
      const parts = tokenRaw.split('\n').map((part) => part.replace(/\r$/g, ''));
      cur = (beforeContent ? cur.slice(0, cur.length - parts[0].length) : indentText(curIndentLevel, opts)) + parts[0];
      for (let p = 1; p < parts.length; p++) {
        out.push(opts.trimTrailingWhitespace ? cur.replace(/[ \t]+$/g, '') : cur);
        cur = parts[p];
        lineHasContent = true;
      }
    }

    if (raw === '(' || raw === '[' || raw === '{') {
      const top = frames.length > 0 ? frames[frames.length - 1].indent : 0;
      if (raw === '(') {
        const isFnParen = findFnParenOpen(tokens, idx);
        frames.push({
          kind: '(',
          openerLineIndent: curIndentLevel,
          indent: isFnParen ? top : top + 1,
          broken: false,
        });
      } else if (raw === '[') {
        frames.push({ kind: '[', openerLineIndent: curIndentLevel, indent: top + 1, broken: false });
      } else {
        frames.push({
          kind: '{',
          openerLineIndent: curIndentLevel,
          indent: curIndentLevel + 1,
          broken: false,
        });
      }
    }

    if (raw === '<' && !protectedIdx.has(idx)) {
      angleDepth++;
    } else if (raw === '>' && !protectedIdx.has(idx) && !arrowGt.has(idx) && angleDepth > 0) {
      angleDepth--;
    }

    prev = tok;
    prevIdx = idx;
  }

  if (lineHasContent || cur.trim() !== '') finishLine();
  return normalizeOutputLines(out, opts);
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

  const renderNodeLines = (node: XclNode, indentLevel: number): string[] => {
    const flat = flatOf(node);
    if (node.kind === 'atom' || opts.printWidth <= 0) return [flat];
    if (visualWidth(indentText(indentLevel, opts) + flat, opts) <= opts.printWidth) return [flat];
    return renderMultiline(node, indentLevel);
  };

  const renderMultiline = (node: XclNode, indentLevel: number): string[] => {
    if (node.kind === 'atom') return [node.raw];
    if (node.args.length === 0) return [flatOf(node)];
    const lines: string[] = [`${node.name}(`];
    for (const arg of node.args) {
      const childLines = renderNodeLines(arg, indentLevel + 1);
      lines.push(indentText(indentLevel + 1, opts) + childLines[0]);
      for (let k = 1; k < childLines.length; k++) lines.push(childLines[k]);
    }
    lines.push(indentText(indentLevel, opts) + ')');
    return lines;
  };

  const out: string[] = [];
  let cur = '';
  let hasContent = false;
  let continuation = false;
  let lastWasLine = false;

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

    if (isXclLineCall(node)) {
      const token = 'line()';
      if (!hasContent) {
        const level = continuation ? 1 : 0;
        cur = indentText(level, opts) + token;
        hasContent = true;
      } else if (
        opts.printWidth > 0 &&
        visualWidth(cur, opts) + 1 + token.length > opts.printWidth
      ) {
        flushLine();
        continuation = true;
        cur = indentText(1, opts) + token;
        hasContent = true;
      } else {
        cur += ' ' + token;
      }
      flushLine();
      lastWasLine = true;
      continue;
    }

    if (
      !hasContent &&
      !continuation &&
      out.length > 0 &&
      leadingNewlines > 1 &&
      !lastWasLine
    ) {
      pushBlankLines(Math.min(1, leadingNewlines - 1));
    }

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

    const level = continuation ? 1 : 0;
    const indentWidth = visualWidth(indentText(level, opts), opts);
    const available = opts.printWidth > 0 ? opts.printWidth - indentWidth : Infinity;

    if (node.kind === 'call' && opts.printWidth > 0 && flatWidth > available) {
      const renderedLines = renderMultiline(node, level);
      const first = renderedLines[0] ?? flat;
      cur = indentText(level, opts) + first;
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

    cur = indentText(level, opts) + flat;
    hasContent = true;
  }

  if (hasContent) flushLine();
  return normalizeOutputLines(out, opts);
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
