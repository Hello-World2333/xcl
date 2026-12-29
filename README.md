# xcl — 兴语（XCL）渲染器 CLI

用 TypeScript + Node ESM 编写的 XCL 渲染器命令行工具：解析 XCL 语法、按游戏同款几何算法求值，输出单字/整句 SVG 或 HTML 预览页。

## 快速开始

需要 Node.js >= 22.23.4。

```bash
cd ~/xcl

# 校验
node src/cli.ts check ../excl/examples/valid.xcl

# 渲染为整句 SVG（默认单字形 256px；下面输出 96px 格子）
node src/cli.ts render ../excl/examples/valid.xcl -o out.svg --size 96

# 渲染为 HTML 预览（深色舞台 + 源码）
node src/cli.ts render ../excl/examples/valid.xcl --format html -o out.html

# 格式化 XCL / 查看 AST / 查词
node src/cli.ts format input.xcl
node src/cli.ts format input.xcl --write
node src/cli.ts ast input.xcl
node src/cli.ts words love

# 测试
node --test tests/*.test.ts
```

`render` 选项：

- `--size N`：单个字形格子边长（默认 256px）
- `--padding N`：画布外边距（默认 24px）
- `--stroke COLOR`：笔画颜色（默认 `#FFE6B3`）
- `--background COLOR`：背景色（默认 `#000000`，`transparent` 输出透明底）
- `--stroke-width N`：线宽（默认 0.068，与 xwiki Glyph.tsx 一致）
- `--line-spacing N`：行距倍数（默认 1.5）
- `--letter-spacing N`：额外字间距（默认 0）
- `--format svg|html`：输出格式（默认 svg）
- `-o FILE`：输出文件（默认 stdout）

输入为 `-` 时从 stdin 读取。

`format` 的配置来自仓库级 `.exclfmt.json`：从输入文件所在目录（stdin 用当前目录）向上查找最近的配置文件，也可用 `--config FILE` 指定；支持可选键 `indentSize`（默认 4，1..16）、`useTabs`（默认 false）、`printWidth`（默认 100，0 不折行）、`spaceInsideBraces`（默认 true）、`finalNewline`（默认 true）、`trimTrailingWhitespace`（默认 true）、`maxBlankLines`（默认 1，0 删除空行）、`linePipeIndent`（默认 true）、`breakAfterNewline`（默认 true）、`continuationIndentSize`（默认跟随 `indentSize`，0..16）、`lineEnding`（`lf` / `crlf` / `preserve`，默认 `lf`）、`wrapMode`（`fill` / `onePerLine`，默认 `fill`）、`spaceInsideBrackets`（默认 false）、`closingBracketOnOwnLine`（默认 true）、`objectWrap`（`preserve` / `always` / `never`，默认 `preserve`）、`blankLinesAfterDirectives`（默认 0，0..3）、`blankLinesBetweenDeclarations`（默认 0，0..3）、`alignTrailingComments`（默认 false）、`spaceBeforeLineComment`（默认 1，1..4）；命令行不提供这些风格开关。默认写 stdout，`-o FILE` 写文件，`--write` / `-w` 原地覆盖。格式化先校验 XCL 语法，把 `line()` 与名为 `newline` 的 word 都当作语义换行：合并多余空白，语义换行后接 `|` 时默认按 `continuationIndentSize` 缩进到下一行，超宽时按 `wrapMode` 展开结构调用参数，闭合 `)` 依 `closingBracketOnOwnLine` 对齐或收回行尾。

## XCL 语法（与 linyun-xing-wiki 渲染器一致）

- **词**：字库中的文字名（`[A-Za-z0-9_.]+`），例如 `me`、`welcome`、`air`、`love`、`1e1`、`1en1`。
- **空槽**：`|`。
- **换行**：`line()`，仅限顶层。
- **一元结构**：`d(w)`、`vd(w)`、`t(w)`、`q(w)`、`shrink(w)`、`flr(w)`、`fud(w)`、`fb(w)`。
- **二元结构**：`lr(a b [mod])`、`ud(a b [mod])`、`oi/ou/od/ol/or/our/oul/odr/odl/over(a b [mod])`；`mod` 为可选修饰符。
  - `lr` / `ud` 修饰符：`eq`、`first`、`second`、`spaced`、`tight`、`tighter`。
  - 其它（`over` 除外）修饰符：`more`、`less`、`tiny`。
- **指数**：`exp(w number)`，正数在字形上方加横线，负数在下方加横线；绝对值 ≤ 64。
- 参数以空白分隔；`line()` 等调用可嵌套结构函数。

## 实现说明

- `src/geometry.ts` 与 `src/visualShape.ts` 复刻 wiki 的 `Pos_combine / Normalize / Scale_to` 几何算法与 `visualShape(sentence: true)` 渲染管线：独体字与组合字形都归一化到标准字格（最大半径 1），空槽在组合阶段以 ghost 单位框占位并在最终输出过滤，`!` 独体词保留原点偏移；线宽默认 0.068 与 `Glyph.tsx` 一致。
- `src/dictionary.ts` 加载 `data/words.json`（从 `~/linyun-xing-wiki/src/data/words.json` 复制的只读副本，共 1425 条，含独体坐标与结构构件），递归求字形并带环检测与缓存。
- `src/dsl.ts` 解析/序列化/求值 XCL 节点，未知词、缺参、未知修饰符、参数过多等给出定位诊断。
- `src/render.ts` 生成单字形标准字格 SVG（`viewBox="-1.1 -1.1 2.2 2.2"`）与整句 SVG（格子留白、字距、行距、空槽占位）。
- `src/format.ts` 提供 XCL 格式化器、`src/formatConfig.ts` 读取 `.exclfmt.json`（均与 excl 仓库同步）；`src/cli.ts` 提供 `render / check / format / ast / words` 子命令；`check` 会校验 4096 字符上限、指数 ≤64、展开笔画数 ≤16384 与坐标有限性。
- 输出格式为 SVG / HTML；不依赖任何第三方 npm 包。

## npm 安装

已发布到 npm：https://www.npmjs.com/package/@linyun-host/xcl

全局安装：

```bash
npm install -g @linyun-host/xcl
xcl version
xcl render input.xcl -o output.svg
```

也可以不全局安装，临时运行：

```bash
npx @linyun-host/xcl version
npx @linyun-host/xcl render input.xcl -o output.svg
```

## 维护者发布

从仓库构建并发布（先把仓库克隆到本机并切到 `xcl` 目录）：

```bash
npm login --scope=@linyun-host
npm ci
npm test
npm pack --dry-run
npm publish --access public
```

`prepack` 会自动构建 `dist/`，`prepublishOnly` 会自动运行测试。如果版本号已存在，先修改 `package.json` 的 `version`（以及 `src/cli.ts` 的 `VERSION` 保持一致）再发布。
