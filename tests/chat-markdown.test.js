import assert from 'node:assert/strict'
import test from 'node:test'
import { renderChatMarkdown as render } from '../src/chat-markdown.js'

test('renders inline and display math alongside Markdown', () => {
  const html = render(String.raw`## 推导

**矩阵** $x_i$ 和 \(x^2\)

$$
\frac{a}{b}
$$

\[\begin{aligned}x &= a \\ y &= b\end{aligned}\]

- 第一项

|公式|值|
|---|---|
|$x$|1|`)
  assert.match(html, /<h2>推导/)
  assert.match(html, /<strong>矩阵/)
  assert.match(html, /<li>第一项/)
  assert.match(html, /<table>/)
  assert.equal(html.match(/class="katex"/g).length, 5)
  assert.equal(html.match(/class="katex-display"/g).length, 2)
})

test('preserves code, prices and escaped dollars', () => {
  const html = render('`$x$` and $10 to $20 and \\$x$\n\n~~~js\n$$x$$\n~~~')
  assert.doesNotMatch(html, /katex/)
  assert.match(html, /<code>\$x\$<\/code>/)
  assert.match(html, /<pre><code class="language-js">\$\$x\$\$/)
})

test('invalid or truncated math does not break adjacent formulas', () => {
  const html = render(String.raw`$\unknowncmd{x}$ and $y$ and $z`)
  assert.ok(html.includes('$\\unknowncmd{x}$'))
  assert.match(html, /class="katex"/)
  assert.ok(html.includes('and $z'))
})

test('rejects active HTML, external images and unsafe URLs', () => {
  const html = render(String.raw`<script>alert(1)</script> ![a](https://example.org)
[x](javascript:alert(1)) $\includegraphics{https://example.org}$
$\href{javascript:alert(1)}{click}$`)
  assert.doesNotMatch(html, /<script|<img|href="javascript:|<iframe/i)
  assert.ok(html.includes('&lt;script&gt;'))
})
