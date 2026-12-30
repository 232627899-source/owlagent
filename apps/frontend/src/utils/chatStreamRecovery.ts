import type { StreamHandlers } from '../api/chat';
import type { ViewMessage } from './conversation';

type RecoveryMessage = Pick<ViewMessage, 'content' | 'error' | 'errorDetail' | 'authExpired' | 'noModel'>;

interface AppendedError {
  start: number;
  text: string;
  detail?: string;
  authExpired: boolean;
  noModel: boolean;
  recovered: boolean;
}

function createStreamErrorRecovery(message: RecoveryMessage) {
  let appended: AppendedError[] = [];

  function applyErrorState(error: AppendedError | null): void {
    message.error = error ? true : false;
    message.errorDetail = error?.detail;
    message.authExpired = error?.authExpired || false;
    message.noModel = error?.noModel || false;
  }

  return {
    trackError(beforeContent: string): void {
      const content = message.content || '';
      if (!content.startsWith(beforeContent)) return;
      appended.push({
        start: beforeContent.length,
        text: content.slice(beforeContent.length),
        detail: message.errorDetail,
        authExpired: !!message.authExpired,
        noModel: !!message.noModel,
        recovered: false,
      });
    },

    onOutput(): void {
      for (const error of appended) error.recovered = true;
    },

    onReset(): void {
      appended = [];
      applyErrorState(null);
    },

    onDone(): void {
      if (!appended.length) return;
      for (let i = appended.length - 1; i >= 0; i--) {
        const error = appended[i];
        if (!error.recovered) continue;
        const content = message.content || '';
        if (content.slice(error.start, error.start + error.text.length) !== error.text) continue;
        message.content = content.slice(0, error.start) + content.slice(error.start + error.text.length);
      }
      const remaining = appended.filter((error) => !error.recovered);
      applyErrorState(remaining.length ? remaining[remaining.length - 1] : null);
      appended = [];
    },
  };
}

export function withStreamErrorRecovery(
  message: RecoveryMessage,
  handlers: StreamHandlers,
  textBuffer: { flush: () => void },
): StreamHandlers {
  const recovery = createStreamErrorRecovery(message);
  return {
    ...handlers,
    onDelta: (text) => {
      if (text) recovery.onOutput();
      handlers.onDelta(text);
    },
    onTurnReset: () => {
      recovery.onReset();
      handlers.onTurnReset?.();
    },
    onImage: handlers.onImage
      ? (srcs) => {
          if (srcs.length) recovery.onOutput();
          handlers.onImage!(srcs);
        }
      : undefined,
    onVideo: handlers.onVideo
      ? (video) => {
          recovery.onOutput();
          handlers.onVideo!(video);
        }
      : undefined,
    onFile: handlers.onFile
      ? (file) => {
          recovery.onOutput();
          handlers.onFile!(file);
        }
      : undefined,
    onError: (error, retryable) => {
      textBuffer.flush();
      const beforeContent = message.content || '';
      handlers.onError(error, retryable);
      recovery.trackError(beforeContent);
    },
    onDone: () => {
      textBuffer.flush();
      recovery.onDone();
      handlers.onDone();
    },
  };
}
