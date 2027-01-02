import type { ChildProcess } from 'node:child_process';
import { bindActiveKnowledgeGrant } from '../knowledge/search-grants.js';
import { bindFileLease } from '../runtime/file-lease.js';
import type { ChatJob, ChatJobOpts } from './jobs.js';

/** 授权只存在于服务端和对应进程的 stdin。作业快照、日志和重放事件中都没有续签凭据。 */
export class ChatJobGrants {
  private readonly knowledge = new WeakMap<ChatJob, (() => void)[]>();
  private readonly files = new WeakMap<ChatJob, { release(): void }>();

  constructor(
    private readonly current: (job: ChatJob) => boolean,
    private readonly ownsRound: (job: ChatJob, child: ChildProcess) => boolean,
  ) {}

  attach(job: ChatJob, payload: ChatJobOpts['payload'], active?: (user: string, profile: string) => boolean): void {
    if (!active) return;
    const releases: (() => void)[] = [];
    for (const key of [payload.kb_grant, payload.checkup_grant]) {
      const release = bindActiveKnowledgeGrant(key, job.username, job.workspaceKey, () => {
        if (job.done || job.cancelled || !this.current(job) || active(job.username, job.profileDir) !== true) return false;
        // 交接期间保留作业的票，但任何引擎都不能拿它发起新的检索。
        return job.engineRoundDone || job.restarting ? 'paused' : true;
      });
      if (release) releases.push(release);
    }
    if (releases.length) this.knowledge.set(job, releases);
  }

  /** 每次交接引擎必须撤销旧票，即使新一轮没有文件权限。 */
  issue(job: ChatJob, child: ChildProcess, permit: unknown): string | undefined {
    this.files.get(job)?.release();
    this.files.delete(job);
    const owner = job.profileDir;
    const lease = bindFileLease(job.id, job, child, permit, () =>
      !job.external && !job.cancelled && !job.engineRoundDone && job.profileDir === owner &&
      this.current(job) && this.ownsRound(job, child));
    if (lease) this.files.set(job, lease);
    return lease?.key;
  }

  release(job: ChatJob): void {
    this.files.get(job)?.release();
    this.files.delete(job);
    for (const release of this.knowledge.get(job) || []) release();
    this.knowledge.delete(job);
  }
}
