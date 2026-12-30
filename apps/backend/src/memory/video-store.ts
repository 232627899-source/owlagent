import { mergeVideoFormat, normalizeVideoFormat, VIDEO_FORMAT_DEFAULTS, type VideoFormat } from './videoformat.js';
export type { VideoFormat } from './videoformat.js';

interface VideoFormatMemory {
  videoFormat?: VideoFormat;
}

export class VideoFormatStore<T extends VideoFormatMemory> {
  constructor(
    private readonly users: () => Record<string, T>,
    private readonly save: (users: Record<string, T>) => void,
    private readonly empty: () => T,
  ) {}

  get(username: string): VideoFormat {
    const value = this.users()[username]?.videoFormat;
    return normalizeVideoFormat(value || VIDEO_FORMAT_DEFAULTS);
  }

  customized(username: string): boolean {
    return !!this.users()[username]?.videoFormat;
  }

  set(username: string, patch: unknown): VideoFormat {
    const users = this.users();
    const u = (users[username] ||= this.empty());
    u.videoFormat = mergeVideoFormat(this.get(username), patch);
    this.save(users);
    return u.videoFormat;
  }

  reset(username: string): VideoFormat {
    const users = this.users();
    const u = users[username];
    if (u?.videoFormat) {
      delete u.videoFormat;
      this.save(users);
    }
    return normalizeVideoFormat(VIDEO_FORMAT_DEFAULTS);
  }
}
