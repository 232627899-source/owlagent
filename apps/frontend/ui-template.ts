import { MagicString, parse } from 'vue/compiler-sfc';
import { NodeTypes, type TemplateChildNode } from '@vue/compiler-core';
import ts from 'typescript';
import type { Plugin } from 'vite';

// 只改模板里的展示文案。动态数据、链接、表单值、程序分支和 v-html 不交给词典。
const displayed = new Set([
  'title', 'aria-label', 'aria-description', 'aria-valuetext', 'placeholder', 'alt',
  'label', 'file-noun', 'cancel', 'hint', 'entity-label', 'discard',
]);
const literalTags = new Set(['code', 'pre', 'samp', 'kbd', 'textarea']);
const chinese = /[\u3400-\u9fff]/;
type Collect = (key: string) => void;

function isLabel(tag: string, name: string) {
  return displayed.has(name) || (tag === 'CloseGuardBar' && (name === 'text' || name === 'primary'));
}

// 避免文案里的花括号、换行或 HTML 实体被当成 Vue 分隔符或模板结构。
function quoted(text: string) {
  return JSON.stringify(text).replace(/[{}<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function attr(text: string) {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function label(text: string, args: string[], collect?: Collect, interpolation = false) {
  const key = text.trim();
  collect?.(key);
  const params = args.length ? ', [' + args.join(', ') + ']' : '';
  const call = '$ui(' + quoted(key) + params + (interpolation ? ', "interpolation"' : '') + ')';
  const start = text.length - text.trimStart().length;
  const end = start + key.length;
  return (start ? quoted(text.slice(0, start)) + ' + ' : '') + call + (end < text.length ? ' + ' + quoted(text.slice(end)) : '');
}

/** 只处理直接用来展示的表达式。不访问函数参数、对象键、索引或条件判断。 */
function expression(source: string, collect?: Collect) {
  if (!chinese.test(source)) return source;
  const file = ts.createSourceFile('label.ts', '(' + source + ')', ts.ScriptTarget.ESNext, false, ts.ScriptKind.TS);
  const stmt = file.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt) || !ts.isParenthesizedExpression(stmt.expression)) return source;

  function render(node: ts.Expression): string {
    const raw = node.getText(file);
    if (!chinese.test(raw)) return raw;
    if (ts.isStringLiteralLike(node)) return label(node.text, [], collect);
    if (ts.isParenthesizedExpression(node)) return '(' + render(node.expression) + ')';
    if (ts.isConditionalExpression(node)) {
      return node.condition.getText(file) + ' ? ' + render(node.whenTrue) + ' : ' + render(node.whenFalse);
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      const args = node.templateSpans.map(({ expression, literal }, i) => {
        text += '{' + i + '}' + literal.text;
        return render(expression);
      });
      if (chinese.test(text)) return label(text, args, collect);
      // 仅分支含汉字时，也要保留已翻译的分支及模板字符串原有的转义字符。
      return node.head.getText(file) + node.templateSpans.map(({ literal }, i) => args[i] + literal.getText(file)).join('');
    }
    if (!ts.isBinaryExpression(node)) return raw;
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return node.left.getText(file) + ' ' + node.operatorToken.getText(file) + ' ' + render(node.right);
    }
    if (op !== ts.SyntaxKind.PlusToken) return raw;
    // 仅从确定进入字符串拼接的位置开始拆分。a + b + ' 条' 中 a + b 仍按原方式计算。
    const parts: ts.Expression[] = [];
    let left: ts.Expression = node;
    while (ts.isBinaryExpression(left) && left.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      parts.unshift(left.right);
      left = left.left;
    }
    parts.unshift(left);
    const first = parts.findIndex(ts.isStringLiteralLike);
    // 拼接前缀也可能是提示语的条件分支。保留 + 的求值顺序，仅转换各段的显示结果。
    if (first < 0 || !parts.some(p => ts.isStringLiteralLike(p) && chinese.test(p.text))) return parts.map(render).join(' + ');
    const args: string[] = [];
    let text = '';
    if (first > 0) {
      args.push(parts.slice(0, first).map(render).join(' + '));
      text = '{0}';
    }
    for (const part of parts.slice(first)) {
      if (ts.isStringLiteralLike(part)) text += part.text;
      else text += '{' + (args.push(render(part)) - 1) + '}';
    }
    return label(text, args, collect);
  }

  return render(stmt.expression.expression);
}

export function transformUiTemplate(source: string, filename: string, collect?: Collect) {
  if (!chinese.test(source)) return;
  const template = parse(source, { filename, sourceMap: false }).descriptor.template;
  if (!template?.ast || template.lang && template.lang !== 'html') return;
  const output = new MagicString(source);
  function visitChildren(children: TemplateChildNode[]) {
    // 像「{{ n }}行 · {{ m }}列」这样的文字需要整句翻译，才能调整语序和单词间距。
    // 只合并相邻文字与插值，保留原有组件、插槽、事件以及任何非展示表达式。
    for (let i = 0; i < children.length;) {
      const start = i;
      let text = '';
      let joined = false;
      const args: string[] = [];
      while (i < children.length) {
        const child = children[i];
        if (child.type === NodeTypes.TEXT && !/\{\d+\}/.test(child.content)) {
          const before = i > start && children[i - 1].type === NodeTypes.INTERPOLATION;
          const after = children[i + 1]?.type === NodeTypes.INTERPOLATION;
          joined ||= (before && chinese.test(child.content.charAt(0))) ||
            (after && chinese.test(child.content.slice(-1)));
          text += child.content;
        } else if (child.type === NodeTypes.INTERPOLATION && child.content.type === NodeTypes.SIMPLE_EXPRESSION) {
          text += '{' + args.length + '}';
          args.push(child.content.content);
        } else break;
        i++;
      }
      if (joined && args.length) {
        const values = args.map(value => '(' + expression(value, collect) + ')');
        output.overwrite(children[start].loc.start.offset, children[i - 1].loc.end.offset,
          '{{ ' + label(text, values, collect, true) + ' }}');
      } else if (i === start) visit(children[i++]);
      else for (let k = start; k < i; k++) visit(children[k]);
    }
  }
  function visit(node: TemplateChildNode) {
    const { start, end } = node.loc;
    if (node.type === NodeTypes.TEXT && chinese.test(node.content)) {
      output.overwrite(start.offset, end.offset, '{{ ' + label(node.content, [], collect) + ' }}');
    } else if (node.type === NodeTypes.INTERPOLATION && node.content.type === NodeTypes.SIMPLE_EXPRESSION) {
      const rewritten = expression(node.content.content, collect);
      if (rewritten !== node.content.content) output.overwrite(start.offset, end.offset, '{{ ' + rewritten + ' }}');
    } else if (node.type === NodeTypes.ELEMENT) {
      // Vue 解析时会移除 v-pre。只看开标签，跳过带引号的属性值里的 > 和 v-pre。
      if (node.tag === 'script' || node.tag === 'style' ||
          (node.loc.source.includes('v-pre') && /^<(?:[^"'<>]|"[^"]*"|'[^']*')*?\sv-pre(?=\s|\/?>)/.test(node.loc.source)) ||
          node.props.some(p => p.type === NodeTypes.ATTRIBUTE && p.name === 'translate' && p.value?.content.toLowerCase() === 'no')) return;
      // 文本框的提示和辅助属性需要翻译，框内文字、代码与未显式指定 value 的选项值保持原样。
      const literal = literalTags.has(node.tag) || (node.tag === 'option' && !node.props.some(p =>
        p.name === 'value' || (p.type === NodeTypes.DIRECTIVE && p.arg?.type === NodeTypes.SIMPLE_EXPRESSION && p.arg.content === 'value')));
      for (const p of node.props) {
        if (p.type === NodeTypes.ATTRIBUTE) {
          if (isLabel(node.tag, p.name) && p.value && chinese.test(p.value.content)) {
            output.overwrite(p.loc.start.offset, p.loc.end.offset, ':' + p.name + '="' + attr(label(p.value.content, [], collect)) + '"');
          }
          continue;
        }
        if (p.exp?.type !== NodeTypes.SIMPLE_EXPRESSION) continue;
        const displayText = p.name === 'text' && !literal;
        const displayAttr = p.name === 'bind' && p.arg?.type === NodeTypes.SIMPLE_EXPRESSION &&
          p.arg.isStatic && isLabel(node.tag, p.arg.content);
        if (!displayText && !displayAttr) continue;
        const rewritten = expression(p.exp.content, collect);
        if (rewritten !== p.exp.content) {
          // 统一重建属性引号，避免原来的单双引号与表达式中的字符串冲突。
          output.overwrite(p.loc.start.offset, p.loc.end.offset, p.rawName + '="' + attr(rewritten) + '"');
        }
      }
      if (!literal) visitChildren(node.children);
    }
  }
  visitChildren(template.ast.children);
  if (output.hasChanged()) return { code: output.toString(), map: output.generateMap({ source: filename, hires: true }) };
}

export function localizeTemplates(): Plugin {
  return {
    name: 'owlagent-ui-text',
    enforce: 'pre',
    transform(source, id) {
      if (id.endsWith('.vue') && !id.includes('/node_modules/')) return transformUiTemplate(source, id);
    },
  };
}
