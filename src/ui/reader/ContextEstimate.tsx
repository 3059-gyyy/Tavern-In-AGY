import React from 'react';
import { useContextPreview, type ContextPreviewProps } from '../useContextPreview';

export function ContextEstimate(props: ContextPreviewProps) {
  const count = useContextPreview(props)?.estimatedContextTokens;
  if (count === undefined) return null;
  return (
    <span className="context-estimate" title="按当前存档重新组装的估算值，含角色、预设、世界书和有效历史。未计入新输入、宿主记录和临时注入，未执行 EJS 模板。">
      ≈ {count.toLocaleString()} tokens
    </span>
  );
}
