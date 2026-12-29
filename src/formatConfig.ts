import fs from 'node:fs';
import path from 'node:path';
import type { FormatOptions } from './format.ts';

export const FORMAT_CONFIG_FILENAME = '.exclfmt.json';
export const DEFAULT_FORMAT_OPTIONS: Required<FormatOptions> = Object.freeze({
  indentSize: 4,
  useTabs: false,
  printWidth: 100,
  spaceInsideBraces: true,
  finalNewline: true,
  trimTrailingWhitespace: true,
  maxBlankLines: 1,
  linePipeIndent: true,
  breakAfterNewline: true,
  continuationIndentSize: 4,
  lineEnding: 'lf',
  wrapMode: 'fill',
  spaceInsideBrackets: false,
  closingBracketOnOwnLine: true,
  objectWrap: 'preserve',
  blankLinesAfterDirectives: 0,
  blankLinesBetweenDeclarations: 0,
  alignTrailingComments: false,
  spaceBeforeLineComment: 1,
});

const SUPPORTED_KEYS_TEXT =
  'indentSize、useTabs、printWidth、spaceInsideBraces、finalNewline、trimTrailingWhitespace、maxBlankLines、linePipeIndent、breakAfterNewline、continuationIndentSize、lineEnding、wrapMode、spaceInsideBrackets、closingBracketOnOwnLine、objectWrap、blankLinesAfterDirectives、blankLinesBetweenDeclarations、alignTrailingComments、spaceBeforeLineComment';

export class FormatConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormatConfigError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectBoolean(raw: Record<string, unknown>, key: keyof FormatOptions, filePath: string): boolean {
  const value = raw[key];
  if (typeof value !== 'boolean') {
    throw new FormatConfigError(`${filePath}: ${key} 必须是 true 或 false`);
  }
  return value;
}

function expectInt(
  raw: Record<string, unknown>,
  key: keyof FormatOptions,
  filePath: string,
  min: number,
  max: number,
): number {
  const value = raw[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new FormatConfigError(`${filePath}: ${key} 必须是 ${min} 到 ${max} 的整数`);
  }
  return value;
}

function expectEnum<T extends string>(
  raw: Record<string, unknown>,
  key: keyof FormatOptions,
  filePath: string,
  values: readonly T[],
): T {
  const value = raw[key];
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new FormatConfigError(`${filePath}: ${key} 必须是 ${values.map((v) => `"${v}"`).join(' / ')} 之一`);
  }
  return value as T;
}

export function parseFormatConfig(text: string, filePath: string): FormatOptions {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new FormatConfigError(`${filePath}: JSON 解析失败：${(error as Error).message}`);
  }
  if (!isPlainObject(raw)) {
    throw new FormatConfigError(`${filePath}: 配置顶层必须是 JSON 对象`);
  }
  const options: FormatOptions = {};
  for (const key of Object.keys(raw)) {
    if (key === 'indentSize') {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 16) {
        throw new FormatConfigError(`${filePath}: indentSize 必须是 1 到 16 的整数`);
      }
      options.indentSize = value;
    } else if (key === 'printWidth') {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10000) {
        throw new FormatConfigError(`${filePath}: printWidth 必须是 0 到 10000 的整数（0 表示不折行）`);
      }
      options.printWidth = value;
    } else if (key === 'maxBlankLines') {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000) {
        throw new FormatConfigError(`${filePath}: maxBlankLines 必须是 0 到 1000 的整数`);
      }
      options.maxBlankLines = value;
    } else if (key === 'continuationIndentSize') {
      options.continuationIndentSize = expectInt(raw, key, filePath, 0, 16);
    } else if (key === 'blankLinesAfterDirectives') {
      options.blankLinesAfterDirectives = expectInt(raw, key, filePath, 0, 3);
    } else if (key === 'blankLinesBetweenDeclarations') {
      options.blankLinesBetweenDeclarations = expectInt(raw, key, filePath, 0, 3);
    } else if (key === 'spaceBeforeLineComment') {
      options.spaceBeforeLineComment = expectInt(raw, key, filePath, 1, 4);
    } else if (key === 'lineEnding') {
      options.lineEnding = expectEnum(raw, key, filePath, ['lf', 'crlf', 'preserve'] as const);
    } else if (key === 'wrapMode') {
      options.wrapMode = expectEnum(raw, key, filePath, ['fill', 'onePerLine'] as const);
    } else if (key === 'objectWrap') {
      options.objectWrap = expectEnum(raw, key, filePath, ['preserve', 'always', 'never'] as const);
    } else if (
      key === 'useTabs' ||
      key === 'spaceInsideBraces' ||
      key === 'finalNewline' ||
      key === 'trimTrailingWhitespace' ||
      key === 'linePipeIndent' ||
      key === 'breakAfterNewline' ||
      key === 'spaceInsideBrackets' ||
      key === 'closingBracketOnOwnLine' ||
      key === 'alignTrailingComments'
    ) {
      options[key] = expectBoolean(raw, key, filePath);
    } else {
      throw new FormatConfigError(`${filePath}: 未知配置项 "${key}"（仅支持 ${SUPPORTED_KEYS_TEXT}）`);
    }
  }
  return options;
}

export function loadFormatConfigFile(filePath: string): FormatOptions {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new FormatConfigError(`读取 ${filePath} 失败：${(error as Error).message}`);
  }
  return parseFormatConfig(text, filePath);
}

/** Find the nearest `.exclfmt.json` at or above `startDir` (up to the filesystem root). */
export function findFormatConfig(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, FORMAT_CONFIG_FILENAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface ResolvedFormatOptions {
  options: FormatOptions;
  configPath?: string;
}

export function resolveFormatOptions(startDir: string, configFile?: string): ResolvedFormatOptions {
  if (configFile !== undefined) {
    const resolved = path.resolve(configFile);
    return { options: loadFormatConfigFile(resolved), configPath: resolved };
  }
  const found = findFormatConfig(startDir);
  if (!found) return { options: {} };
  return { options: loadFormatConfigFile(found), configPath: found };
}
