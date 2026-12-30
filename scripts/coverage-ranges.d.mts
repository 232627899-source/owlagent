export const MEASUREMENT_VERSION: number;

export interface CoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface CoverageFunction {
  functionName: string;
  ranges: CoverageRange[];
}

export interface CoverageSourceMapCache {
  url?: string | null;
  lineLengths?: number[];
  data?: {
    sourceRoot?: string;
    sources?: string[];
    sourcesContent?: Array<string | null | undefined>;
    mappings?: string;
  };
}

export function normalizeCoverageEntry(
  entry: { functions?: CoverageFunction[] } | null | undefined,
  sourceMapCache: CoverageSourceMapCache | null | undefined,
  sourceText: string,
  selectedSourceIndex?: number,
): CoverageFunction[];

export function mergeCoverageFunctions(
  functions: readonly CoverageFunction[],
  sourceText?: string,
): Array<{ startOffset: number; endOffset: number }>;
