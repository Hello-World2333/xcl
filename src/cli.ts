import fs from 'node:fs';
import path from 'node:path';
import { loadDictionary } from './dictionary.ts';
import {
  DslError,
  evalNode,
  nodesToDsl,
  parseDsl,
  parseDslResult,
  nodeKey,
  type Node,
} from './dsl.ts';
import { sentenceToSvg, shapeToSvg } from './render.ts';
import { visualShape } from './visualShape.ts';
import type { Shape } from './geometry.ts';
import { formatXcl, type FormatOptions } from './format.ts';

const VERSION = '0.1.33';
const XCL_MAX_LENGTH = 4096;

function usage(): string {
  return `XCL 渲染器 CLI ${VERSION}

用法:
  xcl render <input.xcl> [-o output.svg] [--format svg|html] [--size N] [--padding N]
             [--stroke COLOR] [--background COLOR|transparent] [--stroke-width N]
             [--line-spacing N] [--letter-spacing N]
  xcl check <input.xcl>
  xcl fmt <input.xcl> [-o output] [--write] [格式化选项]
  xcl ast <input.xcl>
  xcl words [query]
  xcl version
  xcl help

说明:
  - 输入为 - 时从标准输入读取。
  - render 默认输出整句 SVG；--format html 输出带深色背景和源码的预览页。
  - fmt 只把 line() 当作语义换行：合并多余空白、按行宽展开结构调用；默认输出到 stdout，
    -o 写文件，--write 原地覆盖；格式化选项：--indent N（默认 4）、--tabs、
    --print-width N（默认 100，0 关闭折行）、--no-final-newline、--keep-trailing-whitespace、
    --max-blank-lines N（默认 1）。
  - 字形词库随项目 data/words.json 提供（来自 linyun-xing-wiki 的只读副本）。
`;
}

interface Args {
  command: string;
  input?: string;
  output?: string;
  format: 'svg' | 'html';
  size: number;
  padding: number;
  stroke: string;
  background: string;
  strokeWidth: number;
  lineSpacing: number;
  letterSpacing: number;
  query?: string;
  write: boolean;
  fmt: FormatOptions;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: '',
    format: 'svg',
    size: 256,
    padding: 24,
    stroke: '#FFE6B3',
    background: '#000000',
    strokeWidth: 0.068,
    lineSpacing: 1.5,
    letterSpacing: 0,
    write: false,
    fmt: {},
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数值`);
      return v;
    };
    if (a === '-o' || a === '--output') args.output = next();
    else if (a === '--format') {
      const f = next();
      if (f !== 'svg' && f !== 'html') throw new Error(`--format 只支持 svg 或 html，得到 ${f}`);
      args.format = f;
    } else if (a === '--size') args.size = Number(next());
    else if (a === '--padding') args.padding = Number(next());
    else if (a === '--stroke') args.stroke = next();
    else if (a === '--background') args.background = next();
    else if (a === '--stroke-width') args.strokeWidth = Number(next());
    else if (a === '--line-spacing') args.lineSpacing = Number(next());
    else if (a === '--letter-spacing') args.letterSpacing = Number(next());
    else if (a === '-w' || a === '--write') args.write = true;
    else if (a === '--indent') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('--indent 需要 1..16 的整数');
      args.fmt.indentSize = n;
    }
    else if (a === '--tabs') args.fmt.useTabs = true;
    else if (a === '--print-width') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0) throw new Error('--print-width 需要非负整数');
      args.fmt.printWidth = n;
    }
    else if (a === '--no-final-newline') args.fmt.finalNewline = false;
    else if (a === '--keep-trailing-whitespace') args.fmt.trimTrailingWhitespace = false;
    else if (a === '--max-blank-lines') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0) throw new Error('--max-blank-lines 需要非负整数');
      args.fmt.maxBlankLines = n;
    }
    else if (a === '-h' || a === '--help') args.command = 'help';
    else if (a === '-v' || a === '--version') args.command = 'version';
    else if (a === '-') positional.push(a);
    else if (a.startsWith('-')) throw new Error(`未知选项：${a}`);
    else positional.push(a);
  }
  if (!args.command && positional.length > 0) args.command = positional.shift()!;
  if (args.input === undefined && positional.length > 0) args.input = positional.shift()!;
  if (args.query === undefined && positional.length > 0) args.query = positional.join(' ');
  return args;
}

function readInput(input?: string): { name: string; source: string } {
  if (!input || input === '-') return { name: '<stdin>', source: fs.readFileSync(0, 'utf8') };
  return { name: input, source: fs.readFileSync(input, 'utf8') };
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let last = 0;
  for (let i = 0; i < clamped; i++) {
    if (text[i] === '\n') {
      line++;
      last = i + 1;
    }
  }
  return { line, col: clamped - last + 1 };
}

function validateSource(text: string): { nodes: Node[]; diagnostics: string[] } {
  const dict = loadDictionary(new URL('../data/words.json', import.meta.url));
  const diagnostics: string[] = [];
  if (!text.trim()) {
    return { nodes: [], diagnostics: ['请输入 XCL'] };
  }
  if (text.length > XCL_MAX_LENGTH) {
    diagnostics.push(`XCL 最多 ${XCL_MAX_LENGTH} 字符`);
  }
  const result = parseDslResult(text, dict);
  for (const err of result.errors) {
    const { line, col } = offsetToLineCol(text, err.pos);
    diagnostics.push(`${line}:${col}: ${err.message}`);
  }
  if (diagnostics.length > 0) return { nodes: [], diagnostics };
  let total = 0;
  for (const node of result.nodes) {
    if (node.kind === 'line') continue;
    try {
      const shape = evalNode(node, dict);
      total += shape.length;
      if (node.kind === 'exp' && Math.abs(node.power) > 64) {
        diagnostics.push(`指数绝对值不能超过 64`);
      }
      for (const stroke of shape) {
        for (const point of stroke) {
          if (point.some((c) => !Number.isFinite(c))) diagnostics.push('字形包含无效坐标');
        }
      }
    } catch (e) {
      diagnostics.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (total === 0) diagnostics.push('XCL 必须包含可见字形');
  if (total > 16384) diagnostics.push('XCL 展开后总计不能超过 16384 笔画');
  return { nodes: result.nodes, diagnostics };
}

function nodesToRows(nodes: Node[], dict: ReturnType<typeof loadDictionary>): Shape[][] {
  const rows: Shape[][] = [[]];
  for (const node of nodes) {
    if (node.kind === 'line') {
      rows.push([]);
    } else if (node.kind === 'blank') {
      rows[rows.length - 1].push([]);
    } else {
      // 与 wiki 的 Glyph.tsx / BookXcl 对齐：使用 visualShape(sentence=true) 归一化到标准字格
      rows[rows.length - 1].push(visualShape(node, dict, { sentence: true }));
    }
  }
  return rows;
}

function main(): number {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`xcl: ${(e as Error).message}`);
    console.error(usage());
    return 2;
  }
  if (!args.command) args.command = 'render';
  if (args.command === 'help') {
    console.log(usage());
    return 0;
  }
  if (args.command === 'version') {
    console.log(`xcl ${VERSION}`);
    return 0;
  }
  const dict = loadDictionary(new URL('../data/words.json', import.meta.url));

  if (args.command === 'words') {
    const q = (args.query ?? '').toLowerCase();
    const list = dict.entries
      .filter((e) => !q || e.word.toLowerCase().includes(q) || e.zh.includes(args.query ?? ''))
      .slice(0, 50);
    for (const e of list) console.log(`${e.word}\t${e.zh}\t${e.struct}\t${e.gloss}`);
    console.log(`共 ${dict.entries.length} 条（显示 ${list.length} 条）`);
    return 0;
  }

  if (!args.input) {
    console.error('xcl: 需要输入文件（或 - 读取 stdin）');
    return 2;
  }
  let input: { name: string; source: string };
  try {
    input = readInput(args.input);
  } catch (e) {
    console.error(`xcl: 无法读取 ${args.input}: ${(e as Error).message}`);
    return 2;
  }

  if (args.command === 'check') {
    const { diagnostics } = validateSource(input.source);
    for (const d of diagnostics) console.error(`${input.name}: ${d}`);
    if (diagnostics.length === 0) console.log('OK');
    return diagnostics.length > 0 ? 1 : 0;
  }

  if (args.command === 'fmt') {
    try {
      parseDsl(input.source, dict);
    } catch (e) {
      if (e instanceof DslError) {
        const { line, col } = offsetToLineCol(input.source, e.pos);
        console.error(`${input.name}:${line}:${col}: error: ${e.message}`);
        return 1;
      }
      throw e;
    }
    if (args.write && input.name === '<stdin>') {
      console.error('xcl: --write 不能用于 stdin');
      return 2;
    }
    if (args.write && args.output) {
      console.error('xcl: --write 与 -o 不能同时使用');
      return 2;
    }
    const result = formatXcl(input.source, args.fmt);
    if (args.write) fs.writeFileSync(input.name, result.text, 'utf8');
    else if (args.output) fs.writeFileSync(args.output, result.text, 'utf8');
    else process.stdout.write(result.text);
    return 0;
  }

  if (args.command === 'ast') {
    try {
      const nodes = parseDsl(input.source, dict);
      const data = nodes.map((n) => ({ ...n, key: nodeKey(n, dict), dsl: nodesToDsl([n]) }));
      console.log(JSON.stringify(data, null, 2));
      return 0;
    } catch (e) {
      if (e instanceof DslError) {
        const { line, col } = offsetToLineCol(input.source, e.pos);
        console.error(`${input.name}:${line}:${col}: error: ${e.message}`);
        return 1;
      }
      throw e;
    }
  }

  if (args.command !== 'render') {
    console.error(`xcl: 未知命令 ${args.command}`);
    console.error(usage());
    return 2;
  }

  const { nodes, diagnostics } = validateSource(input.source);
  if (diagnostics.length > 0) {
    for (const d of diagnostics) console.error(`${input.name}: ${d}`);
    return 1;
  }
  const rows = nodesToRows(nodes, dict);
  let content: string;
  if (args.format === 'html') {
    const svg = sentenceToSvg(rows, {
      cell: args.size,
      padding: args.padding,
      stroke: args.stroke,
      background: args.background,
      strokeWidth: args.strokeWidth,
      lineSpacing: args.lineSpacing,
      letterSpacing: args.letterSpacing,
    });
    const escaped = input.source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    content = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>XCL 渲染</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; background: #111; color: #ddd; font-family: system-ui, sans-serif; }
  .stage { padding: 24px; border-radius: 12px; background: #000; box-shadow: 0 8px 30px rgba(0,0,0,.5); overflow: auto; }
  pre { max-width: 80vw; white-space: pre-wrap; background: #1c1c1c; padding: 12px 16px; border-radius: 8px; color: #9ad; }
</style>
</head>
<body>
<div class="stage">${svg}</div>
<pre>${escaped}</pre>
</body>
</html>
`;
  } else if (nodes.length === 1 && nodes[0].kind !== 'line' && nodes[0].kind !== 'blank') {
    // 单字形输出标准字格 SVG（与 wiki shapeToSvg 一致）
    content = shapeToSvg(visualShape(nodes[0], dict, { sentence: true }), {
      size: args.size,
      stroke: args.stroke,
      background: args.background,
      strokeWidth: args.strokeWidth,
    });
  } else {
    content = sentenceToSvg(rows, {
      cell: args.size,
      padding: args.padding,
      stroke: args.stroke,
      background: args.background,
      strokeWidth: args.strokeWidth,
      lineSpacing: args.lineSpacing,
      letterSpacing: args.letterSpacing,
    });
  }

  if (args.output) {
    fs.mkdirSync(path.dirname(path.resolve(args.output)), { recursive: true });
    fs.writeFileSync(args.output, content, 'utf8');
  } else {
    process.stdout.write(content);
  }
  return 0;
}

process.exitCode = main();