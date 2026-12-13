// SPDX-License-Identifier: Apache-2.0
import PDFDocument from 'pdfkit';
import * as fontkit from 'fontkit';
import { DrawingOp, IdDocumentDrawing, IdDocumentInput, layoutIdDocument } from './id-document';

/**
 * The printed ID document as PDF (ADR-0005 s.3).
 *
 * Written from the same drawing the SVG is written from, so the two formats show the same
 * fields, in the same places, around the same QR. Nothing about the document is decided
 * here; this only turns drawing operations into PDF ones.
 *
 * What PDF adds is a font. A PDF has to carry the shapes of the letters it prints, and the
 * fourteen fonts every PDF reader has cover Latin-1 and nothing else: set in one of them, a
 * name with a hooked letter prints as a different name or as a blank. So a font is always
 * embedded -- the one shipped with the software, or the jurisdiction's own -- and a document
 * is REFUSED if it would print a character that font has no shape for. A resident's name set
 * wrongly on their identity document is not a rendering defect to be noticed at the counter.
 */

/** The fonts a document is set in. Buffers of TrueType or OpenType data. */
export interface IdDocumentFonts {
  regular: Buffer;
  /** For the heading and the field values. Absent, everything is set in `regular`. */
  bold?: Buffer;
}

/** Thrown when the document cannot be set correctly. Never a partly-right document. */
export class IdDocumentFontError extends Error {
  constructor(
    readonly code: 'ID_DOCUMENT_GLYPH_MISSING' | 'ID_DOCUMENT_FONT_INVALID' | 'ID_DOCUMENT_IMAGE_INVALID',
    message: string,
    /** The characters the font cannot print, when that is why. Never the text they came from. */
    readonly missing: string[] = [],
  ) {
    super(message);
    this.name = 'IdDocumentFontError';
  }
}

export interface RenderedIdDocumentPdf {
  pdf: Buffer;
  /** Exactly what the printed QR encodes. */
  qrPayload: string;
  /** The fields that were printed, in order. */
  printed: string[];
}

/** CSS pixels at 96 per inch, to PDF points at 72. */
const PX_TO_PT = 0.75;

interface OpenedFont {
  hasGlyphForCodePoint(codePoint: number): boolean;
}

function openFont(data: Buffer, which: string): OpenedFont {
  try {
    const font = fontkit.create(data) as unknown as OpenedFont | { fonts: OpenedFont[] };
    // A collection holds several faces; which one a jurisdiction meant cannot be guessed.
    if ('fonts' in font) throw new Error('a font collection, not a single font');
    return font;
  } catch (e) {
    throw new IdDocumentFontError(
      'ID_DOCUMENT_FONT_INVALID',
      `the ${which} font for the ID document could not be read as a TrueType or OpenType font: ${(e as Error).message}`,
    );
  }
}

/** Refuse fonts that cannot be read, where they are loaded and not where they are first used. */
export function assertIdDocumentFonts(fonts: IdDocumentFonts): void {
  openFont(fonts.regular, 'regular');
  if (fonts.bold) openFont(fonts.bold, 'bold');
}

/**
 * The characters of `text` the font has no shape for. Whitespace is not drawn and is not
 * asked about.
 */
function missingGlyphs(font: OpenedFont, text: string): string[] {
  const missing = new Set<string>();
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (!font.hasGlyphForCodePoint(ch.codePointAt(0)!)) missing.add(ch);
  }
  return [...missing];
}

function imageBuffer(op: Extract<DrawingOp, { kind: 'image' }>): Buffer | null {
  // PDF embeds JPEG and PNG. An SVG logo cannot be placed, which configuration load refuses
  // for a jurisdiction that prints PDF; reaching here with one, it is left out, not guessed at.
  if (op.image.mime !== 'image/jpeg' && op.image.mime !== 'image/png') return null;
  return Buffer.from(op.image.data, 'base64');
}

/** Write a laid-out document as PDF. */
export function drawingToPdf(
  drawing: IdDocumentDrawing,
  fonts: IdDocumentFonts,
  opts: { compress?: boolean; createdAt?: Date } = {},
): Promise<Buffer> {
  const regular = openFont(fonts.regular, 'regular');
  const bold = fonts.bold ? openFont(fonts.bold, 'bold') : regular;

  // Checked before a single byte is written: every text, against the face it will be set in.
  const missing = new Set<string>();
  for (const op of drawing.ops) {
    if (op.kind !== 'text') continue;
    for (const ch of missingGlyphs(op.weight === 'normal' ? regular : bold, op.text)) missing.add(ch);
  }
  if (missing.size > 0) {
    throw new IdDocumentFontError(
      'ID_DOCUMENT_GLYPH_MISSING',
      `the ID document font has no shape for ${missing.size} character(s) this document would print; ` +
        'configure idDocument.font with a font that covers the script, or print the SVG document',
      [...missing],
    );
  }

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: [drawing.width * PX_TO_PT, drawing.height * PX_TO_PT],
      margin: 0,
      compress: opts.compress ?? true,
      autoFirstPage: true,
      info: {
        Title: drawing.label,
        // Fixed when the caller fixes it, so a test can compare two renders.
        CreationDate: opts.createdAt ?? new Date(),
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    // A stored photograph is checked by its first bytes when it is captured, which says what
    // kind of file it claims to be and not that it can be decoded. One that cannot is refused
    // here by name, and the document is not printed without it or with a blank in its place.
    const place = (data: Buffer, draw: () => void) => {
      try {
        draw();
      } catch (e) {
        throw new IdDocumentFontError(
          'ID_DOCUMENT_IMAGE_INVALID',
          `an image for the ID document could not be decoded (${data.length} bytes): ${(e as Error).message}`,
        );
      }
    };

    try {
      doc.registerFont('regular', fonts.regular);
      doc.registerFont('bold', fonts.bold ?? fonts.regular);
      // The drawing is in CSS pixels; scaling once here keeps every coordinate below the same
      // number the SVG uses.
      doc.scale(PX_TO_PT);

      for (const op of drawing.ops) {
        switch (op.kind) {
          case 'rect':
            doc.rect(op.x, op.y, op.width, op.height).fill(op.fill);
            break;
          case 'image': {
            const data = imageBuffer(op);
            if (!data) break;
            if (op.fit === 'slice') {
              // Fill the box and crop to it, as `preserveAspectRatio: slice` does.
              doc.save();
              doc.rect(op.x, op.y, op.width, op.height).clip();
              place(data, () =>
                doc.image(data, op.x, op.y, {
                  cover: [op.width, op.height],
                  align: 'center',
                  valign: 'center',
                }),
              );
              doc.restore();
            } else {
              place(data, () =>
                doc.image(data, op.x, op.y, {
                  fit: [op.width, op.height],
                  align: 'center',
                  valign: 'center',
                }),
              );
            }
            break;
          }
          case 'text': {
            doc.font(op.weight === 'normal' ? 'regular' : 'bold').fillColor(op.fill);
            const spacing = op.letterSpacing ?? 0;
            // Real metrics are available here, so the line is measured, and made smaller when
            // it would run past its width. Smaller, not narrower: squeezed letters on an
            // identity document read as tampering.
            let size = op.size;
            doc.fontSize(size);
            const measured = doc.widthOfString(op.text, {
              characterSpacing: spacing,
            });
            if (measured > op.maxWidth) {
              size = (size * op.maxWidth) / measured;
              doc.fontSize(size);
            }
            const width = doc.widthOfString(op.text, {
              characterSpacing: spacing,
            });
            const x = op.anchor === 'middle' ? op.x - width / 2 : op.x;
            doc.text(op.text, x, op.y, {
              lineBreak: false,
              baseline: 'alphabetic',
              characterSpacing: spacing,
            });
            break;
          }
          case 'qr': {
            const total = op.modules + op.quiet * 2;
            const unit = op.side / total;
            doc.rect(op.x, op.y, op.side, op.side).fill('#ffffff');
            // One module, one square, all filled together: vector, so it stays sharp at any
            // print size, exactly as the SVG path does.
            for (let i = 0; i < op.dark.length; i++) {
              if (!op.dark[i]) continue;
              const col = (i % op.modules) + op.quiet;
              const row = Math.floor(i / op.modules) + op.quiet;
              doc.rect(op.x + col * unit, op.y + row * unit, unit, unit);
            }
            doc.fill('#000000');
            break;
          }
        }
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

/** Lay the document out and write it as PDF. */
export async function renderIdDocumentPdf(
  input: IdDocumentInput,
  fonts: IdDocumentFonts,
  opts: { compress?: boolean; createdAt?: Date } = {},
): Promise<RenderedIdDocumentPdf> {
  const drawing = layoutIdDocument(input);
  return {
    pdf: await drawingToPdf(drawing, fonts, opts),
    qrPayload: drawing.qrPayload,
    printed: drawing.printed,
  };
}
