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
 * The document is SVG. It prints at any size from any browser or card-printing workflow, the
 * QR is vector and stays sharp, and names are set in whatever font the printing machine has
 * for them. A PDF built on the standard PDF fonts cannot set a name outside Latin-1 at all --
 * the hooked letters of Hausa among them -- without shipping a font, and this ships none.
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

/**
 * The QR as one vector path. Drawn from the module matrix so it scales without blurring,
 * with the four-module quiet zone the symbol needs to be found by a cheap camera.
 */
function qrSymbol(payload: string, mode: 'full' | 'pointer', x: number, y: number, side: number): string {
  // Same error-correction levels as `encodeCredentialQr`, so the printed symbol is the one
  // that encoder would have produced for this payload.
  const qr = QRCode.create(payload, { errorCorrectionLevel: mode === 'full' ? 'M' : 'Q' });
  const n = qr.modules.size;
  const quiet = 4;
  let d = '';
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (qr.modules.get(row, col)) d += `M${col + quiet} ${row + quiet}h1v1h-1z`;
    }
  }
  const total = n + quiet * 2;
  return (
    `<svg x="${round(x)}" y="${round(y)}" width="${round(side)}" height="${round(side)}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#ffffff"/><path d="${d}" fill="#000000"/></svg>`
  );
}

/** Set one line of text, squeezed to fit `maxWidth` when it would otherwise run past it. */
function line(
  text: string,
  x: number,
  y: number,
  size: number,
  maxWidth: number,
  attrs: string,
): string {
  // No font metrics are available here, so the width is an estimate, deliberately a wide
  // one: a line that is squeezed slightly early is legible, one that runs off the card is not.
  const estimated = text.length * size * 0.6;
  const fit = estimated > maxWidth ? ` textLength="${round(maxWidth)}" lengthAdjust="spacingAndGlyphs"` : '';
  return `<text x="${round(x)}" y="${round(y)}" font-size="${round(size)}" ${attrs}${fit}>${esc(text)}</text>`;
}

/**
 * Render the document. Pure: the same input gives the same SVG, and nothing is read from
 * anywhere but the input.
 */
export function renderIdDocument(input: IdDocumentInput): RenderedIdDocument {
  const { layout } = input;
  const [width, height] = layout.size;
  const pad = width * 0.06;
  const inner = width - pad * 2;
  const font = `font-family="'Noto Sans', 'DejaVu Sans', Arial, sans-serif"`;
  const parts: string[] = [];

  parts.push(`<rect width="${width}" height="${height}" fill="#ffffff"/>`);

  // Header band: the logo, then who issued it.
  const band = height * 0.14;
  parts.push(`<rect width="${width}" height="${round(band)}" fill="${esc(layout.palette.primary)}"/>`);
  parts.push(`<rect y="${round(band)}" width="${width}" height="${round(height * 0.012)}" fill="${esc(layout.palette.accent)}"/>`);
  let headingX = pad;
  if (input.logo) {
    const side = band * 0.72;
    parts.push(
      `<image x="${round(pad)}" y="${round((band - side) / 2)}" width="${round(side)}" height="${round(side)}" ` +
        `preserveAspectRatio="xMidYMid meet" href="data:${esc(input.logo.mime)};base64,${input.logo.data}"/>`,
    );
    headingX = pad + side + pad * 0.5;
  }
  parts.push(
    line(layout.title ?? input.issuerName, headingX, band * 0.6, band * 0.26, width - headingX - pad, `${font} font-weight="700" fill="#ffffff"`),
  );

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
    parts.push(
      `<image x="${round(pad)}" y="${round(y)}" width="${round(portraitSide)}" height="${round(portraitSide * 1.25)}" ` +
        `preserveAspectRatio="xMidYMid slice" href="data:${esc(input.portrait.mime)};base64,${input.portrait.data}"/>`,
    );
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
    const label =
      layout.labels?.[key] ??
      input.attributeLabels?.[key] ??
      (DEFAULT_LABELS as Record<string, string>)[key] ??
      key;
    printable.push({ key, label, value });
  }
  const available = qrY - y - height * 0.02;
  const rowHeight = printable.length ? Math.min(height * 0.075, available / printable.length) : 0;
  const labelSize = rowHeight * 0.3;
  const valueSize = rowHeight * 0.44;
  for (const field of printable) {
    parts.push(line(field.label.toUpperCase(), textX, y + labelSize, labelSize, textWidth, `${font} fill="#555555" letter-spacing="0.5"`));
    parts.push(line(field.value, textX, y + labelSize + valueSize * 1.1, valueSize, textWidth, `${font} font-weight="600" fill="#111111"`));
    y += rowHeight;
  }

  parts.push(qrSymbol(input.qrPayload, input.qrMode, (width - qrSide) / 2, qrY, qrSide));

  let footerY = height - pad - footerHeight + footerSize * 1.2;
  for (const text of layout.footer) {
    parts.push(
      line(text, width / 2, footerY, footerSize, inner, `${font} fill="#444444" text-anchor="middle"`),
    );
    footerY += footerSize * 1.5;
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(layout.title ?? input.issuerName)}">` +
    parts.join('') +
    `</svg>`;
  return { svg, qrPayload: input.qrPayload, printed: printable.map((p) => p.key) };
}
