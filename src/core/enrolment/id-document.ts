// SPDX-License-Identifier: Apache-2.0
import QRCode from 'qrcode';

/**
 * The printed ID document: a slip or card a resident walks out with (ADR-0005 s.3).
 *
 * Layout, palette, logo, field list, labels and footer are the jurisdiction's. The one thing
 * that is not: **the QR on it is the credential.** It is the same payload
 * `core/offline/qr.ts` produces -- the signed VC-JWT, or the pointer form when the credential
 * is too large for one code -- and never a block of the person's fields beside a "scan to
 * verify" link to the issuing server. That pattern makes the paper unverifiable when the
 * issuer is offline, and prints identity attributes in a form anything can read and nothing
 * can authenticate. Here the paper and the wallet verify by the same mechanism, so printing
 * cards does not build a second, weaker path that then has to be defended.
 *
 * The document is laid out once, as a list of drawing operations, and then written in the
 * format the jurisdiction chose: SVG here, PDF in `id-document-pdf.ts`. Both draw the same
 * operations, so the two cannot drift into showing different things. SVG prints from any
 * browser in whatever font the printing machine has. PDF embeds a font, because the standard
 * PDF fonts cannot set a name outside Latin-1 at all -- the hooked letters of Hausa among
 * them -- and a document that prints a person's name wrongly is worse than none.
 */

/** Fields every deployment has, taken from the resident's record. */
export const ID_DOCUMENT_RECORD_FIELDS = [
  'residentId',
  'fullName',
  'givenName',
  'familyName',
  'dateOfBirth',
  'gender',
  'subnationalUnit',
] as const;
export type IdDocumentRecordField = (typeof ID_DOCUMENT_RECORD_FIELDS)[number];

const DEFAULT_LABELS: Record<IdDocumentRecordField, string> = {
  residentId: 'Resident ID',
  fullName: 'Name',
  givenName: 'Given name',
  familyName: 'Family name',
  dateOfBirth: 'Date of birth',
  gender: 'Gender',
  subnationalUnit: 'Jurisdiction',
};

export interface IdDocumentLayout {
  /** Width and height, in CSS pixels at 96 per inch. */
  size: [number, number];
  palette: { primary: string; accent: string };
  /** Record fields and declared attribute keys, in the order they are printed. */
  fields: string[];
  /** What each field is called on the document. Absent, the built-in or declared label. */
  labels?: Record<string, string>;
  /** The heading. Absent, the issuer's name. */
  title?: string;
  footer: string[];
  /** Print the stored portrait. Only meaningful where one is stored. */
  showPortrait?: boolean;
}

export interface EmbeddedImage {
  mime: string;
  /** Base64. */
  data: string;
}

export interface IdDocumentInput {
  layout: IdDocumentLayout;
  issuerName: string;
  /** The record fields, by name. A field with no value is not printed. */
  record: Partial<Record<IdDocumentRecordField, string>>;
  /** Declared attributes held for this resident, and what the jurisdiction calls each. */
  attributes?: Record<string, string>;
  attributeLabels?: Record<string, string>;
  /** The payload from `encodeCredentialQr`: the credential, or its pointer form. */
  qrPayload: string;
  qrMode: 'full' | 'pointer';
  portrait?: EmbeddedImage;
  logo?: EmbeddedImage;
}

/** One thing to draw. Coordinates are in the layout's own units, origin top-left. */
export type DrawingOp =
  | { kind: 'rect'; x: number; y: number; width: number; height: number; fill: string }
  | {
      kind: 'image';
      x: number;
      y: number;
      width: number;
      height: number;
      image: EmbeddedImage;
      /** `meet` shows all of it inside the box; `slice` fills the box and crops. */
      fit: 'meet' | 'slice';
    }
  | {
      kind: 'text';
      text: string;
      /** The anchor point, and the baseline. */
      x: number;
      y: number;
      size: number;
      /** The line is squeezed to this width when it would run past it. */
      maxWidth: number;
      weight: 'normal' | 'semibold' | 'bold';
      fill: string;
      anchor: 'start' | 'middle';
      letterSpacing?: number;
    }
  | {
      kind: 'qr';
      x: number;
      y: number;
      side: number;
      /** Modules per side, without the quiet zone. */
      modules: number;
      /** Row-major: whether each module is dark. */
      dark: boolean[];
      /** Quiet-zone width in modules, on every side. */
      quiet: number;
    };

/** A laid-out document, ready to be written in any format. */
export interface IdDocumentDrawing {
  width: number;
  height: number;
  /** What the document is, for a reader that cannot see it. */
  label: string;
  ops: DrawingOp[];
  /** Exactly what the QR encodes. */
  qrPayload: string;
  /** The fields that are printed, in order. */
  printed: string[];
}

export interface RenderedIdDocument {
  svg: string;
  /** Exactly what the printed QR encodes, so a caller can check it without a camera. */
  qrPayload: string;
  /** The fields that were printed, in order. */
  printed: string[];
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const round = (n: number) => Math.round(n * 100) / 100;

/** The quiet zone a QR symbol needs to be found by a cheap camera, in modules. */
const QR_QUIET_ZONE = 4;

/**
 * Lay the document out. Pure: the same input gives the same drawing, and nothing is read from
 * anywhere but the input. Every format is written from what this returns.
 */
export function layoutIdDocument(input: IdDocumentInput): IdDocumentDrawing {
  const { layout } = input;
  const [width, height] = layout.size;
  const pad = width * 0.06;
  const inner = width - pad * 2;
  const ops: DrawingOp[] = [];

  ops.push({ kind: 'rect', x: 0, y: 0, width, height, fill: '#ffffff' });

  // Header band: the logo, then who issued it.
  const band = height * 0.14;
  ops.push({ kind: 'rect', x: 0, y: 0, width, height: band, fill: layout.palette.primary });
  ops.push({ kind: 'rect', x: 0, y: band, width, height: height * 0.012, fill: layout.palette.accent });
  let headingX = pad;
  if (input.logo) {
    const side = band * 0.72;
    ops.push({ kind: 'image', x: pad, y: (band - side) / 2, width: side, height: side, image: input.logo, fit: 'meet' });
    headingX = pad + side + pad * 0.5;
  }
  const label = layout.title ?? input.issuerName;
  ops.push({
    kind: 'text', text: label, x: headingX, y: band * 0.6, size: band * 0.26,
    maxWidth: width - headingX - pad, weight: 'bold', fill: '#ffffff', anchor: 'start',
  });

  // The QR sits at the bottom, sized first so the fields know how much room is left.
  const footerSize = height * 0.022;
  const footerHeight = layout.footer.length * footerSize * 1.5;
  const qrSide = Math.min(inner * 0.62, height * 0.36);
  const qrY = height - pad - footerHeight - qrSide;

  let y = band + height * 0.05;
  const portraitSide = input.portrait && layout.showPortrait ? Math.min(inner * 0.34, height * 0.2) : 0;
  const textX = portraitSide ? pad + portraitSide + pad * 0.6 : pad;
  const textWidth = width - textX - pad;
  if (input.portrait && layout.showPortrait) {
    ops.push({ kind: 'image', x: pad, y, width: portraitSide, height: portraitSide * 1.25, image: input.portrait, fit: 'slice' });
  }

  // One label and one value per field, in the jurisdiction's order. A field with no value
  // is left off: a printed blank reads as "unknown", which is not what absent means.
  const printable: { key: string; label: string; value: string }[] = [];
  for (const key of layout.fields) {
    // Own properties only, and text only: a field named for something every object has
    // would otherwise print it.
    const own = (o: object | undefined) =>
      o && Object.prototype.hasOwnProperty.call(o, key) ? (o as Record<string, unknown>)[key] : undefined;
    const found = own(input.record) ?? own(input.attributes);
    const value = typeof found === 'string' ? found : undefined;
    if (!value) continue;
    const fieldLabel =
      layout.labels?.[key] ??
      input.attributeLabels?.[key] ??
      (DEFAULT_LABELS as Record<string, string>)[key] ??
      key;
    printable.push({ key, label: fieldLabel, value });
  }
  const available = qrY - y - height * 0.02;
  const rowHeight = printable.length ? Math.min(height * 0.075, available / printable.length) : 0;
  const labelSize = rowHeight * 0.3;
  const valueSize = rowHeight * 0.44;
  for (const field of printable) {
    ops.push({
      kind: 'text', text: field.label.toUpperCase(), x: textX, y: y + labelSize, size: labelSize,
      maxWidth: textWidth, weight: 'normal', fill: '#555555', anchor: 'start', letterSpacing: 0.5,
    });
    ops.push({
      kind: 'text', text: field.value, x: textX, y: y + labelSize + valueSize * 1.1, size: valueSize,
      maxWidth: textWidth, weight: 'semibold', fill: '#111111', anchor: 'start',
    });
    y += rowHeight;
  }

  // Same error-correction levels as `encodeCredentialQr`, so the printed symbol is the one
  // that encoder would have produced for this payload.
  const qr = QRCode.create(input.qrPayload, { errorCorrectionLevel: input.qrMode === 'full' ? 'M' : 'Q' });
  const modules = qr.modules.size;
  const dark: boolean[] = [];
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) dark.push(!!qr.modules.get(row, col));
  }
  ops.push({ kind: 'qr', x: (width - qrSide) / 2, y: qrY, side: qrSide, modules, dark, quiet: QR_QUIET_ZONE });

  let footerY = height - pad - footerHeight + footerSize * 1.2;
  for (const text of layout.footer) {
    ops.push({
      kind: 'text', text, x: width / 2, y: footerY, size: footerSize,
      maxWidth: inner, weight: 'normal', fill: '#444444', anchor: 'middle',
    });
    footerY += footerSize * 1.5;
  }

  return { width, height, label, ops, qrPayload: input.qrPayload, printed: printable.map((p) => p.key) };
}

const SVG_FONT = `font-family="'Noto Sans', 'DejaVu Sans', Arial, sans-serif"`;
const SVG_WEIGHT = { normal: '', semibold: ' font-weight="600"', bold: ' font-weight="700"' } as const;

function svgOf(op: DrawingOp): string {
  switch (op.kind) {
    case 'rect': {
      const at = (op.x ? ` x="${round(op.x)}"` : '') + (op.y ? ` y="${round(op.y)}"` : '');
      return `<rect${at} width="${round(op.width)}" height="${round(op.height)}" fill="${esc(op.fill)}"/>`;
    }
    case 'image':
      return (
        `<image x="${round(op.x)}" y="${round(op.y)}" width="${round(op.width)}" height="${round(op.height)}" ` +
        `preserveAspectRatio="xMidYMid ${op.fit}" href="data:${esc(op.image.mime)};base64,${op.image.data}"/>`
      );
    case 'text': {
      // No font metrics are available here, so the width is an estimate, deliberately a wide
      // one: a line squeezed slightly early is legible, one that runs off the card is not.
      const estimated = op.text.length * op.size * 0.6;
      const fit = estimated > op.maxWidth ? ` textLength="${round(op.maxWidth)}" lengthAdjust="spacingAndGlyphs"` : '';
      const attrs =
        `${SVG_FONT}${SVG_WEIGHT[op.weight]} fill="${esc(op.fill)}"` +
        (op.letterSpacing ? ` letter-spacing="${op.letterSpacing}"` : '') +
        (op.anchor === 'middle' ? ' text-anchor="middle"' : '');
      return `<text x="${round(op.x)}" y="${round(op.y)}" font-size="${round(op.size)}" ${attrs}${fit}>${esc(op.text)}</text>`;
    }
    case 'qr': {
      // One vector path, so the symbol scales without blurring.
      let d = '';
      for (let i = 0; i < op.dark.length; i++) {
        if (op.dark[i]) d += `M${(i % op.modules) + op.quiet} ${Math.floor(i / op.modules) + op.quiet}h1v1h-1z`;
      }
      const total = op.modules + op.quiet * 2;
      return (
        `<svg x="${round(op.x)}" y="${round(op.y)}" width="${round(op.side)}" height="${round(op.side)}" ` +
        `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
        `<rect width="${total}" height="${total}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>`
      );
    }
  }
}

/** Write a drawing as SVG. */
export function drawingToSvg(drawing: IdDocumentDrawing): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${drawing.width}" height="${drawing.height}" ` +
    `viewBox="0 0 ${drawing.width} ${drawing.height}" role="img" aria-label="${esc(drawing.label)}">` +
    drawing.ops.map(svgOf).join('') +
    `</svg>`
  );
}

/** Lay the document out and write it as SVG. */
export function renderIdDocument(input: IdDocumentInput): RenderedIdDocument {
  const drawing = layoutIdDocument(input);
  return { svg: drawingToSvg(drawing), qrPayload: drawing.qrPayload, printed: drawing.printed };
}
