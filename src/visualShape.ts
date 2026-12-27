import type { Node } from './dsl.ts';
import type { Dictionary } from './dictionary.ts';
import {
  composePlaced,
  exponent,
  flip,
  MODIFIER_FLAGS,
  normalize,
  repeat,
  type Shape,
} from './geometry.ts';

const GHOST: Shape = [
  [
    [-0.5, -0.5],
    [0.5, -0.5],
    [0.5, 0.5],
    [-0.5, 0.5],
  ],
];

/** Match the xwiki renderer paper layout: empty slots reserve a unit box until final ink filtering. */
export function visualShape(
  node: Node,
  dict: Dictionary,
  options: { sentence?: boolean } = {},
): Shape {
  function visit(n: Node): { shape: Shape; ghost: boolean[] } {
    if (n.kind === 'word') {
      const shape = dict.shape(n.word);
      return { shape, ghost: shape.map(() => false) };
    }
    if (n.kind === 'blank') return { shape: GHOST, ghost: [true] };
    if (n.kind === 'line') return { shape: [], ghost: [] };
    if (n.kind === 'bin') {
      const a = visit(n.a);
      const b = visit(n.b);
      const rawMod = (n as Node & { rawMod?: string }).rawMod;
      const p = composePlaced(
        a.shape,
        b.shape,
        n.op,
        rawMod ?? (n.mod ? MODIFIER_FLAGS[n.mod] : ''),
      );
      return { shape: [...p.a, ...p.b], ghost: [...a.ghost, ...b.ghost] };
    }
    const child = visit(n.a);
    let shape: Shape;
    let ghost: boolean[];
    if (n.kind === 'exp') {
      shape = exponent(child.shape, n.power);
      ghost = [
        ...child.ghost,
        ...Array(Math.max(0, shape.length - child.shape.length)).fill(false),
      ];
    } else if (['flr', 'fud', 'fb'].includes(n.op)) {
      shape = flip(child.shape, n.op !== 'fud', n.op !== 'flr');
      ghost = child.ghost;
    } else {
      shape = repeat(child.shape, n.op);
      ghost = shape.map((_, i) => child.ghost[i % Math.max(1, child.shape.length)] ?? false);
    }
    if (shape.length > 16384) throw new Error('字形过于复杂');
    return { shape, ghost };
  }

  const result = visit(node);
  if (!result.shape.length) return [];
  // Base words marked with `!` keep their authored origin in a sentence (for example de sits higher).
  // Composite structures still frame their whole ink box.
  const preserveOrigin =
    options.sentence === true &&
    node.kind === 'word' &&
    dict.get(node.word)?.mod.includes('!') === true;
  const frame = normalize(result.shape, !preserveOrigin);
  return frame.filter((_, i) => !result.ghost[i]);
}
