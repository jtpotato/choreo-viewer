const URL_PATTERN = /https?:\/\/\S+/;
const LICENSE_PATTERN = /(?:SPDX-License-Identifier|Copyright|Licensed under|@license)\b/i;
const SAFETY_PATTERN = /^SAFETY:\s+\S/;
const DIRECTIVE_PATTERN = /^(?:prettier-ignore|eslint-enable|oxlint-enable|@__PURE__|#__PURE__|#__NO_SIDE_EFFECTS__|@vite-ignore|@vitest-environment)\b/;
const SUPPRESSION_PATTERN = /^(?:eslint|oxlint)-disable(?:-next-line|-line)?\b/;
const REASON_PATTERN = /\s--\s+\S/;
const REFERENCE_PATTERN = /^\/\s*<reference\b/;

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const SKIP_KEYS = new Set([
  "parent",
  "loc",
  "range",
  "start",
  "end",
  "tokens",
  "comments",
  "leadingComments",
  "trailingComments",
]);

function sourceOf(context) {
  return context.sourceCode ?? context.getSourceCode();
}

function commentRange(comment) {
  if (Array.isArray(comment.range)) return comment.range;
  return [comment.start, comment.end];
}

function rawCommentText(source, comment) {
  const [start, end] = commentRange(comment);
  return source.text.slice(start, end);
}

function isJsdoc(source, comment) {
  if (comment.type !== "Block") return false;
  const raw = rawCommentText(source, comment);
  return raw.startsWith("/**") && !raw.startsWith("/***") && raw !== "/**/";
}

function isAllowedText(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (SAFETY_PATTERN.test(trimmed)) return true;
  if (URL_PATTERN.test(trimmed)) return true;
  if (LICENSE_PATTERN.test(trimmed)) return true;
  if (DIRECTIVE_PATTERN.test(trimmed)) return true;
  if (REFERENCE_PATTERN.test(trimmed)) return true;
  if (/^(?:eslint|oxlint)-enable\b/.test(trimmed)) return true;
  if (SUPPRESSION_PATTERN.test(trimmed)) return REASON_PATTERN.test(trimmed);
  return false;
}

function isAllowedBlock(source, comment) {
  if (isJsdoc(source, comment)) return true;
  return isAllowedText(comment.value);
}

function joinLineBlock(comments) {
  return comments.map((comment) => comment.value.trim()).join(" ");
}

function groupAdjacentLineComments(source, comments) {
  const blocks = [];
  for (const comment of comments) {
    const lastBlock = blocks[blocks.length - 1];
    const previous = lastBlock?.[lastBlock.length - 1];
    if (lastBlock && previous && previous.type === "Line" && comment.type === "Line") {
      const gapStart = commentRange(previous)[1];
      const gapEnd = commentRange(comment)[0];
      const gap = source.text.slice(gapStart, gapEnd);
      if (/^[ \t]*\r?\n[ \t]*$/.test(gap)) {
        lastBlock.push(comment);
        continue;
      }
    }
    blocks.push([comment]);
  }
  return blocks;
}

function keyName(key) {
  if (!key) return null;
  if (key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  if (key.type === "Literal") return String(key.value);
  return null;
}

function isPublicMember(member) {
  if (member.type !== "MethodDefinition" && member.type !== "PropertyDefinition") return false;
  if (member.accessibility === "private") return false;
  if (member.key?.type === "PrivateIdentifier") return false;
  return true;
}

function addExportedClassMembers(nodes, declaration) {
  if (declaration.type !== "ClassDeclaration" || !declaration.body?.body) return;
  for (const member of declaration.body.body) {
    if (isPublicMember(member)) nodes.push(member);
  }
}

function isDefaultApiDeclaration(declaration) {
  return Boolean(declaration) && (declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration");
}

function collectPublicApiNodes(program) {
  const nodes = [];
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      if (!isDefaultApiDeclaration(statement.declaration)) continue;
    } else if (statement.type !== "ExportNamedDeclaration") continue;
    nodes.push(statement);
    const declaration = statement.declaration;
    if (!declaration) continue;
    nodes.push(declaration);
    addExportedClassMembers(nodes, declaration);
  }
  return nodes;
}

function isJsdocAllowed(source, comment, publicNodes) {
  const commentEnd = commentRange(comment)[1];
  for (const node of publicNodes) {
    if (node.start < commentEnd) continue;
    const between = source.text.slice(commentEnd, node.start);
    if (between.trim() === "") return true;
  }
  return false;
}

const noProseCommentsRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban prose comments. Keep only license headers, URL links, SAFETY notes, justified suppressions, and JSDoc on public API contracts.",
    },
    schema: [],
    messages: {
      banned:
        "Comment banned. Delete it and let names, types, or tests carry the meaning. Allowed: URL links, SAFETY: notes, license headers, eslint-disable with `-- reason`, and JSDoc on exported API contracts.",
    },
  },
  create(context) {
    const source = sourceOf(context);
    return {
      Program(program) {
        const publicNodes = collectPublicApiNodes(program);
        const comments = source.getAllComments();
        const blocks = groupAdjacentLineComments(source, comments);
        for (const block of blocks) {
          const first = block[0];
          if (first.type === "Shebang") continue;
          if (first.type === "Block") {
            if (isAllowedBlock(source, first)) continue;
            context.report({ loc: first.loc, messageId: "banned" });
            continue;
          }
          const text = joinLineBlock(block);
          if (isAllowedText(text)) continue;
          context.report({ loc: first.loc, messageId: "banned" });
        }
        for (const comment of comments) {
          if (!isJsdoc(source, comment)) continue;
          if (isJsdocAllowed(source, comment, publicNodes)) continue;
          context.report({ loc: comment.loc, messageId: "banned" });
        }
      },
    };
  },
};

function isNode(value) {
  return Boolean(value) && typeof value === "object" && typeof value.type === "string";
}

function appendChildNodes(children, value) {
  if (Array.isArray(value)) {
    children.push(...value.filter(isNode));
    return;
  }
  if (isNode(value)) children.push(value);
}

function childNodes(node) {
  const children = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    appendChildNodes(children, node[key]);
  }
  return children;
}

function functionName(node, parent) {
  if (node.id?.name) return node.id.name;
  if (!parent) return "anonymous function";
  if (parent.type === "VariableDeclarator" && parent.id?.type === "Identifier") return parent.id.name;
  if ((parent.type === "Property" || parent.type === "MethodDefinition") && parent.key) {
    return keyName(parent.key) ?? "anonymous function";
  }
  if (parent.type === "AssignmentExpression" && parent.left?.type === "Identifier") return parent.left.name;
  return "anonymous function";
}

function computeCognitiveComplexity(root) {
  let score = 0;

  function handleLoop(node, depth) {
    score += 1 + depth;
    visitLoop(node, depth);
  }

  function handleSwitch(node, depth) {
    score += 1 + depth;
    visit(node.discriminant, depth, node);
    for (const switchCase of node.cases ?? []) {
      visit(switchCase.test, depth, switchCase);
      for (const statement of switchCase.consequent ?? []) visit(statement, depth + 1, switchCase);
    }
  }

  function handleCatch(node, depth) {
    score += 1 + depth;
    visit(node.param, depth, node);
    visit(node.body, depth + 1, node);
  }

  function handleConditional(node, depth) {
    score += 1 + depth;
    visit(node.test, depth, node);
    visit(node.consequent, depth + 1, node);
    visit(node.alternate, depth + 1, node);
  }

  function handleLogical(node, depth, parent) {
    if (!(parent && parent.type === "LogicalExpression" && parent.operator === node.operator)) {
      score += 1;
    }
    visit(node.left, depth, node);
    visit(node.right, depth, node);
  }

  const handlers = new Map([
    ["IfStatement", (node, depth) => visitIf(node, depth, false)],
    ["ForStatement", handleLoop],
    ["ForInStatement", handleLoop],
    ["ForOfStatement", handleLoop],
    ["WhileStatement", handleLoop],
    ["DoWhileStatement", handleLoop],
    ["SwitchStatement", handleSwitch],
    ["CatchClause", handleCatch],
    ["ConditionalExpression", handleConditional],
    ["LogicalExpression", handleLogical],
  ]);

  function visit(node, depth, parent) {
    if (!node || typeof node.type !== "string") return;
    if (node !== root && FUNCTION_TYPES.has(node.type)) return;
    const handler = handlers.get(node.type);
    if (handler) {
      handler(node, depth, parent);
      return;
    }
    for (const child of childNodes(node)) visit(child, depth, node);
  }

  function visitIf(node, depth, isElseIf) {
    score += isElseIf ? 1 : 1 + depth;
    visit(node.test, depth, node);
    visit(node.consequent, depth + 1, node);
    const alternate = node.alternate;
    if (!alternate) return;
    if (alternate.type === "IfStatement") {
      visitIf(alternate, depth, true);
      return;
    }
    score += 1;
    visit(alternate, depth + 1, node);
  }

  function visitLoop(node, depth) {
    if (node.init) visit(node.init, depth, node);
    if (node.left) visit(node.left, depth, node);
    if (node.right) visit(node.right, depth, node);
    if (node.test) visit(node.test, depth, node);
    if (node.update) visit(node.update, depth, node);
    visit(node.body, depth + 1, node);
  }

  if (root.body) visit(root.body, 0, root);
  return score;
}

function cognitiveCeiling(options) {
  const option = options?.[0];
  if (option && typeof option.ceiling === "number" && option.ceiling > 0) return option.ceiling;
  return 22;
}

const cognitiveComplexityRule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enforce a ceiling on cognitive complexity: each branch and nesting level adds weight.",
    },
    schema: [
      {
        type: "object",
        properties: { ceiling: { type: "number" } },
        additionalProperties: false,
      },
    ],
    defaultOptions: [{ ceiling: 22 }],
    messages: {
      tooComplex:
        "Function '{{name}}' has a cognitive complexity of {{score}}. Maximum allowed is {{ceiling}}. Extract cohesive helpers instead of nesting branches.",
    },
  },
  create(context) {
    const ceiling = cognitiveCeiling(context.options);

    function reportIfComplex(node, parent) {
      const score = computeCognitiveComplexity(node);
      if (score <= ceiling) return;
      context.report({
        node,
        messageId: "tooComplex",
        data: { name: functionName(node, parent), score: String(score), ceiling: String(ceiling) },
      });
    }

    function walk(node, parent) {
      if (!node || typeof node.type !== "string") return;
      if (FUNCTION_TYPES.has(node.type)) reportIfComplex(node, parent);
      for (const child of childNodes(node)) walk(child, node);
    }

    return {
      Program(program) {
        walk(program, null);
      },
    };
  },
};

export default {
  meta: { name: "poteto" },
  rules: {
    "no-prose-comments": noProseCommentsRule,
    "cognitive-complexity": cognitiveComplexityRule,
  },
};
