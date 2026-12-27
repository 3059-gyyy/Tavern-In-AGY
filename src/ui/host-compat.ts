import { resolveEffectiveHostBaseUrl } from './st-api-proxy';
import { ensureHostJQuery } from './sandbox-shim';

// 这些行为由宿主页面提供给已挂载的扩展。独立 iframe 的命令和回执在 sandbox-shim 中处理。
export const ST_POPUP_TYPE = {
  TEXT: 1,
  CONFIRM: 2,
  INPUT: 3,
  DISPLAY: 4,
  CROP: 5,
} as const;

export const ST_POPUP_RESULT = {
  AFFIRMATIVE: 1,
  NEGATIVE: 0,
  CANCELLED: null,
} as const;

export function extractPopupMessageText(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') {
    if (/<[a-z][\s\S]*>/i.test(content) && typeof DOMParser !== 'undefined') {
      try {
        const doc = new DOMParser().parseFromString(
          content.replace(/<br\s*\/?>/gi, '\n'),
          'text/html',
        );
        const txt = doc.body?.textContent?.trim();
        if (txt) return txt;
      } catch {
        // fall back to raw string
      }
    }
    return content;
  }
  if (typeof Node !== 'undefined' && content instanceof Node) {
    return content.textContent?.trim() ?? '';
  }
  if (typeof content === 'object') {
    const jqLike = content as { text?: () => unknown; 0?: unknown };
    if (typeof jqLike.text === 'function') {
      const t = jqLike.text();
      if (typeof t === 'string') return t.trim();
    }
    if (typeof Node !== 'undefined' && jqLike[0] instanceof Node) {
      return (jqLike[0] as Node).textContent?.trim() ?? '';
    }
  }
  return String(content);
}

export function hostUuidv4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (v) => v.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function hostTranslateTag(strings: TemplateStringsArray | string, ...vals: unknown[]): string {
  return typeof strings === 'string' ? strings : String.raw({ raw: strings }, ...vals);
}

const ST_ARGUMENT_TYPE = {
  STRING: 'string',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  LIST: 'list',
  RANGE: 'range',
  SUBCOMMAND: 'subcommand',
  VARIABLE_NAME: 'variable_name',
  CLOSURE: 'closure',
  DICTIONARY: 'dictionary',
} as const;

interface HostSlashCommandObject {
  name: string;
  aliases?: string[];
  callback?: (namedArgs: Record<string, unknown>, unnamedArgs: unknown) => unknown;
  helpString?: string;
  [key: string]: unknown;
}

export function createHostSlashCommandRegistry() {
  const commands: Record<string, HostSlashCommandObject> = {};
  const SlashCommand = {
    fromProps(props: HostSlashCommandObject): HostSlashCommandObject {
      return { ...props };
    },
  };
  const SlashCommandArgument = {
    fromProps(props: Record<string, unknown>): Record<string, unknown> {
      return { ...props };
    },
  };
  const SlashCommandNamedArgument = {
    fromProps(props: Record<string, unknown>): Record<string, unknown> {
      return { ...props };
    },
  };
  const addCommandObject = (cmd: HostSlashCommandObject) => {
    if (!cmd || typeof cmd.name !== 'string' || !cmd.name.trim()) return;
    commands[cmd.name] = cmd;
    if (Array.isArray(cmd.aliases)) {
      for (const alias of cmd.aliases) {
        if (typeof alias === 'string' && alias.trim()) {
          commands[alias] = cmd;
        }
      }
    }
  };
  const removeCommand = (name: string) => {
    if (!name || !(name in commands)) return;
    const target = commands[name];
    delete commands[name];
    for (const [k, v] of Object.entries(commands)) {
      if (v === target) delete commands[k];
    }
  };
  const registerSlashCommand = (
    name: string,
    callback: (namedArgs: Record<string, unknown>, unnamedArgs: unknown) => unknown,
    aliases: string[] = [],
    helpString = '',
  ) => {
    addCommandObject({ name, callback, aliases, helpString });
  };
  const SlashCommandParser = {
    commands,
    addCommandObject,
    removeCommand,
  };
  return {
    ARGUMENT_TYPE: ST_ARGUMENT_TYPE,
    SlashCommand,
    SlashCommandArgument,
    SlashCommandNamedArgument,
    SlashCommandParser,
    registerSlashCommand,
  };
}

export function ensureHostDomCompatShims(): void {
  if (typeof window === 'undefined') return;
  ensureHostJQuery();
  type HostJQueryStatic = {
    fn?: Record<string, unknown>;
    ajaxTransport?: (
      dataType: string,
      handler: (options: {
        url?: string;
        type?: string;
        headers?: Record<string, string>;
      }) =>
        | {
            send: (
              reqHeaders: Record<string, string>,
              completeCallback: (
                status: number,
                statusText: string,
                responses?: Record<string, unknown>,
                headers?: string,
              ) => void,
            ) => void;
            abort: () => void;
          }
        | undefined,
    ) => void;
    __tavernExtTransportInstalled?: boolean;
  };
  const host = window as unknown as {
    jQuery?: HostJQueryStatic;
    $?: HostJQueryStatic;
    toastr?: Record<string, unknown>;
  };
  for (const jq of [host.jQuery, host.$]) {
    if (jq && jq.fn) {
      for (const pluginName of ['sortable', 'draggable', 'resizable'] as const) {
        if (typeof jq.fn[pluginName] !== 'function') {
          jq.fn[pluginName] = function jqueryUiNoop(this: unknown) {
            return this;
          };
        }
      }
    }
    if (jq && typeof jq.ajaxTransport === 'function' && !jq.__tavernExtTransportInstalled) {
      jq.__tavernExtTransportInstalled = true;
      jq.ajaxTransport('+script +*', (options) => {
        const rawUrl = String(options?.url ?? '').trim();
        const normalized = rawUrl.replace(/^(?:\.\/)+/, '');
        let isExtAsset = /^\/?scripts\/extensions\//i.test(normalized);
        if (!isExtAsset) {
          const fullMatch = /^([a-zA-Z][a-zA-Z\d+\-.]*):\/\/([^/?#]*)(\/[^?#]*)/.exec(normalized);
          if (fullMatch && /^\/scripts\/extensions\//i.test(fullMatch[3])) {
            const scheme = fullMatch[1].toLowerCase();
            const authority = fullMatch[2].toLowerCase();
            if ((scheme === 'https' || scheme === 'http') && authority === 'tavern.local') {
              isExtAsset = true;
            } else {
              try {
                const base = new URL(
                  resolveEffectiveHostBaseUrl(
                    document.baseURI,
                    typeof window.origin === 'string' ? window.origin : undefined,
                  ),
                );
                isExtAsset =
                  `${scheme}://${authority}` === base.origin.toLowerCase() ||
                  (`${scheme}:` === base.protocol.toLowerCase() &&
                    authority === base.host.toLowerCase());
              } catch {
                // ignore unparseable document.baseURI
              }
            }
          }
        }
        if (!isExtAsset) return undefined;

        let controller: AbortController | null = null;
        return {
          send(reqHeaders, complete) {
            controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            void window
              .fetch(rawUrl, {
                method: options.type || 'GET',
                headers: reqHeaders,
                signal: controller?.signal,
              })
              .then(async (res) => {
                const text = await res.text();
                const contentType = res.headers.get('Content-Type') || '';
                complete(
                  res.status,
                  res.statusText || (res.ok ? 'OK' : 'Error'),
                  { text },
                  contentType ? `Content-Type: ${contentType}` : '',
                );
              })
              .catch((err) => {
                if (controller?.signal.aborted) return;
                complete(
                  500,
                  err instanceof Error ? err.message : 'Extension Asset Fetch Error',
                );
              });
          },
          abort() {
            controller?.abort();
          },
        };
      });
    }
  }
  if (!host.toastr) {
    const noopToast = () => undefined;
    try {
      Object.defineProperty(host, 'toastr', {
        value: {
          info: noopToast,
          success: noopToast,
          warning: noopToast,
          error: noopToast,
          clear: noopToast,
          remove: noopToast,
          options: {},
        },
        writable: true,
        configurable: true,
      });
    } catch {
      // ignore if non-configurable
    }
  }
}

const ST_COMPAT_IMAGE_RE =
  /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)|<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;

export function extractLatestImageUrls(text: string): string[] {
  const urls: string[] = [];
  if (!text) return urls;
  ST_COMPAT_IMAGE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ST_COMPAT_IMAGE_RE.exec(text))) {
    const url = (match[1] || match[2] || '').trim();
    if (/^(?:https?:\/\/|\/\/|blob:|data:image\/(?:png|webp|jpe?g|avif);)/i.test(url)) urls.push(url);
  }
  return urls;
}
