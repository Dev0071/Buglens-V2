/**
 * Parse a V8 (Node/Chrome) stack trace pasted into an issue or log.
 */

export interface ParsedStack {
  type: string;
  value: string;
  /** Newest first, as printed by V8. */
  frames: Array<{ path: string; line: number; column: number; fn: string | null }>;
}

const HEADER = /^\s*(?:Uncaught\s+)?((?:[A-Z][A-Za-z]*)?Error)(?: \[[A-Z0-9_]+\])?: (.+?)\s*$/;
const FRAME_WITH_FN = /^\s*at (?:async )?(?:new )?(.+?) \((.+?):(\d+):(\d+)\)\s*$/;
const FRAME_BARE = /^\s*at (?:async )?(.+?):(\d+):(\d+)\s*$/;
/** Any "at ..." line, including ones without a location like "at Array.every (native)". */
const ANY_FRAME = /^\s*at\s/;

export function parseStack(text: string): ParsedStack | null {
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(HEADER);
    if (!header) continue;
    const frames: ParsedStack["frames"] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const withFn = lines[j].match(FRAME_WITH_FN);
      const bare = withFn ? null : lines[j].match(FRAME_BARE);
      if (withFn) {
        frames.push({ fn: withFn[1], path: withFn[2], line: +withFn[3], column: +withFn[4] });
      } else if (bare) {
        frames.push({ fn: null, path: bare[1], line: +bare[2], column: +bare[3] });
      } else if (ANY_FRAME.test(lines[j])) {
        continue; // a frame without a file location: skip it, keep reading
      } else if (frames.length > 0 || j > i + 3) {
        break;
      }
    }
    if (frames.length >= 2) return { type: header[1], value: header[2], frames };
  }
  return null;
}

/** The identifier an error names: "reading 'x'" -> x, "a.b is not a function" -> b. */
export function namedIdentifier(message: string): string | null {
  const reading = message.match(/reading '([^']+)'/) ?? message.match(/property '([^']+)'/);
  if (reading) return reading[1];
  const notFn = message.match(/([A-Za-z_$][\w$]*)(?:\(\.\.\.\))? is not (?:a function|iterable|a constructor|defined)/);
  return notFn ? notFn[1] : null;
}


/**
 * Does the code line plausibly be where this error was raised? Either it
 * mentions the identifier the error names, or it throws and quotes the
 * message's fixed text.
 */
export function crashLineMatches(line: string, message: string): boolean {
  const ident = namedIdentifier(message);
  if (ident) return line.includes(ident);
  if (!/\bthrow\b|new \w*Error\(/.test(line)) return false;
  const words = message.split(/\s+/).filter((w) => /^[A-Za-z]{3,}$/.test(w)).slice(0, 3);
  return words.length > 0 && words.every((w) => line.includes(w));
}
