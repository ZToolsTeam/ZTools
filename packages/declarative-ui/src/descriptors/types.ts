import { IconResolvable } from "../constants/icons.js";
import { ColorResolvable } from "../constants/colors.js";

/**
 * 唯一的 Symbol 标识，用于运行时安全识别 ViewDescriptor 对象
 */
export const VIEW_DESCRIPTOR_SYMBOL = Symbol.for("ztools.declarative.descriptor");

export interface ViewDescriptor<TProps = Record<string, any>> {
  readonly $$typeof: symbol;
  readonly type: string;
  readonly props: TProps;
  readonly children: ReadonlyArray<ViewDescriptor | any>;
  readonly key?: string | number;
}

/**
 * 所有声明式组件 Props 的基础接口，支持 key 标识
 */
export interface BaseProps {
  key?: string | number | null;
}

// -------------------------------------------------------------
// Action 相关接口定义
// -------------------------------------------------------------
export interface KeyboardShortcut {
  modifiers: ("cmd" | "ctrl" | "opt" | "alt" | "shift")[];
  key: string;
}

export interface ActionProps extends BaseProps {
  title: string;
  icon?: IconResolvable;
  style?: "regular" | "destructive" | string | any;
  onAction?: () => void | Promise<void>;
  shortcut?: KeyboardShortcut;
}

export interface ActionCopyToClipboardProps extends BaseProps {
  title?: string;
  content: string | number;
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
  onCopy?: () => void;
}

export interface ActionOpenInBrowserProps extends BaseProps {
  title?: string;
  url: string;
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
}

export interface ActionPushProps extends BaseProps {
  title?: string;
  target: any; // 组件函数或 ViewDescriptor
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
}

export interface ActionSubmitFormProps extends BaseProps {
  title?: string;
  icon?: IconResolvable;
  onSubmit?: (values: Record<string, any>) => void | Promise<void>;
  shortcut?: KeyboardShortcut;
}

export interface ActionPasteProps extends BaseProps {
  title?: string;
  content: string | number;
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
}

export interface ActionOpenWithProps extends BaseProps {
  title?: string;
  path?: string;
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
}

export interface ActionShowInFinderProps extends BaseProps {
  title?: string;
  path: string;
  icon?: IconResolvable;
  shortcut?: KeyboardShortcut;
}

export interface ActionPanelProps extends BaseProps {
  title?: string;
  children?: any;
}

export interface ActionPanelSectionProps extends BaseProps {
  title?: string;
  children?: any;
}

export interface ActionPanelSubmenuProps extends BaseProps {
  title: string;
  icon?: IconResolvable;
  children?: any;
}

// -------------------------------------------------------------
// List 相关接口定义
// -------------------------------------------------------------
export interface ListItemAccessory {
  text?: string | { value: string; color?: ColorResolvable };
  icon?: IconResolvable;
  tooltip?: string;
  tag?: string | { value: string; color?: ColorResolvable };
  progress?: number | { value: number; color?: ColorResolvable };
  date?: Date;
}

export interface ListItemProps extends BaseProps {
  id?: string;
  title: string;
  subtitle?: string;
  icon?: IconResolvable;
  accessories?: ListItemAccessory[];
  keywords?: string[];
  /** 标记该导航/筛选项当前处于已选中激活态（在行前置显示选中标志，支持多选同时高亮） */
  active?: boolean;
  checkable?: boolean;
  checked?: boolean | "indeterminate";
  onCheckChange?: (checked: boolean) => void;
  onToggleCheck?: (checked: boolean) => void;
  onSelect?: () => void;
  actions?: ViewDescriptor | any;
  detail?: ViewDescriptor | any;
}

export interface ListSectionAction {
  id: string;
  title: string;
  /** 可选紧凑可见文字（与 icon 同时提供时以微徽章形态并排展示，如「清除 2」） */
  label?: string;
  icon?: IconResolvable;
  /** 语义强调态（如分组存在生效筛选时的常驻取消选中按钮） */
  active?: boolean;
  disabled?: boolean;
  onAction: () => void | Promise<void>;
}

export interface ListSectionProps extends BaseProps {
  id?: string;
  title?: string;
  subtitle?: string;
  checkable?: boolean;
  checked?: boolean | "indeterminate";
  onCheckChange?: (checked?: any) => void;
  collapsible?: boolean;
  collapsed?: boolean;
  onCollapseChange?: (collapsed: boolean) => void;
  reorderable?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  headerActions?: ListSectionAction[];
  keepWhenEmpty?: boolean;
  children?: any;
}

/**
 * 列表没有可显示条目时的空状态（居中的图标 + 标题 + 说明，不可选中）。
 * 放在 List 的子元素里（顶层或 Section 内均可）；列表有条目时宿主忽略它。
 * 回车、⌘K 等仍执行 List 级 actions，所以「空列表时按回车新建」这类交互不需要占位条目。
 */
export interface ListEmptyViewProps extends BaseProps {
  title: string;
  description?: string;
  icon?: IconResolvable;
}

export interface ListDropdownItemProps extends BaseProps {
  title: string;
  value: string;
  icon?: IconResolvable;
}

export interface ListDropdownSectionProps extends BaseProps {
  title?: string;
  children?: any;
}

export interface ListDropdownProps extends BaseProps {
  tooltip?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (newValue: string) => void;
  children?: any;
}

export interface DistributionBarSegment {
  id: string;
  label: string;
  valueText?: string;
  formattedSize?: string;
  formattedValue?: string;
  sizeBytes?: number;
  subLabel?: string;
  value?: number;
  percent?: number;
  color: string;
  count?: number;
}

export interface DistributionBarProps extends BaseProps {
  title?: string;
  totalText?: string;
  totalLabel?: string;
  totalValue?: number;
  activeId?: string;
  activeSegmentId?: string;
  segments: DistributionBarSegment[];
  onSelect?: (id: string) => void;
  onSelectSegment?: (segId: string | undefined) => void;
  onSegmentClick?: (segId: string) => void;
}

export interface FilterBarOption {
  value: string;
  label?: string;
  title?: string;
  badge?: string | number;
  count?: number;
}

export interface FilterBarGroup {
  id: string;
  label?: string;
  title?: string;
  value: string;
  options: FilterBarOption[];
  onChange?: (value: string) => void;
}

export interface FilterBarAction {
  id: string;
  label?: string;
  title?: string;
  icon?: IconResolvable;
  style?: "primary" | "destructive" | "danger" | "secondary" | string;
  badge?: string | number;
  disabled?: boolean;
  onAction?: () => void;
}

export interface WizardStepItem {
  id?: string;
  step?: number;
  label: string;
  status: "done" | "active" | "pending" | string;
  onSelect?: () => void;
}

export interface QuickChipsBarProps {
  label?: string;
  items: string[];
  clearLabel?: string;
  onSelect?: (value: string) => void | Promise<void>;
  onDelete?: (value: string) => void | Promise<void>;
  onClear?: () => void | Promise<void>;
}

export interface FilterBarProps extends BaseProps {
  title?: string;
  wizardSteps?: WizardStepItem[];
  groups?: FilterBarGroup[];
  actions?: FilterBarAction[];
  summaryText?: string;
  quickChips?: QuickChipsBarProps;
}

export type ViewNode = ViewDescriptor<any> | any;

export interface WorkbenchFieldOption {
  label: string;
  value: string;
}

export interface WorkbenchFieldAction {
  /** 按钮名称（带图标时作为 tooltip / aria-label；无图标时展示紧凑文字） */
  label: string;
  /** 可选内置语义图标（如 Icon.ArrowClockwise） */
  icon?: IconResolvable;
  /** 执行中状态（自动禁用并展示旋转反馈） */
  loading?: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  onAction: () => void;
}

export interface WorkbenchFieldItem {
  id: string;
  label: string;
  type: "select" | "toggle" | "text" | "info";
  value: string | boolean;
  options?: WorkbenchFieldOption[];
  badge?: string;
  onChange?: (val: any) => void;
  /** 可选行内辅助动作按钮（如采集源下拉框右侧的刷新按钮） */
  action?: WorkbenchFieldAction;
}

export interface WorkbenchPreviewMetric {
  label: string;
  value: string;
  color?: string;
}

export interface WorkbenchPreviewCard {
  title: string;
  subtitle?: string;
  badge?: string;
  metrics?: WorkbenchPreviewMetric[];
  imageUrl?: string;
}

export interface WorkbenchPanelProps {
  title?: string;
  subtitle?: string;
  fields: WorkbenchFieldItem[];
  previewCard?: WorkbenchPreviewCard;
}

export interface SubListProps {
  title?: string;
  subtitle?: string;
  emptyText?: string;
  checkable?: boolean;
  checked?: boolean | "indeterminate";
  onCheckChange?: (checked: boolean) => void;
  items?: ViewDescriptor<ListItemProps>[];
}

export interface FileInputConfig {
  /** 允许的扩展名列表（如 ['.png', '.jpg']），不填表示允许任意扩展名 */
  extensions?: string[];
  /** 是否允许接收文件夹（默认 false） */
  allowDirectories?: boolean;
  /** 是否允许将剪贴板纯位图（截图）落盘为临时 PNG 接收（默认 false） */
  allowClipboardImage?: boolean;
  /** 拖放遮罩提示文案 */
  dropTitle?: string;
  dropSubtitle?: string;
  /** 双模粘贴（文件优先，纯文本回退）：当焦点位于空搜索框或非输入区域且剪贴板仅含文本时触发 */
  onTextPaste?: (text: string) => boolean | void | Promise<boolean | void>;
}

export interface FileInputPayload {
  files: string[];
  /** files 中由客户端确认是文件夹的路径（仅在接收文件夹且确有文件夹时提供） */
  directories?: string[];
  source: "drop" | "paste" | "launch";
  targetFieldId?: string;
  rejectedCount?: number;
}

export interface ListProps extends BaseProps {
  isLoading?: boolean;
  searchText?: string;
  searchBarPlaceholder?: string;
  onSearchTextChange?: (text: string) => void;
  navigationTitle?: string;
  isShowingDetail?: boolean;
  /** 分组排列模式：默认 "list"（纵向分组列表）；"cards" 将每个 List.Section 渲染为独立卡片网格（仅单栏全宽模式生效） */
  sectionLayout?: "list" | "cards";
  /** 卡片模式下的单卡默认可见条数（默认 10 条，超出条数可在卡片内部滚动查看）；仅 sectionLayout="cards" 生效 */
  sectionCardVisibleItems?: number;
  selectedItemId?: string;
  onSelectionChange?: (id: string | null) => void;
  onSectionReorder?: (fromSectionId: string, toSectionId: string, position: "before" | "after") => void;
  searchBarAccessory?: ViewDescriptor | any;
  header?: ViewDescriptor[] | any;
  metricGrid?: ViewDescriptor | MetricGridProps | any;
  distributionBar?: DistributionBarProps | ViewDescriptor;
  segmentedControl?: ViewDescriptor | SegmentedControlProps | any;
  filterBar?: FilterBarProps | ViewDescriptor;
  workbenchPanel?: WorkbenchPanelProps;
  subList?: SubListProps;
  fileInput?: FileInputConfig;
  onFileInput?: (payload: FileInputPayload) => void;
  actions?: ViewDescriptor | any;
  children?: any;
}

// -------------------------------------------------------------
// Detail 相关接口定义
// -------------------------------------------------------------
export interface DetailMetadataLabelProps extends BaseProps {
  title: string;
  text?: string;
  icon?: IconResolvable;
}

export interface DetailMetadataTagListItemProps extends BaseProps {
  text?: string;
  color?: ColorResolvable;
  icon?: IconResolvable;
}

export interface DetailMetadataTagListProps extends BaseProps {
  title: string;
  children?: any;
}

export interface DetailMetadataLinkProps extends BaseProps {
  title: string;
  target: string;
  text: string;
}

export interface DetailMetadataProps extends BaseProps {
  children?: any;
}

export interface DetailProps extends BaseProps {
  markdown?: string;
  navigationTitle?: string;
  isLoading?: boolean;
  fileInput?: FileInputConfig;
  onFileInput?: (payload: FileInputPayload) => void;
  actions?: ViewDescriptor | any;
  metadata?: ViewDescriptor | any;
}

// -------------------------------------------------------------
// Form 相关接口定义
// -------------------------------------------------------------
export interface FormTextFieldProps extends BaseProps {
  id: string;
  title?: string;
  placeholder?: string;
  defaultValue?: string;
  value?: string;
  onChange?: (val: string) => void;
  error?: string;
  info?: string;
  autoFocus?: boolean;
  monospace?: boolean;
  /** 可选右侧并排辅助动作按钮（如「选择文件夹」「浏览文件」） */
  action?: WorkbenchFieldAction;
}

export interface FormTextAreaProps extends BaseProps {
  id: string;
  title?: string;
  placeholder?: string;
  defaultValue?: string;
  value?: string;
  onChange?: (val: string) => void;
  error?: string;
  info?: string;
  autoFocus?: boolean;
  monospace?: boolean;
}

export interface FormCheckboxProps extends BaseProps {
  id: string;
  title?: string;
  label: string;
  defaultValue?: boolean;
  value?: boolean;
  onChange?: (val: boolean) => void;
}

export interface FormDropdownItemProps extends BaseProps {
  title: string;
  value: string;
  icon?: IconResolvable;
}

export interface FormDropdownProps extends BaseProps {
  id: string;
  title?: string;
  defaultValue?: string;
  value?: string;
  onChange?: (val: string) => void;
  error?: string;
  info?: string;
  children?: any;
}

export interface FormDescriptionProps extends BaseProps {
  title?: string;
  text?: string;
  /** Markdown 内容预览（客户端 1.1.8.11 起），与 Detail 使用相同的安全渲染；提供时优先于 text。 */
  markdown?: string;
}

export interface FormPasswordFieldProps extends FormTextFieldProps {}

export interface MetricCardProps extends BaseProps {
  id?: string;
  label: string;
  value: string | number;
  subValue?: string;
  subtitle?: string;
  icon?: IconResolvable;
  progress?: number;
  trend?: "up" | "down" | "stable";
  status?: "normal" | "warning" | "danger" | "success";
  color?: ColorResolvable;
}

export interface MetricGridProps extends BaseProps {
  columns?: number;
  items?: MetricCardProps[];
  children?: any;
}

export interface SegmentedControlOption {
  value: string;
  label: string;
  icon?: IconResolvable;
  badge?: number | string;
}

export interface SegmentedControlProps extends BaseProps {
  value: string;
  options: SegmentedControlOption[];
  onChange?: (value: string) => void;
}

export interface FormProps extends BaseProps {
  navigationTitle?: string;
  isLoading?: boolean;
  fileInput?: FileInputConfig;
  onFileInput?: (payload: FileInputPayload) => void;
  actions?: ViewDescriptor | any;
  children?: any;
}

// -------------------------------------------------------------
// 全局 JSX 命名空间支持
// -------------------------------------------------------------
declare global {
  namespace JSX {
    interface Element extends ViewDescriptor<any> {}
    interface ElementClass {
      render(): any;
    }
    interface IntrinsicElements {
      [elemName: string]: any;
    }
    interface IntrinsicAttributes {
      key?: string | number | null;
    }
  }
}
