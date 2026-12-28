import type { App } from '@modelcontextprotocol/ext-apps';
import type {
  ChatSlotSummary, CompanionWebStatusSummary, LiveCharacterState, ManagedExtensionInfo,
  RegexScript, StoryTurn, TavernConfig, TavernHelperScript,
} from '../core/types';
import type { CompanionAppClient } from './companion-client';
import type { ImBridgeStatusSummary } from './ImBridgeSettings';
import type { AnalyzerStatusSummary } from './PeriodicAnalyzerSettings';
import type { TableDatabaseStatusSummary } from './TableDatabaseSettings';
import type { RewriteSummary } from './RewriteSettings';
import type { RegexSummary } from './RegexManager';
import type { SandboxScopedVariables } from './sandbox-shim';
import type { CardFrontendPayload } from './TavernFrontendHost';
import type { UpdateActivityItem, UpdateSnapshot } from './update-view';

export type { ChatSlotSummary, TavernConfig };
export type AppClient = App | CompanionAppClient;
export type AppToolCall = (
  name: string, args: Record<string, unknown>, options?: { throwOnError?: boolean; timeout?: number },
) => Promise<BootstrapData | undefined>;

// 面板共享的只读数据形状。配置和存档字段取自核心类型，避免 UI 漏掉新增选项。
// bootstrap 只携带正文摘要。楼层变量按需读取，不能假定此处已拿到完整 StoryTurn。
export type StoryTurnItem = Pick<StoryTurn,
  | 'userOnly' | 'turnId' | 'index' | 'userMessage' | 'userName' | 'narrative'
  | 'displayNarrative' | 'memorySummary' | 'statsSnapshot' | 'hidden' | 'createdAt'
>;
export type LiveState = Omit<LiveCharacterState, 'customFields' | 'updatedAt'>;
export type WaveOption = NonNullable<StoryTurn['options']>[number];

export interface EmbeddedLoreEntrySummary {
  entryKey?: string;
  uid: string;
  comment: string;
  keys: string[];
  constant: boolean;
  enabled: boolean;
  order: number;
  displayIndex?: number;
}

export interface HelperScriptSummary extends Pick<TavernHelperScript, 'id' | 'button'> {
  index: number;
  name: string;
  enabled: boolean;
  charLength: number;
}

export interface CardSummary {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  allGreetings?: string[];
  activeGreetingIndex?: number;
  renderedOpening?: string;
  tags: string[];
  /** Full card fields for the ACTIVE card only, consumed by in-floor sandbox widgets. */
  charData?: CardFrontendPayload['charData'];
  avatarDataUrl?: string;
  avatarSize?: number;
  importedAt?: string;
  avatar?: string;
  hasEmbeddedLorebook: boolean;
  embeddedLorebookName?: string;
  charWorldbookName?: string;
  embeddedLorebookCount: number;
  embeddedLorebookEntries?: EmbeddedLoreEntrySummary[];
  hasFrontendHtml?: boolean;
  hasHelperScripts?: boolean;
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

export interface PresetPromptSummary {
  identifier: string;
  name: string;
  role: string;
  enabled: boolean;
  marker: boolean;
  isSectionHeader: boolean;
  charLength: number;
}

export interface PresetSummary {
  id: string;
  name: string;
  regexCount: number;
  samplingMeta: Record<string, unknown>;
  prompts: PresetPromptSummary[];
  regexScripts?: RegexSummary[];
  regexRevision?: string;
  helperScripts?: HelperScriptSummary[];
}

export interface LorebookSummary {
  id: string;
  name: string;
  entryCount: number;
  constantCount: number;
  scanDepth: number;
  tokenBudget: number;
}

export interface HistoryPage {
  turns: StoryTurnItem[];
  earlierFloorCount: number;
}

export interface BootstrapData {
  pendingSwipe?: string;
  swipe?: { changed: boolean; prompt?: string; index?: number; count?: number };
  earlierFloorCount?: number;
  messageFields?: Record<string, Record<string, unknown>>;
  chatMetadata?: Record<string, unknown>;
  chatVariables?: Record<string, unknown>;
  statBeforePreview?: Record<string, unknown>;
  panelPreview?: true;
  rpRelayToken?: string;
  addedResourceOrigins?: string[];
  config: TavernConfig;
  cards: CardSummary[];
  presets: PresetSummary[];
  lorebooks: LorebookSummary[];
  sessionState: LiveState;
  statData?: Record<string, unknown>;
  scopedVariables?: SandboxScopedVariables;
  latestOptions: WaveOption[];
  storyTurns: StoryTurnItem[];
  estimatedContextTokens?: number;
  hiddenTurnCount?: number;
  chatSlots?: ChatSlotSummary[];
  activeChatSlot?: string;
  storyRevision?: string;
  globalRegexScripts?: RegexSummary[];
  globalRegexRevision?: string;
  globalHelperScripts?: Array<HelperScriptSummary & { id: string; contentHash: string }>;
  activeDisplayRegexScripts?: RegexScript[];
  imBridgeStatus?: ImBridgeStatusSummary;
  companionWebStatus?: CompanionWebStatusSummary;
  analyzerStatus?: AnalyzerStatusSummary;
  tableDbStatus?: TableDatabaseStatusSummary;
  rewriteSummary?: RewriteSummary;
  managedExtensions?: ManagedExtensionInfo[];
  globalWorldbookNames?: string[];
  chatWorldbookName?: string | null;
  lorebookSettings?: Record<string, unknown>;
  dataDir: string;
  versionInfo?: {
    runtimeVersion: string;
    manifestVersion?: string;
  };
  updateInfo?: UpdateSnapshot;
}

export interface InstallUpdateResponse {
  status: 'preparing' | 'busy' | 'version-changed';
  version?: string;
  attemptId?: string;
  items?: UpdateActivityItem[];
  updateInfo?: UpdateSnapshot;
}

export type TabKey = 'chat' | 'personas' | 'cards' | 'presets' | 'lorebooks' | 'memory' | 'state';
export type RegexScope = 'global' | 'preset' | 'card';

export interface RegexTarget {
  scope: RegexScope;
  targetId?: string;
}

export interface PendingRegexImport extends RegexTarget {
  fileName: string;
  jsonText: string;
  count: number;
}
