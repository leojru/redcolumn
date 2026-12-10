/*
 * Fork (leojru/redcolumn): PDFium's page import copies pages and the layer objects they draw with,
 * but not the document's layer list (/OCProperties), so layers of combined or inserted documents
 * were missing from the Layers panel. This adds them back after the import.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef, PDFStream, type PDFObject } from 'pdf-lib';
import type { PageOp } from '@nb/pdf-core';
import { openForEdit } from '../documents/incremental';

const N = (s: string) => PDFName.of(s);

/** For each page of the result, which inserted document and page it came from (null: neither). */
export function insertedPages(pageCount: number, ops: readonly PageOp[], insertCounts: readonly number[]): ({ source: number; page: number } | null)[] {
  let order: ({ source: number; page: number } | null)[] = Array.from({ length: pageCount }, () => null);
  for (const op of ops) {
    if (op.type === 'delete') order = order.filter((_, i) => !op.pages.includes(i));
    else if (op.type === 'move') {
      const moving = op.pages.map((i) => order[i]!);
      const rest = order.filter((_, i) => !op.pages.includes(i));
      rest.splice(op.to, 0, ...moving);
      order = rest;
    } else if (op.type === 'insert') order.splice(op.at, 0, ...Array.from({ length: insertCounts[op.source] ?? 0 }, (_, page) => ({ source: op.source, page })));
    else if (op.type === 'blank') order.splice(op.at, 0, ...Array.from({ length: op.count }, () => null));
  }
  return order;
}

const refsIn = (arr: PDFArray | undefined) => (arr?.asArray() ?? []).filter((x): x is PDFRef => x instanceof PDFRef);

function propertiesOf(doc: PDFDocument): PDFDict | undefined {
  return doc.catalog.lookupMaybe(N('OCProperties'), PDFDict);
}

/**
 * Walks a source page and its copy side by side and records which copied object stands for each of
 * the source's layers.
 */
function matchLayers(src: PDFDocument, out: PDFDocument, srcPage: PDFDict, outPage: PDFDict, layers: Set<PDFRef>, found: Map<PDFRef, Set<PDFRef>>) {
  const seen = new Set<PDFObject>();
  const walk = (a: PDFObject | undefined, b: PDFObject | undefined) => {
    if (!a || !b) return;
    if (a instanceof PDFRef && layers.has(a)) {
      if (b instanceof PDFRef) found.set(a, (found.get(a) ?? new Set()).add(b));
      return;
    }
    const x = a instanceof PDFRef ? src.context.lookup(a) : a;
    const y = b instanceof PDFRef ? out.context.lookup(b) : b;
    if (!x || !y || seen.has(x)) return;
    seen.add(x);
    if (x instanceof PDFArray) {
      if (y instanceof PDFArray) x.asArray().forEach((v, i) => walk(v, y.asArray()[i]));
      return;
    }
    const xd = x instanceof PDFStream ? x.dict : x;
    const yd = y instanceof PDFStream ? y.dict : y;
    if (!(xd instanceof PDFDict) || !(yd instanceof PDFDict)) return;
    // A page, form or annotation leads to layers through these only (/Parent and friends would
    // walk the whole file). Resource tables have names of their own, so every entry is followed.
    const typed = xd.has(N('Type')) || xd.has(N('Subtype'));
    for (const key of typed ? ['Resources', 'Annots', 'OC', 'OCGs'].map(N) : xd.keys()) walk(xd.get(key), yd.get(key));
  };
  walk(srcPage, outPage);
}

/** Adds `refs` to the array at `dict[key]`, making it if needed, without repeating any. */
function addRefs(doc: PDFDocument, dict: PDFDict, key: string, refs: readonly PDFRef[]) {
  if (!refs.length) return;
  let arr = dict.lookupMaybe(N(key), PDFArray);
  if (!arr) {
    arr = doc.context.obj([]) as PDFArray;
    dict.set(N(key), arr);
  }
  const have = new Set(refsIn(arr));
  for (const r of refs) if (!have.has(r)) arr.push(r);
}

/**
 * `edited` is the result of applying `ops` to a document of `pageCount` pages with `inserts` as the
 * other documents. Returns it with the inserted documents' layers listed, keeping their order,
 * hidden and locked states. Unchanged when none of them has layers.
 */
export async function keepInsertedLayers(edited: ArrayBuffer, pageCount: number, ops: readonly PageOp[], inserts: readonly ArrayBuffer[]): Promise<ArrayBuffer> {
  const sources = await Promise.all(inserts.map((b) => PDFDocument.load(b, { ignoreEncryption: true, updateMetadata: false })));
  if (!sources.some(propertiesOf)) return edited;
  const { doc, save } = await openForEdit(edited, { ignoreEncryption: true });
  const order = insertedPages(pageCount, ops, sources.map((s) => s.getPageCount()));
  const pages = doc.getPages();
  let changed = false;

  sources.forEach((src, source) => {
    const from = propertiesOf(src);
    if (!from) return;
    const layers = new Set(refsIn(from.lookupMaybe(N('OCGs'), PDFArray)));
    const found = new Map<PDFRef, Set<PDFRef>>();
    const srcPages = src.getPages();
    order.forEach((o, i) => {
      if (o?.source === source && pages[i]) matchLayers(src, doc, srcPages[o.page]!.node, pages[i]!.node, layers, found);
    });
    if (!found.size) return;
    changed = true;

    let props = propertiesOf(doc);
    if (!props) {
      props = doc.context.obj({ OCGs: [] }) as PDFDict;
      doc.catalog.set(N('OCProperties'), props);
    }
    let d = props.lookupMaybe(N('D'), PDFDict);
    if (!d) {
      d = doc.context.obj({}) as PDFDict;
      props.set(N('D'), d);
    }
    const had = refsIn(props.lookupMaybe(N('OCGs'), PDFArray));
    const copies = (refs: Iterable<PDFRef>) => [...refs].flatMap((r) => [...(found.get(r) ?? [])]);
    addRefs(doc, props, 'OCGs', copies(layers));

    const fromD = from.lookupMaybe(N('D'), PDFDict);
    const listed = (key: string) => new Set(refsIn(fromD?.lookupMaybe(N(key), PDFArray)));
    const on = listed('ON');
    const off = listed('OFF');
    const isOff = (r: PDFRef) => (fromD?.get(N('BaseState')) === N('OFF') ? !on.has(r) : off.has(r));
    addRefs(doc, d, 'OFF', copies([...layers].filter(isOff)));
    if (d.get(N('BaseState')) === N('OFF')) addRefs(doc, d, 'ON', copies([...layers].filter((r) => !isOff(r))));
    addRefs(doc, d, 'Locked', copies(listed('Locked')));

    // The display order: the source's own tree (nesting and group labels), with the copies.
    let list = d.lookupMaybe(N('Order'), PDFArray);
    if (!list) {
      list = doc.context.obj(had) as PDFArray;
      d.set(N('Order'), list);
    }
    const placed = new Set<PDFRef>();
    const copy = (arr: PDFArray): PDFObject[] =>
      arr.asArray().flatMap((x): PDFObject[] => {
        if (x instanceof PDFRef && layers.has(x)) {
          placed.add(x);
          return copies([x]);
        }
        const inner = x instanceof PDFArray ? x : x instanceof PDFRef ? src.context.lookupMaybe(x, PDFArray) : undefined;
        if (!inner) return x instanceof PDFRef ? [] : [x.clone(doc.context)];
        const kids = copy(inner);
        return kids.length ? [doc.context.obj(kids) as PDFArray] : [];
      });
    const fromOrder = fromD?.lookupMaybe(N('Order'), PDFArray);
    for (const x of fromOrder ? copy(fromOrder) : []) list.push(x);
    for (const r of copies([...layers].filter((l) => !placed.has(l)))) list.push(r);
  });

  if (!changed) return edited;
  const out = await save();
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
}
