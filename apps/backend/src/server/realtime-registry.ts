import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { createLogger } from '../core/logger.js';

const log = createLogger('realtime');

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * 没登记的升级请求记哪一级（2026-09-28 云端自检：公网上天天有扫描器往「/」发升级请求，每条都记警告，体检里当成故障）：
 * 本系统自己的前缀（/ws、/api、/socket.io）下却没登记＝多半是新通道忘了登记——记警告，好排查（这张表的本意）；
 * 别的路径是外面来敲门的，记普通信息。请求照旧当场断开，放行口径一个字不变。
 */
export function unregisteredUpgradeLevel(pathname: string): 'warn' | 'info' {
  return /^\/(?:ws|api|socket\.io)(?:\/|$)/.test(pathname) ? 'warn' : 'info';
}

interface Channel {
  path: string;
  description: string;
  handler: UpgradeHandler;
}

/**
 * 实时通道注册表（血泪第 45 条的防呆机制）。
 *
 * 同一端口承载多种 WebSocket（聊天流 / 终端 / 工作组 / 浏览器接管）。
 * 新增任何 WS 路径都必须在此登记，否则其 HTTP “升级(upgrade)”请求会被直接断开、
 * 通道**无声失效**——漏登记不报错，只是“连不上”，排查极耗时。
 *
 * 把“登记”收成唯一入口，从架构上杜绝“忘了把新通道加进升级允许表”。
 */
export class RealtimeRegistry {
  private channels: Channel[] = [];

  register(path: string, description: string, handler: UpgradeHandler): void {
    if (this.channels.some((c) => c.path === path)) {
      throw new Error(`实时通道路径重复登记：${path}`);
    }
    this.channels.push({ path, description, handler });
    log.info(`已登记实时通道：${path} —— ${description}`);
  }

  /** 绑定到 HTTP 服务器的 upgrade 事件，只放行登记过的路径。 */
  attach(server: HttpServer): void {
    server.on('upgrade', (req, socket, head) => {
      const pathname = (req.url || '').split('?')[0];
      const channel = this.channels.find(
        (c) => pathname === c.path || pathname.startsWith(c.path + '/'),
      );
      if (!channel) {
        const msg = `拒绝未登记的实时通道升级请求：${pathname}`;
        if (unregisteredUpgradeLevel(pathname) === 'warn') log.warn(msg);
        else log.info(msg);
        socket.destroy();
        return;
      }
      channel.handler(req, socket as Duplex, head);
    });
  }

  list(): Array<{ path: string; description: string }> {
    return this.channels.map((c) => ({ path: c.path, description: c.description }));
  }
}
