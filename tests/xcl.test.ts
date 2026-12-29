import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadDictionary } from '../src/dictionary.ts';
import { DslError, evalNode, nodesToDsl, parseDsl, parseDslResult } from '../src/dsl.ts';
import { sentenceToSvg, shapeToSvg } from '../src/render.ts';
import { visualShape } from '../src/visualShape.ts';

const dict = loadDictionary(new URL('../data/words.json', import.meta.url));

test('parses and renders XCL with line, blank, modifiers and exp', () => {
  const nodes = parseDsl('me welcome you line()\nlr(me you tight) | ud(air me) exp(1 +2)', dict);
  assert.equal(nodes.length, 8);
  assert.equal(nodes[3].kind, 'line');
  assert.equal(nodes[5].kind, 'blank');
  assert.equal(nodesToDsl(nodes), 'me welcome you line()\nlr(me you tight) | ud(air me) exp(1 +2)');
  for (const n of nodes) {
    if (n.kind === 'line') continue;
    assert.ok(Array.isArray(evalNode(n, dict)));
  }
  const svg = shapeToSvg(dict.shape('me'), { size: 64 });
  assert.match(svg, /^<svg[^>]+viewBox="-1.1 -1.1 2.2 2.2"/);
  const rows = [[dict.shape('me'), []], [dict.shape('air')]];
  const sent = sentenceToSvg(rows, { cell: 64, padding: 10 });
  assert.match(sent, /<rect x="0" y="0"/);
});

test('visualShape normalizes to standard cell and keeps ghost slots for composition', () => {
  // 独体字 6 的原始坐标跨度可达 [-3,3]，visualShape 必须归一化到最大半径 1
  const six = visualShape({ kind: 'word', word: '6' }, dict, { sentence: true });
  let maxAbs = 0;
  for (const stroke of six) for (const [x, y] of stroke) maxAbs = Math.max(maxAbs, Math.abs(x), Math.abs(y));
  assert.ok(maxAbs > 0.99 && maxAbs <= 1.000001, `expected max radius 1, got ${maxAbs}`);
  // 嵌套组合与空槽也应与 wiki 一样参与 ghost 布局并最终归一化
  const nodes = parseDsl('lr(me |) ud(6 ud(air me)) exp(air 2)', dict);
  for (const node of nodes) {
    const shape = visualShape(node, dict, { sentence: true });
    let m = 0;
    for (const stroke of shape) for (const [x, y] of stroke) m = Math.max(m, Math.abs(x), Math.abs(y));
    assert.ok(m > 0.99 && m <= 1.000001, `max radius out of range: ${m}`);
  }
});

test('rejects unknown words and bad modifiers with useful errors', () => {
  const unknown = parseDslResult('me zzzmissing', dict);
  assert.equal(unknown.errors.length, 1);
  assert.match(unknown.errors[0].message, /未找到文字：zzzmissing/);
  assert.throws(() => parseDsl('ud(me you weird)', dict), DslError);
  assert.throws(() => parseDsl('line(lr(me you))', dict), DslError);
});

test('CLI check/render/format smoke test', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcl-test-'));
  try {
    const input = path.join(dir, 'in.xcl');
    const output = path.join(dir, 'out.svg');
    fs.writeFileSync(input, 'me welcome you line() lr(me you)\n', 'utf8');
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const check = spawnSync(process.execPath, [cli, 'check', input], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    const render = spawnSync(process.execPath, [cli, 'render', input, '-o', output, '--size', '48'], { encoding: 'utf8' });
    assert.equal(render.status, 0, render.stderr);
    assert.match(fs.readFileSync(output, 'utf8'), /^<svg/);
    const fmt = spawnSync(process.execPath, [cli, 'format', input], { encoding: 'utf8' });
    assert.equal(fmt.status, 0, fmt.stderr);
    assert.equal(fmt.stdout.trim(), 'me welcome you line()\nlr(me you)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI accepts XCL longer than 4096 chars and over 16384 expanded strokes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcl-large-'));
  try {
    const input = path.join(dir, 'large.xcl');
    const huge = Array.from({ length: 1200 }, () => 'q(q(q(me)))').join(' ');
    fs.writeFileSync(input, huge + '\n', 'utf8');
    assert.ok(huge.length > 4096);
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const check = spawnSync(process.execPath, [cli, 'check', input], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI format reads .exclfmt.json, supports --config and --write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcl-format-'));
  try {
    const input = path.join(dir, 'in.xcl');
    const configPath = path.join(dir, '.exclfmt.json');
    fs.writeFileSync(
      input,
      'me welcome you line() lr(me lr(me lr(me you))) line() me air\n',
      'utf8',
    );
    fs.writeFileSync(configPath, '{"indentSize":2,"printWidth":20}', 'utf8');
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const fmt = spawnSync(process.execPath, [cli, 'format', input], { encoding: 'utf8' });
    assert.equal(fmt.status, 0, fmt.stderr);
    assert.equal(
      fmt.stdout,
      'me welcome you\n  line()\nlr(\n  me\n  lr(me lr(me you))\n) line()\nme air\n',
    );

    const custom = path.join(dir, 'custom.json');
    fs.writeFileSync(custom, '{"indentSize":4,"printWidth":20}', 'utf8');
    const override = spawnSync(process.execPath, [cli, 'format', input, '--config', custom], {
      encoding: 'utf8',
    });
    assert.equal(override.status, 0, override.stderr);
    assert.match(override.stdout, /\nlr\(\n    me\n/);

    fs.writeFileSync(configPath, '{"printWidth":0}', 'utf8');
    const write = spawnSync(process.execPath, [cli, 'format', input, '--write'], { encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    assert.equal(
      fs.readFileSync(input, 'utf8'),
      'me welcome you line()\nlr(me lr(me lr(me you))) line()\nme air\n',
    );

    fs.writeFileSync(configPath, '{"indent":2}', 'utf8');
    const bad = spawnSync(process.execPath, [cli, 'format', input], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /未知配置项 "indent"/);

    fs.writeFileSync(
      configPath,
      '{"indentSize":2,"useTabs":true,"printWidth":20,"finalNewline":false,"maxBlankLines":0}',
      'utf8',
    );
    const styled = spawnSync(process.execPath, [cli, 'format', input], { encoding: 'utf8' });
    assert.equal(styled.status, 0, styled.stderr);
    assert.equal(styled.stdout.endsWith('\n'), false);
    assert.match(styled.stdout, /\n\tline\(\)/);

    const oldName = spawnSync(process.execPath, [cli, 'fmt', input], { encoding: 'utf8' });
    assert.equal(oldName.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
