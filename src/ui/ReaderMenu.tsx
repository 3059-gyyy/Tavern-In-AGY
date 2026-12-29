import React, { useId } from 'react';

const icons = {
  floor: 'M4 12h1m6.5 0h1m6.5 0h1',
  save: 'M6 21a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13v18ZM4 19a2 2 0 0 1 2-2h13M14 3v8l-2-2-2 2V3',
  writer: 'M3 21 15 9M5 19l1-8 7-7a5 5 0 0 1 7 7l-2 2h-5l2 2-3 3Z',
  replay: 'M4 11a8 8 0 1 1 2 6M4 4v7h7',
  extensions: 'M4 4h5V3a2.5 2.5 0 0 1 5 0v1h5v5h1a2.5 2.5 0 0 1 0 5h-1v6h-5v-1a2.5 2.5 0 0 0-5 0v1H4v-6h1a2.5 2.5 0 0 0 0-5H4Z',
  down: 'm5 9 7 7 7-7',
};

export function ReaderIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden="true" width={name === 'down' ? 12 : 16} height="16" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth={name === 'floor' ? 3 : 1.7}
      strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}

interface ReaderMenuProps {
  kind: 'floor' | 'save' | 'writer';
  inline: boolean;
  title: string;
  label?: React.ReactNode;
  children: React.ReactNode;
}

export function ReaderMenu({ kind, inline, title, label, children }: ReaderMenuProps) {
  const id = useId();
  // Companion already groups these controls in its own collapsible tray.
  if (inline) return <>{children}</>;
  return (
    <>
      <button type="button" popoverTarget={id} className="reader-menu-trigger" title={title} aria-label={title}>
        <ReaderIcon name={kind} />
        {label && <><span>{label}</span><ReaderIcon name="down" /></>}
      </button>
      <div id={id} popover="auto" className={`reader-menu reader-menu-${kind}`} aria-label={title}
        onClick={event => {
          if (kind !== 'writer' && (event.target as Element).closest('button')) event.currentTarget.hidePopover();
        }}
        onChange={kind === 'save' ? event => {
          // 输入楼层范围时保持展开，选档和导入文件仍自动收起。
          if (!(event.target instanceof HTMLInputElement && event.target.type === 'text')) event.currentTarget.hidePopover();
        } : undefined}>
        {children}
      </div>
    </>
  );
}
