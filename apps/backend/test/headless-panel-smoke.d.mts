interface Planned {
  key: string;
  label: string;
  kind: 'panel' | 'route' | 'subtab';
  hostOf: string;
  showKey: string;
  adminOnly: boolean;
  perm: string;
  rootClass: string;
}
interface Actual { opened: number; consoleErrorCount: number; at?: string }
interface Verdict { code: number; firstRun: boolean; raised: boolean; regressions: string[] }
export function planPanels(src: string): Planned[];
export function applyRatchet(file: string, actual: Actual): Verdict;
export function judgeRatchet(baseline: Actual | null, actual: Actual): Verdict;
export function readBaseline(file?: string): Actual | null;
export const BASELINE_FILE: string;
