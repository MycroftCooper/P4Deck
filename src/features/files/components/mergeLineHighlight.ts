export type SyntaxTokenKind =
  "plain" | "keyword" | "string" | "comment" | "number" | "type";

export interface HighlightedSegment {
  text: string;
  syntax: SyntaxTokenKind;
  diffChanged: boolean;
}

const KEYWORDS = new Set([
  // JS / TS
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
  // Rust / C++ / C# / Go / Python / Lua / Shader
  "crate",
  "def",
  "elif",
  "end",
  "extern",
  "fn",
  "func",
  "impl",
  "local",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "namespace",
  "None",
  "override",
  "pass",
  "pub",
  "ref",
  "Self",
  "self",
  "struct",
  "then",
  "trait",
  " True",
  "False",
  "unsafe",
  "use",
  "using",
  "virtual",
  "where",
]);

const TYPES = new Set([
  "any",
  "bool",
  "boolean",
  "char",
  "double",
  "f32",
  "f64",
  "float",
  "i16",
  "i32",
  "i64",
  "i8",
  "int",
  "isize",
  "never",
  "number",
  "object",
  "Option",
  "Result",
  "short",
  "str",
  "String",
  "string",
  "symbol",
  "u16",
  "u32",
  "u64",
  "u8",
  "uint",
  "unknown",
  "usize",
  "Vec",
]);

const TOKEN_PATTERN =
  /(\/\/.*$|#.*$|--.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export interface SyntaxSpan {
  start: number;
  end: number;
  kind: SyntaxTokenKind;
}

const syntaxLineCache = new Map<string, SyntaxSpan[]>();
const MAX_SYNTAX_CACHE = 4096;

export function tokenizeSyntaxLine(line: string): SyntaxSpan[] {
  if (!line) return [];
  // Avoid regex scanning on unusually long minified lines
  if (line.length > 1000) {
    return [{ start: 0, end: line.length, kind: "plain" }];
  }
  const cached = syntaxLineCache.get(line);
  if (cached) return cached;
  const spans: SyntaxSpan[] = [];
  let cursor = 0;
  for (const match of line.matchAll(TOKEN_PATTERN)) {
    const start = match.index ?? 0;
    const text = match[0];
    const end = start + text.length;
    if (start > cursor) {
      spans.push({ start: cursor, end: start, kind: "plain" });
    }
    let kind: SyntaxTokenKind = "plain";
    if (
      text.startsWith("//") ||
      text.startsWith("#") ||
      text.startsWith("--") ||
      text.startsWith("/*")
    ) {
      kind = "comment";
    } else if (
      text.startsWith('"') ||
      text.startsWith("'") ||
      text.startsWith("`")
    ) {
      kind = "string";
    } else if (/^(?:0x[0-9a-fA-F_]+|\d)/.test(text)) {
      kind = "number";
    } else if (KEYWORDS.has(text)) {
      kind = "keyword";
    } else if (TYPES.has(text) || /^[A-Z][A-Za-z0-9_]*$/.test(text)) {
      kind = "type";
    }
    spans.push({ start, end, kind });
    cursor = end;
  }
  if (cursor < line.length) {
    spans.push({ start: cursor, end: line.length, kind: "plain" });
  }
  if (syntaxLineCache.size >= MAX_SYNTAX_CACHE) {
    syntaxLineCache.clear();
  }
  syntaxLineCache.set(line, spans);
  return spans;
}

function splitDiffTokens(line: string): string[] {
  return (
    line.match(
      /\s+|[A-Za-z0-9_\u4e00-\u9fa5]+|[^\sA-Za-z0-9_\u4e00-\u9fa5]/g,
    ) ?? []
  );
}

export interface ChangedCharRange {
  start: number;
  end: number;
}

/**
 * Computes character ranges `[start, end)` that differ between `leftLine` and
 * `rightLine` using token-level prefix/suffix trimming + bounded LCS.
 */
export function computeIntraLineDiffRanges(
  leftLine: string | undefined,
  rightLine: string | undefined,
): { left: ChangedCharRange[]; right: ChangedCharRange[] } {
  if (leftLine === undefined && rightLine === undefined) {
    return { left: [], right: [] };
  }
  if (leftLine === undefined) {
    return {
      left: [],
      right: rightLine ? [{ start: 0, end: rightLine.length }] : [],
    };
  }
  if (rightLine === undefined) {
    return {
      left: leftLine ? [{ start: 0, end: leftLine.length }] : [],
      right: [],
    };
  }
  if (leftLine === rightLine) {
    return { left: [], right: [] };
  }
  const aTokens = splitDiffTokens(leftLine);
  const bTokens = splitDiffTokens(rightLine);
  let prefix = 0;
  while (
    prefix < aTokens.length &&
    prefix < bTokens.length &&
    aTokens[prefix] === bTokens[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < aTokens.length - prefix &&
    suffix < bTokens.length - prefix &&
    aTokens[aTokens.length - 1 - suffix] ===
      bTokens[bTokens.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = aTokens.slice(prefix, aTokens.length - suffix);
  const bMid = bTokens.slice(prefix, bTokens.length - suffix);

  const aChangedFlags = new Array<boolean>(aTokens.length).fill(false);
  const bChangedFlags = new Array<boolean>(bTokens.length).fill(false);

  if (aMid.length * bMid.length <= 2500) {
    const dp: number[][] = Array.from({ length: aMid.length + 1 }, () =>
      new Array<number>(bMid.length + 1).fill(0),
    );
    for (let i = aMid.length - 1; i >= 0; i -= 1) {
      for (let j = bMid.length - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i][j] = 1 + dp[i + 1][j + 1];
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < aMid.length && j < bMid.length) {
      if (aMid[i] === bMid[j]) {
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        aChangedFlags[prefix + i] = true;
        i += 1;
      } else {
        bChangedFlags[prefix + j] = true;
        j += 1;
      }
    }
    while (i < aMid.length) {
      aChangedFlags[prefix + i] = true;
      i += 1;
    }
    while (j < bMid.length) {
      bChangedFlags[prefix + j] = true;
      j += 1;
    }
  } else {
    for (let i = 0; i < aMid.length; i += 1) aChangedFlags[prefix + i] = true;
    for (let j = 0; j < bMid.length; j += 1) bChangedFlags[prefix + j] = true;
  }

  const flagsToRanges = (
    tokens: string[],
    flags: boolean[],
  ): ChangedCharRange[] => {
    const ranges: ChangedCharRange[] = [];
    let offset = 0;
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const len = tokens[idx].length;
      if (flags[idx] && len > 0) {
        const prev = ranges[ranges.length - 1];
        if (prev && prev.end === offset) {
          prev.end = offset + len;
        } else {
          ranges.push({ start: offset, end: offset + len });
        }
      }
      offset += len;
    }
    return ranges;
  };

  return {
    left: flagsToRanges(aTokens, aChangedFlags),
    right: flagsToRanges(bTokens, bChangedFlags),
  };
}

/**
 * Combines syntax spans and intra-line changed character ranges into flat
 * renderable segments for a single line.
 */
export function buildHighlightedSegments(
  line: string,
  changedRanges: ChangedCharRange[],
): HighlightedSegment[] {
  if (!line) return [];
  const syntaxSpans = tokenizeSyntaxLine(line);
  const boundaries = new Set<number>([0, line.length]);
  for (const s of syntaxSpans) {
    boundaries.add(s.start);
    boundaries.add(s.end);
  }
  for (const r of changedRanges) {
    boundaries.add(Math.max(0, Math.min(line.length, r.start)));
    boundaries.add(Math.max(0, Math.min(line.length, r.end)));
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  const segments: HighlightedSegment[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (end <= start) continue;
    const syntax =
      syntaxSpans.find((s) => s.start <= start && s.end >= end)?.kind ??
      "plain";
    const diffChanged = changedRanges.some(
      (r) => r.start <= start && r.end >= end,
    );
    const prev = segments[segments.length - 1];
    if (prev && prev.syntax === syntax && prev.diffChanged === diffChanged) {
      prev.text += line.slice(start, end);
    } else {
      segments.push({
        text: line.slice(start, end),
        syntax,
        diffChanged,
      });
    }
  }
  return segments;
}
