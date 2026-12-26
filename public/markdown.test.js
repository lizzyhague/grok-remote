import assert from "node:assert/strict";
import test from "node:test";

import "./i18n.test-support.js";
import { parseDeliveryHref, findDeliveryLinks, parseMarkdown, renderMarkdown, sanitizeHref, tokenizeInline } from "./markdown.js";

test("parses common chat markdown including tables", () => {
  const blocks = parseMarkdown(`
# 标题

普通 **粗体** 和 \`代码\`。

- 第一项
- [ ] 任务列表仍是文字

> 引用

| 名称 | 状态 | 数量 |
| :--- | :---: | ---: |
| A | **完成** | 2 |

\`\`\`js
const value = "<safe>";
\`\`\`
`);

  assert.deepEqual(blocks.map((block) => block.type), [
    "heading",
    "paragraph",
    "list",
    "blockquote",
    "table",
    "code",
  ]);
  assert.deepEqual(blocks[4]?.alignments, ["left", "center", "right"]);
  assert.equal(blocks[5]?.text, 'const value = "<safe>";');
});

test("keeps html as text and rejects unsafe links", () => {
  const tokens = tokenizeInline('<script>alert(1)</script> ![图](https://example.com/a.png)');
  assert.equal(tokens[0]?.type, "text");
  assert.equal(tokens[0]?.text, "<script>alert(1)</script> ");
  assert.equal(tokens[1]?.type, "imageLink");
  assert.equal(sanitizeHref("javascript:alert(1)"), null);
  assert.equal(sanitizeHref("data:text/html,test"), null);
  assert.equal(sanitizeHref("\u0001javascript:alert(1)"), null);
  assert.equal(sanitizeHref("java\tscript:alert(1)"), null);
  assert.equal(sanitizeHref("//example.com"), null);
  assert.equal(sanitizeHref("https://example.com"), "https://example.com");
});

test("leaves underscores as plain text", () => {
  const tokens = tokenizeInline("foo_bar and __not_bold__ and _not_italic_");
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0]?.type, "text");
  assert.equal(tokens[0]?.text, "foo_bar and __not_bold__ and _not_italic_");

  const starred = tokenizeInline("**bold** and *italic*");
  assert.equal(starred[0]?.type, "strong");
  assert.equal(starred[2]?.type, "emphasis");

  const blocks = parseMarkdown("___");
  assert.equal(blocks[0]?.type, "paragraph");
  assert.equal(parseMarkdown("---")[0]?.type, "rule");
  assert.equal(parseMarkdown("***")[0]?.type, "rule");
});

test("renders an icon copy button that copies the complete fenced code block", async () => {
  let copiedText = null;
  let resetFeedback = null;
  const ownerDocument = createRecordingDocument({
    async writeText(text) {
      copiedText = text;
    },
  }, (callback) => {
    resetFeedback = callback;
    return 1;
  });

  const root = renderMarkdown("```js\nconst first = 1;\nconst second = 2;\n```", ownerDocument);
  const wrapper = root.children[0];
  const button = wrapper.children[0];
  const code = wrapper.children[1].children[0];

  assert.equal(wrapper.className, "markdown-code-block");
  assert.equal(button.className, "markdown-code-copy");
  assert.equal(button.attributes["aria-label"], "复制代码");
  assert.equal(button.children[0].attributes.class, "markdown-code-copy-icon");
  assert.equal(button.children[0].children.length, 2);
  assert.equal(code.dataset.language, "js");
  await button.listeners.click();
  assert.equal(copiedText, "const first = 1;\nconst second = 2;");
  assert.equal(button.attributes["aria-label"], "已复制");
  assert.equal(button.children[0].children.length, 1);

  resetFeedback();
  assert.equal(button.attributes["aria-label"], "复制代码");
});

function createRecordingDocument(clipboard, setTimeout) {
  const createElement = (tagName) => ({
    tagName: tagName.toUpperCase(),
    attributes: {},
    children: [],
    className: "",
    dataset: {},
    listeners: {},
    style: {},
    textContent: "",
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
  });
  return {
    defaultView: {
      navigator: { clipboard },
      clearTimeout() {},
      setTimeout,
    },
    createElement,
    createElementNS(_namespace, tagName) {
      return createElement(tagName);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: text };
    },
  };
}

test("extracts delivery links through markdown blocks and inline nesting, excluding code and images", () => {
  const link = (name) => `[${name}](/deliver?path=%2F${name})`;
  const source = [link("paragraph"), `# ${link("heading")}`, `> ${link("quote")}`,
    `- ${link("list")}`, `**${link("strong")}** and *${link("emphasis")}*`,
    `| ${link("header")} | other |\n| --- | --- |\n| ${link("cell")} | text |`,
    `\`${link("inline-code")}\``, `\`\`\`\n${link("fenced-code")}\n\`\`\``,
    `![image](/deliver?path=%2Fimage)`, "[ordinary](/view?path=%2Fordinary)",
  ].join("\n\n");
  const names = ["paragraph", "heading", "quote", "list", "strong", "emphasis", "header", "cell"];
  assert.deepEqual(findDeliveryLinks(source), names.map((name) => ({
    href: `/deliver?path=%2F${name}`, path: `/${name}`,
  })));
});


test("parses only a single nonempty, well-encoded delivery path", () => {
  assert.equal(parseDeliveryHref("/deliver?path=%2Fexample%2F%E6%8A%A5%E5%91%8A.pdf"), "/example/报告.pdf");
  assert.equal(parseDeliveryHref("/deliver?path=%2Fa+b%26c"), "/a b&c");
  for (const href of [null, "", "/deliver", "/deliver?path=", "/deliver?other=1", "/deliver?path=/a&path=/b",
    "/deliver?path=/a&other=1", "/deliver?path=%", "/deliver?path=%FF", "/deliver?path=%C3%28",
    "/deliver/?path=/a", "https://example.com/deliver?path=/a", "//example.com/deliver?path=/a",
    "/view?path=/a", "/deliver?pa%th=/a"]) assert.equal(parseDeliveryHref(href), null, String(href));
});


const delivery = { path: "/example/report.pdf", name: "report.pdf", status: "available",
  attachmentId: "11111111-1111-4111-8111-111111111111", size: 1024, expiresAtMs: Date.UTC(2100, 0, 1) };
const deliveryLink = "[report](/deliver?path=%2Fexample%2Freport.pdf)";
function nodes(root, predicate) { return [root, ...(root.children ?? []).flatMap((child) => nodes(child, predicate))].filter(predicate); }

test("replaces delivery links throughout Markdown blocks and nested inline formatting", () => {
  const doc = createRecordingDocument(null, () => {});
  const source = [`# ${deliveryLink}`, deliveryLink, `> ${deliveryLink}`, `- ${deliveryLink}`,
    `| File |\n| --- |\n| ${deliveryLink} |`, `**${deliveryLink}** and *${deliveryLink}*`].join("\n\n");
  const root = renderMarkdown(source, doc, { deliveries: [delivery] });
  assert.equal(nodes(root, (node) => node.className === "delivery-card").length, 7);
  assert.equal(nodes(root, (node) => node.tagName === "A").length, 0);
});

test("prepares unmatched links only when requested and keeps existing results in a mixed reply", () => {
  const doc = createRecordingDocument(null, () => {});
  const unmatched = "[other](/deliver?path=%2Fexample%2Farchive.zip)";
  const root = renderMarkdown(`${deliveryLink} ${unmatched}`, doc, { deliveries: [delivery], pendingDeliveries: true });
  const cards = nodes(root, (node) => node.className === "delivery-card");
  assert.deepEqual(cards.map((card) => card.dataset.state), ["available", "pending"]);
  assert.equal(nodes(cards[1], (node) => node.className === "delivery-name")[0].textContent, "archive.zip");
  assert.equal(nodes(cards[1], (node) => node.tagName === "BUTTON" || node.tagName === "A").length, 0);
  for (const options of [{}, { deliveries: [{ ...delivery, path: "/example/different.pdf" }] }]) {
    assert.equal(nodes(renderMarkdown(deliveryLink, doc, options), (node) => node.tagName === "A").length, 1);
  }
});

test("delivery rendering preserves code, image links and ordinary links even while pending", () => {
  const doc = createRecordingDocument(null, () => {});
  const source = `\`${deliveryLink}\`\n\n\`\`\`md\n${deliveryLink}\n\`\`\`\n\n!${deliveryLink} [site](https://example.com)`;
  const root = renderMarkdown(source, doc, { deliveries: [delivery], pendingDeliveries: true });
  assert.equal(nodes(root, (node) => node.className === "delivery-card").length, 0);
  assert.equal(nodes(root, (node) => node.tagName === "A").length, 2);
});
