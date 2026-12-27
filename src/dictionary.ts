import fs from 'node:fs';
import {
  BIN_OPS,
  UN_OPS,
  compose,
  exponent,
  repeat,
  stringToPos,
  type BinOp,
  type Shape,
  type UnOp,
} from './geometry.ts';
import { canonicalWordName } from './wordNames.ts';

export interface WordEntry {
  word: string;
  zh: string;
  gloss: string;
  en: string;
  note: string;
  type: string;
  struct: string;
  c1: string;
  c2: string;
  mod: string;
  cat: string;
  comp: string;
  num: number | null;
}

const isBinOp = (value: string): value is BinOp => (BIN_OPS as string[]).includes(value);
const isUnOp = (value: string): value is UnOp => (UN_OPS as string[]).includes(value);

/** 拆出指数词：1e1 / 1en1，兼容旧游戏键名 :1e-1。 */
export function parseExpWord(word: string): { base: string; power: number } | null {
  const plain = canonicalWordName(word);
  const match = /^(.+?)e(n?)(\d+)$/.exec(plain);
  if (!match) return null;
  const power = Number(match[3]) * (match[2] === 'n' ? -1 : 1);
  if (!Number.isFinite(power)) return null;
  return { base: match[1], power };
}

export class Dictionary {
  readonly entries: WordEntry[];
  readonly byWord = new Map<string, WordEntry>();
  private readonly shapeCache = new Map<string, Shape>();
  private readonly resolving = new Set<string>();

  constructor(entries: WordEntry[]) {
    this.entries = entries;
    for (const entry of entries) this.byWord.set(entry.word, entry);
  }

  get(word: string): WordEntry | undefined {
    return this.byWord.get(canonicalWordName(word));
  }

  baseWords(): WordEntry[] {
    return this.entries.filter((entry) => entry.struct === 's');
  }

  shape(word: string): Shape {
    word = canonicalWordName(word);
    const cached = this.shapeCache.get(word);
    if (cached) return cached;

    const entry = this.byWord.get(word);
    if (entry === undefined) throw new Error(`字库里没有「${word}」`);
    if (this.resolving.has(word)) throw new Error(`「${word}」的构件成环了`);
    this.resolving.add(word);
    let shape: Shape;
    try {
      if (entry.struct === 's' || entry.struct === 'solid') {
        shape = stringToPos(entry.c1, !entry.mod.includes('!'));
      } else if (entry.struct === 'exp') {
        const parsed = parseExpWord(entry.word);
        if (parsed === null) throw new Error(`指数词「${entry.word}」格式不对`);
        shape = exponent(this.shape(parsed.base), parsed.power);
      } else if (isBinOp(entry.struct)) {
        shape = compose(this.shape(entry.c1), this.shape(entry.c2), entry.struct, entry.mod);
      } else if (isUnOp(entry.struct)) {
        shape = repeat(this.shape(entry.c1), entry.struct);
      } else {
        throw new Error(`「${entry.word}」的结构 ${entry.struct} 不认识`);
      }
    } finally {
      this.resolving.delete(word);
    }
    this.shapeCache.set(word, shape);
    return shape;
  }

  key(word: string): string {
    word = canonicalWordName(word);
    const entry = this.byWord.get(word);
    if (entry === undefined) return word;
    if (entry.struct === 'exp') {
      const parsed = parseExpWord(entry.word);
      return parsed === null ? word : `exp(${parsed.base} ${parsed.power})`;
    }
    if (isBinOp(entry.struct)) {
      const mod = entry.mod === '' ? '' : ` ${entry.mod}`;
      return `${entry.struct}(${this.key(entry.c1)} ${this.key(entry.c2)}${mod})`;
    }
    if (isUnOp(entry.struct)) return `${entry.struct}(${this.key(entry.c1)})`;
    return word;
  }
}

export function loadDictionary(dataPath: URL): Dictionary {
  const raw = JSON.parse(fs.readFileSync(dataPath, 'utf8')) as WordEntry[];
  const entries = raw.map((entry) => ({
    ...entry,
    word: canonicalWordName(entry.word),
    c1: entry.struct === 's' || entry.struct === 'solid' ? entry.c1 : canonicalWordName(entry.c1),
    c2: canonicalWordName(entry.c2),
  }));
  return new Dictionary(entries);
}