import type {
  ManualMergeChunk,
  ManualMergeSession,
} from "../../../shared/contracts";

export interface ConflictBlock {
  id: string;
  start: number;
  end: number;
  yours: string;
  theirs: string;
}

export type ChunkDecision =
  "unresolved" | "theirs" | "yours" | "both" | "theirsYours" | "yoursTheirs";

export const blocks = (value: string): ConflictBlock[] => {
  const pattern =
    /<<<<<<< P4DECK YOURS:(\d+)\r?\n([\s\S]*?)======= P4DECK\r?\n([\s\S]*?)>>>>>>> P4DECK THEIRS:\1(?:\r?\n)?/g;
  return [...value.matchAll(pattern)].map((match) => ({
    id: match[1],
    start: match.index,
    end: match.index + match[0].length,
    yours: match[2],
    theirs: match[3],
  }));
};

export const resolveManualMergeBlock = (
  value: string,
  index: number,
  kind: "yours" | "theirs" | "both" | "theirsYours" | "yoursTheirs",
) => {
  const block = blocks(value)[index];
  if (!block) return value;
  const replacement =
    kind === "yours"
      ? block.yours
      : kind === "theirs"
        ? block.theirs
        : kind === "theirsYours"
          ? `${block.theirs}${block.yours}`
          : `${block.yours}${block.theirs}`;
  return `${value.slice(0, block.start)}${replacement}${value.slice(block.end)}`;
};

export const resolveManualMergeBlockById = (
  value: string,
  conflictNumber: number,
  kind: "yours" | "theirs" | "both" | "theirsYours" | "yoursTheirs",
) => {
  const idx = blocks(value).findIndex((b) => Number(b.id) === conflictNumber);
  if (idx < 0) return value;
  return resolveManualMergeBlock(value, idx, kind);
};

export const splitDisplayLines = (text: string): string[] => {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const parts = normalized.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
};

export const deriveThreeWayFallbackChunks = (
  baseText: string,
  theirsText: string,
  yoursText: string,
): ManualMergeChunk[] => {
  const bLines = splitDisplayLines(baseText);
  const tLines = splitDisplayLines(theirsText);
  const yLines = splitDisplayLines(yoursText);
  const maxLen = Math.max(bLines.length, tLines.length, yLines.length);
  if (maxLen === 0) return [];

  const raw: ManualMergeChunk[] = [];
  let i = 0;
  let id = 1;
  while (i < maxLen) {
    const b = bLines[i];
    const t = tLines[i];
    const y = yLines[i];
    const isCommon = b === t && t === y;
    if (isCommon) {
      const start = i;
      while (i < maxLen && bLines[i] === tLines[i] && tLines[i] === yLines[i]) {
        i += 1;
      }
      const text = `${tLines.slice(start, i).join("\n")}\n`;
      raw.push({
        id: id++,
        kind: "common",
        base: text,
        theirs: text,
        yours: text,
        baseRange: [start + 1, i + 1],
        theirsRange: [start + 1, i + 1],
        yoursRange: [start + 1, i + 1],
      });
    } else {
      const start = i;
      while (
        i < maxLen &&
        !(bLines[i] === tLines[i] && tLines[i] === yLines[i])
      ) {
        i += 1;
      }
      const bSlice = bLines.slice(start, i);
      const tSlice = tLines.slice(start, i);
      const ySlice = yLines.slice(start, i);
      const bStr = bSlice.length ? `${bSlice.join("\n")}\n` : "";
      const tStr = tSlice.length ? `${tSlice.join("\n")}\n` : "";
      const yStr = ySlice.length ? `${ySlice.join("\n")}\n` : "";
      const kind =
        tStr === yStr
          ? "both"
          : yStr === bStr
            ? "theirs"
            : tStr === bStr
              ? "yours"
              : "conflict";
      raw.push({
        id: id++,
        kind,
        base: bStr,
        theirs: tStr,
        yours: yStr,
        baseRange: [start + 1, start + 1 + bSlice.length],
        theirsRange: [start + 1, start + 1 + tSlice.length],
        yoursRange: [start + 1, start + 1 + ySlice.length],
      });
    }
  }
  return raw;
};

export const deriveChunksFromSession = (
  session: ManualMergeSession,
): ManualMergeChunk[] => {
  if (session.chunks && session.chunks.length > 0) {
    return session.chunks;
  }
  const parsed = blocks(session.result);
  if (parsed.length === 0) {
    const computed = deriveThreeWayFallbackChunks(
      session.base,
      session.theirs,
      session.yours,
    );
    if (computed.length > 0) return computed;
    const bLines = splitDisplayLines(session.base).length;
    const tLines = splitDisplayLines(session.theirs).length;
    const yLines = splitDisplayLines(session.yours).length;
    return [
      {
        id: 1,
        kind: "common",
        base: session.base,
        theirs: session.theirs,
        yours: session.result,
        baseRange: [1, 1 + bLines],
        theirsRange: [1, 1 + tLines],
        yoursRange: [1, 1 + yLines],
      },
    ];
  }
  const chunks: ManualMergeChunk[] = [];
  let cursor = 0;
  let id = 1;
  let tLine = 1;
  let yLine = 1;
  for (const block of parsed) {
    if (block.start > cursor) {
      const common = session.result.slice(cursor, block.start);
      const count = splitDisplayLines(common).length;
      chunks.push({
        id: id++,
        kind: "common",
        base: common,
        theirs: common,
        yours: common,
        baseRange: [tLine, tLine + count],
        theirsRange: [tLine, tLine + count],
        yoursRange: [yLine, yLine + count],
      });
      tLine += count;
      yLine += count;
    }
    const tCount = splitDisplayLines(block.theirs).length;
    const yCount = splitDisplayLines(block.yours).length;
    chunks.push({
      id: id++,
      kind: "conflict",
      base: "",
      theirs: block.theirs,
      yours: block.yours,
      baseRange: [tLine, tLine],
      theirsRange: [tLine, tLine + tCount],
      yoursRange: [yLine, yLine + yCount],
    });
    tLine += tCount;
    yLine += yCount;
    cursor = block.end;
  }
  if (cursor < session.result.length) {
    const tail = session.result.slice(cursor);
    const count = splitDisplayLines(tail).length;
    chunks.push({
      id: id++,
      kind: "common",
      base: tail,
      theirs: tail,
      yours: tail,
      baseRange: [tLine, tLine + count],
      theirsRange: [tLine, tLine + count],
      yoursRange: [yLine, yLine + count],
    });
  }
  return chunks;
};

export const defaultDecisionForChunk = (
  chunk: ManualMergeChunk,
): ChunkDecision =>
  chunk.kind === "conflict"
    ? "unresolved"
    : chunk.kind === "theirs"
      ? "theirs"
      : "yours";

export const synthesizeFromChunks = (
  chunks: ManualMergeChunk[],
  decisions: Record<number, ChunkDecision>,
  lineEnding: string,
): string => {
  let conflictNumber = 0;
  let output = "";
  const ensureTrailingLf = (text: string) =>
    text.length > 0 && !text.endsWith("\n") ? `${text}\n` : text;
  const appendPart = (part: string) => {
    if (!part) return;
    if (output.length > 0 && !output.endsWith("\n")) {
      output += "\n";
    }
    output += part;
  };

  for (const chunk of chunks) {
    const decision = decisions[chunk.id] ?? defaultDecisionForChunk(chunk);
    if (chunk.kind === "conflict") {
      conflictNumber += 1;
    }
    if (decision === "theirs") {
      appendPart(chunk.theirs);
    } else if (decision === "yours" || decision === "both") {
      appendPart(chunk.yours);
    } else if (decision === "theirsYours") {
      appendPart(ensureTrailingLf(chunk.theirs) + chunk.yours);
    } else if (decision === "yoursTheirs") {
      appendPart(ensureTrailingLf(chunk.yours) + chunk.theirs);
    } else {
      appendPart(
        `<<<<<<< P4DECK YOURS:${conflictNumber}\n` +
          ensureTrailingLf(chunk.yours) +
          "======= P4DECK\n" +
          ensureTrailingLf(chunk.theirs) +
          `>>>>>>> P4DECK THEIRS:${conflictNumber}\n`,
      );
    }
  }
  if (lineEnding === "CRLF") {
    output = output.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  }
  return output;
};

/** Context lines kept visible at the top and bottom of folded common chunks. */
export const COMMON_CONTEXT_LINES = 3;
export const COMMON_FOLD_THRESHOLD = COMMON_CONTEXT_LINES * 2 + 2;

export interface VisibleCommonSlice {
  headIndices: number[];
  hiddenCount: number;
  tailIndices: number[];
}

export const sliceCommonChunkIndices = (
  lineCount: number,
  expanded: boolean,
): VisibleCommonSlice => {
  if (expanded || lineCount <= COMMON_FOLD_THRESHOLD) {
    return {
      headIndices: Array.from({ length: lineCount }, (_, i) => i),
      hiddenCount: 0,
      tailIndices: [],
    };
  }
  return {
    headIndices: Array.from({ length: COMMON_CONTEXT_LINES }, (_, i) => i),
    hiddenCount: lineCount - COMMON_CONTEXT_LINES * 2,
    tailIndices: Array.from(
      { length: COMMON_CONTEXT_LINES },
      (_, i) => lineCount - COMMON_CONTEXT_LINES + i,
    ),
  };
};

export interface ChunkResultRange {
  chunkId: number;
  kind: ManualMergeChunk["kind"];
  decision: ChunkDecision;
  startLine: number; // 0-based line index in Result
  lineCount: number;
}

export const computeChunkResultRanges = (
  chunks: ManualMergeChunk[],
  decisions: Record<number, ChunkDecision>,
): ChunkResultRange[] => {
  let cursor = 0;
  return chunks.map((c) => {
    const d = decisions[c.id] ?? defaultDecisionForChunk(c);
    let count = 0;
    if (d === "theirs") {
      count = splitDisplayLines(c.theirs).length;
    } else if (d === "yours" || d === "both") {
      count = splitDisplayLines(c.yours).length;
    } else if (d === "theirsYours" || d === "yoursTheirs") {
      count =
        splitDisplayLines(c.theirs).length + splitDisplayLines(c.yours).length;
    } else {
      count =
        3 +
        splitDisplayLines(c.yours).length +
        splitDisplayLines(c.theirs).length;
    }
    const range: ChunkResultRange = {
      chunkId: c.id,
      kind: c.kind,
      decision: d,
      startLine: cursor,
      lineCount: count,
    };
    cursor += count;
    return range;
  });
};
