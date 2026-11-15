import { getSarabunBoldBytes, getSarabunRegularBytes } from '../assets/fonts/sarabunFonts.js';

const stripControlChars = (input) => {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) continue;
    if ((code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || code === 0xfeff) continue;
    out += ch;
  }
  return out;
};

/**
 * Normalize line breaks and strip control characters that lack glyphs in embedded PDF fonts.
 * When an embedded font instance is provided, also replaces any unsupported glyphs with '?'
 * so page.drawText never throws on unexpected Unicode symbols.
 */
export const sanitizePdfText = (text, fallback = '-', font = null) => {
  if (text === null || text === undefined) return fallback;
  const cleaned = stripControlChars(String(text).replace(/\r\n|\r|\n|\t/g, ' ')).trim();
  if (!cleaned) return fallback;
  if (!font || typeof font.encodeText !== 'function') return cleaned;

  try {
    font.encodeText(cleaned);
    return cleaned;
  } catch {
    let safe = '';
    for (const ch of cleaned) {
      try {
        font.encodeText(ch);
        safe += ch;
      } catch {
        safe += '?';
      }
    }
    return safe.trim() || fallback;
  }
};

/**
 * Register @pdf-lib/fontkit and embed Sarabun Regular & Bold (OFL) with subsetting
 * so Thai and Latin text render cleanly in Cloudflare Workers and Node runtimes.
 */
export const embedThaiFonts = async (pdfDoc) => {
  const fontkitMod = await import('@pdf-lib/fontkit');
  const fontkit = fontkitMod.default ?? fontkitMod;
  pdfDoc.registerFontkit(fontkit);
  const font = await pdfDoc.embedFont(getSarabunRegularBytes(), { subset: true });
  const fontBold = await pdfDoc.embedFont(getSarabunBoldBytes(), { subset: true });
  return { font, fontBold };
};
