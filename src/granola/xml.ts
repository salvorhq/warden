/** A response whose shape Warden does not know. */
export class GranolaFormatError extends Error { constructor(m = "Granola returned a response that Warden cannot read.") { super(m); this.name = "GranolaFormatError"; } }
/** A response that is cut short, or that is not clear about its pages. */
export class GranolaPageError extends GranolaFormatError { constructor(m = "Granola gave an incomplete or unclear page.") { super(m); this.name = "GranolaPageError"; } }

/**
 * A strict reader for the XML-like text of Granola. It gives the structure only. It throws on everything that it does not know: a tag that is
 * malformed or not closed, a repeated attribute, a comment, and text where only elements belong. Nothing is recovered from a bad response.
 */
export interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  children: XmlNode[];
  /** The raw text of an element that holds text. Empty for an element that holds elements. */
  text: string;
}

/** The elements that hold elements. Every other element holds text. */
const CONTAINERS: ReadonlySet<string> = new Set(["pagination", "meta", "meetings_data", "meeting", "folders", "folder"]);
const TAG = /<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/;
/** Granola does not always escape the text of people. A text with one of these tags could be a part of the structure, so it is an error. */
const STRUCTURE_IN_TEXT = /<\/?(?:pagination|meta|meetings_data|meeting|folders|folder|transcript|private_notes|my_notes|user_notes)(?=[\s/>])/i;
export const hasStructure = (text: string): boolean => STRUCTURE_IN_TEXT.test(text);
/** The one exception: a note about duplicate notes names a meeting again. It has these two attributes and no other one. */
const DUPLICATE_NOTE = /<meeting\s+(?:id="[^"<]*"\s+other_ids="[^"<]*"|other_ids="[^"<]*"\s+id="[^"<]*")\s*\/>/;

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
export const unescapeXml = (s: string): string => s.replace(/&(?:lt|gt|quot|apos|amp);/g, (m) => ENTITIES[m]!);

function attributesOf(raw: string): Record<string, string> {
  const found = [...raw.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m): [string, string] => [m[1]!, unescapeXml(m[2] ?? m[3]!)]);
  if (new Set(found.map(([key]) => key)).size !== found.length) throw new GranolaFormatError();
  return Object.fromEntries(found);
}

export function readXml(text: string): XmlNode[] {
  const root: XmlNode = { name: "", attributes: {}, children: [], text: "" };
  const open = [root];
  const tag = new RegExp(TAG, "y");
  const space = /\s*/y;
  for (let at = 0; ;) {
    space.lastIndex = at;
    space.exec(text);
    at = tag.lastIndex = space.lastIndex;
    if (at === text.length) break;
    const m = tag.exec(text);
    if (!m) throw new GranolaFormatError();
    at = tag.lastIndex;
    const [, closing, name, attributes, selfClosing] = m as unknown as [string, string, string, string, string];
    if (closing) {
      if (attributes || selfClosing || open.length === 1 || open.pop()!.name !== name) throw new GranolaFormatError();
      continue;
    }
    const node: XmlNode = { name, attributes: attributesOf(attributes), children: [], text: "" };
    open.at(-1)!.children.push(node);
    if (selfClosing) continue;
    if (CONTAINERS.has(name)) { open.push(node); continue; }
    // An element with text ends at its first end tag. A rest after it is stray text or a stray tag, and that is an error above.
    const end = `</${name}>`, endAt = text.indexOf(end, at);
    if (endAt < 0) throw new GranolaFormatError();
    node.text = text.slice(at, endAt);
    if (hasStructure(name === "note" ? node.text.replace(new RegExp(DUPLICATE_NOTE, "g"), "") : node.text)) throw new GranolaFormatError();
    at = endAt + end.length;
  }
  if (open.length !== 1) throw new GranolaFormatError();
  return root.children;
}
