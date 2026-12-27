import { useLayoutEffect } from 'react';
import { rewriteStInternalModuleScript } from './st-api-proxy';

// 禁用宿主挂载或关闭侧栏时恢复原生 DOM 方法。每次开启只接管此处支持的内联模块。
export function useHostModulePatch(hostDomModulePatchEnabled: boolean) {
  useLayoutEffect(() => {
    if (!hostDomModulePatchEnabled) return;

    // Opt-in only: intercept inline `<script type="module">` dynamically appended by ST community
    // scripts (e.g. SPreset `regex_bind/inject.js` `importFromModule`) when host DOM mount is enabled.
    const guardDeferredScriptText = (el: HTMLScriptElement) => {
      const marker = el as HTMLScriptElement & { __tavernModuleTextGuarded__?: boolean };
      if (marker.__tavernModuleTextGuarded__) return;
      Object.defineProperty(marker, '__tavernModuleTextGuarded__', { value: true, configurable: true });
      const nodeTextDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
      const scriptTextDesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'text');
      const elemHtmlDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
      const maybeRewrite = (val: unknown): string => {
        const str = val == null ? '' : String(val);
        if (
          el.dataset?.tavernManagedExtModule === '1' ||
          el.getAttribute?.('data-tavern-managed-ext-module') === '1'
        ) {
          return str;
        }
        const typeAttr = (el.type || el.getAttribute?.('type') || '').trim().toLowerCase();
        if (typeAttr !== 'module' || el.src || el.getAttribute?.('src')) return str;
        return rewriteStInternalModuleScript(str) ?? str;
      };
      if (nodeTextDesc?.set && nodeTextDesc.get) {
        Object.defineProperty(el, 'textContent', {
          configurable: true,
          get() { return nodeTextDesc.get!.call(this); },
          set(v: unknown) { nodeTextDesc.set!.call(this, maybeRewrite(v)); },
        });
      }
      if (scriptTextDesc?.set && scriptTextDesc.get) {
        Object.defineProperty(el, 'text', {
          configurable: true,
          get() { return scriptTextDesc.get!.call(this); },
          set(v: unknown) { scriptTextDesc.set!.call(this, maybeRewrite(v)); },
        });
      }
      if (elemHtmlDesc?.set && elemHtmlDesc.get) {
        Object.defineProperty(el, 'innerHTML', {
          configurable: true,
          get() { return elemHtmlDesc.get!.call(this); },
          set(v: unknown) { elemHtmlDesc.set!.call(this, maybeRewrite(v)); },
        });
      }
    };
    const patchInlineStModuleScriptsInNode = (node: Node | null | undefined): void => {
      if (!node) return;
      const patchOne = (el: HTMLScriptElement) => {
        if (
          el.dataset?.tavernManagedExtModule === '1' ||
          el.getAttribute?.('data-tavern-managed-ext-module') === '1'
        ) {
          return;
        }
        if (el.src || el.getAttribute?.('src')) return;
        const typeAttr = (el.type || el.getAttribute?.('type') || '').trim().toLowerCase();
        const raw = el.textContent || el.text || '';
        if (!raw) {
          guardDeferredScriptText(el);
          return;
        }
        if (typeAttr !== 'module') return;
        const patched = rewriteStInternalModuleScript(raw);
        if (patched !== null) {
          el.textContent = patched;
        }
      };
      if (node.nodeName === 'SCRIPT') {
        patchOne(node as HTMLScriptElement);
        return;
      }
      if ((node.nodeType === 1 || node.nodeType === 11) && 'querySelectorAll' in node) {
        const scripts = (node as ParentNode).querySelectorAll('script');
        scripts.forEach((s) => patchOne(s as HTMLScriptElement));
      }
    };
    const origAppendChild = Node.prototype.appendChild;
    const origInsertBefore = Node.prototype.insertBefore;
    const origElementAppend = Element.prototype.append;
    const origElementPrepend = Element.prototype.prepend;
    Node.prototype.appendChild = function patchedAppendChild<T extends Node>(newChild: T): T {
      patchInlineStModuleScriptsInNode(newChild);
      return origAppendChild.call(this, newChild) as T;
    };
    Node.prototype.insertBefore = function patchedInsertBefore<T extends Node>(
      newNode: T,
      referenceNode: Node | null,
    ): T {
      patchInlineStModuleScriptsInNode(newNode);
      return origInsertBefore.call(this, newNode, referenceNode) as T;
    };
    Element.prototype.append = function patchedElementAppend(...nodes: (Node | string)[]): void {
      for (const n of nodes) {
        if (typeof n === 'object' && n !== null) patchInlineStModuleScriptsInNode(n);
      }
      return origElementAppend.apply(this, nodes);
    };
    Element.prototype.prepend = function patchedElementPrepend(...nodes: (Node | string)[]): void {
      for (const n of nodes) {
        if (typeof n === 'object' && n !== null) patchInlineStModuleScriptsInNode(n);
      }
      return origElementPrepend.apply(this, nodes);
    };

    return () => {
      Node.prototype.appendChild = origAppendChild;
      Node.prototype.insertBefore = origInsertBefore;
      Element.prototype.append = origElementAppend;
      Element.prototype.prepend = origElementPrepend;
    };
  }, [hostDomModulePatchEnabled]);
}
