import { clip, TEXT_LIMIT } from "./source.js";

const BODY_BLOCKS = new Set([
  "pageBlockParagraph", "pageBlockPreformatted", "pageBlockBlockquote", "pageBlockPullquote",
]);
const HEADING_BLOCKS = new Set([
  "pageBlockTitle", "pageBlockSubtitle", "pageBlockHeader", "pageBlockSubheader", "pageBlockKicker",
  "pageBlockHeading1", "pageBlockHeading2", "pageBlockHeading3", "pageBlockHeading4", "pageBlockHeading5", "pageBlockHeading6",
]);

function richText(node, depth = 0) {
  if (!node || depth > 24) return "";
  if (node._ === "textPlain") return node.text.slice(0, TEXT_LIMIT);
  if (node._ === "textConcat") {
    let text = "";
    for (const child of node.texts) {
      text += richText(child, depth + 1);
      if (text.length >= TEXT_LIMIT) break;
    }
    return clip(text, TEXT_LIMIT);
  }
  return richText(node.text, depth + 1);
}

export function instantViewText(page) {
  const lines = [];
  let length = 0;
  let bodyLength = 0;
  function add(node, body) {
    const line = richText(node).trim();
    if (!line) return;
    lines.push(line);
    length += line.length + 1;
    if (body) bodyLength += line.length;
  }
  function visit(blocks, depth) {
    if (depth > 16) return;
    for (const block of blocks) {
      if (length >= TEXT_LIMIT) break;
      if (BODY_BLOCKS.has(block._) || HEADING_BLOCKS.has(block._)) {
        add(block.text, BODY_BLOCKS.has(block._));
      } else if (block._ === "pageBlockDetails" || block._ === "pageBlockBlockquoteBlocks") {
        add(block.title, false);
        visit(block.blocks ?? [], depth + 1);
      } else if (block._ === "pageBlockList" || block._ === "pageBlockOrderedList") {
        for (const item of block.items) {
          if (length >= TEXT_LIMIT) break;
          add(item.text, true);
          visit(item.blocks ?? [], depth + 1);
        }
      } else if (block._ === "pageBlockTable") {
        add(block.title, false);
        for (const row of block.rows) {
          if (length >= TEXT_LIMIT) break;
          for (const cell of row.cells) {
            if (length >= TEXT_LIMIT) break;
            add(cell.text, true);
          }
        }
      }
    }
  }
  visit(page?.blocks ?? [], 0);
  return bodyLength >= 80 ? clip(lines.join("\n"), TEXT_LIMIT) : "";
}
