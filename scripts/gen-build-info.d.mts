export declare function readmeNotes(md: string, maxDays?: number): Array<{ date: string; title: string; items: string[] }>;
export declare function gitCommit(cwd?: string): string;
export declare function buildInfo(readmeText: string, commit: string, now?: Date): { commit: string; builtAt: string; notes: Array<{ date: string; title: string; items: string[] }> };
