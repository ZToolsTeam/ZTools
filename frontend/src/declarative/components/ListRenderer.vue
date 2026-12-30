<template>
  <div class="flex flex-col h-full overflow-hidden select-none">
    <!-- 第一段 Row 1：置顶统一搜索栏 + 内嵌视图切换胶囊 + 作用域下拉选择器（固定 40px，有无下拉框高度一致） -->
    <div class="decl-search-bar h-10 flex-shrink-0 px-4 border-b border-[var(--rc-card-border)] flex items-center gap-2.5 bg-[var(--rc-surface-subtle)]">
      <DeclarativeIcon icon="magnifying-glass" :size="16" class="text-[var(--rc-text-muted)] flex-shrink-0" />
      <input
        ref="searchInputRef"
        data-decl-role="search-input"
        :value="isSearchComposing ? localSearchText : (descriptor.props?.searchText ?? localSearchText)"
        type="text"
        :placeholder="descriptor.props?.searchBarPlaceholder || t('declarative.list.searchPlaceholder')"
        :aria-label="descriptor.props?.searchBarPlaceholder || t('declarative.list.searchAriaLabel')"
        class="flex-1 min-w-[140px] bg-transparent text-sm text-[var(--rc-text-primary)] placeholder:text-[var(--rc-text-faint)] outline-none"
        @input="handleSearchInput"
        @compositionstart="handleSearchCompositionStart"
        @compositionend="handleSearchCompositionEnd"
        @mousedown="markSearchEditMode"
        @click="markSearchEditMode"
        @keydown.down="handleSearchVertical($event, 1)"
        @keydown.up="handleSearchVertical($event, -1)"
        @keydown.left="handleSearchArrow($event, 'nav')"
        @keydown.right="handleSearchArrow($event, 'sub')"
      />

      <!-- 全局搜索框一键清空按钮（有输入内容时出现，清空后保留焦点） -->
      <button
        v-if="showSearchClearBtn"
        type="button"
        data-decl-role="search-clear-btn"
        class="inline-flex items-center justify-center w-6 h-6 rounded-full text-[var(--rc-text-muted)] hover:text-[var(--rc-text-primary)] hover:bg-[var(--rc-surface-hover)] transition-colors flex-shrink-0 cursor-pointer"
        :title="t('common.clear')"
        :aria-label="t('common.clear')"
        @mousedown.prevent
        @click="handleSearchClear"
      >
        <CircleXIcon class="w-4 h-4" aria-hidden="true" />
      </button>

      <!-- 内嵌紧凑型分段控制器 (SegmentedControl，仅在无右侧下拉框且非工作台双栏模式时展示，防顶栏重复) -->
      <div
        v-if="!searchBarAccessory && !workbenchPanelData && segmentedControlData?.options && segmentedControlData.options.length > 0"
        role="radiogroup"
        :aria-label="cleanUiText(segmentedControlData.ariaLabel || segmentedControlData.title || t('declarative.list.viewSwitch'))"
        class="decl-segmented-group flex items-center gap-1 p-0.5 rounded-lg flex-shrink-0"
      >
        <button
          v-for="(opt, optIdx) in segmentedControlData.options"
          :key="opt.value"
          :ref="el => registerSegmentBtnEl(optIdx, el)"
          type="button"
          role="radio"
          :aria-checked="isSegmentOptionSelected(opt, optIdx) ? 'true' : 'false'"
          :tabindex="isSegmentOptionSelected(opt, optIdx) ? 0 : -1"
          class="decl-segmented-btn px-2 py-0.5 rounded-md text-[length:var(--rc-fs-caption)] font-medium transition-all duration-150 flex items-center gap-1 flex-shrink-0"
          :class="{ 'is-selected': segmentedControlData.value === opt.value }"
          @click="handleSegmentedChange(opt.value)"
          @keydown.left.stop.prevent="stepSegmentedOption(optIdx, -1)"
          @keydown.right.stop.prevent="stepSegmentedOption(optIdx, 1)"
        >
          <DeclarativeIcon v-if="opt.icon" :icon="opt.icon" :size="11" />
          <span>{{ cleanUiText(opt.label) }}</span>
          <span
            v-if="opt.badge !== undefined"
            class="px-1 rounded text-[length:var(--rc-fs-caption)] tabular-nums opacity-80"
          >
            {{ opt.badge }}
          </span>
        </button>
      </div>

      <!-- 搜索栏右侧下拉筛选器 (List.Dropdown) -->
      <div v-if="searchBarAccessory" class="flex-shrink-0">
        <RcSelect
          size="small"
          class="list-dropdown"
          :value="dropdownValue"
          :options="dropdownSelectOptions"
          :dropdown-match-select-width="false"
          placement="bottomRight"
          :aria-label="cleanUiText(searchBarAccessory.props?.tooltip || searchBarAccessory.props?.title || t('declarative.list.filter'))"
          @update:value="handleDropdownChange"
        />
      </div>

      <!-- 加载微动效 -->
      <SpinnerIcon v-if="descriptor.props?.isLoading" class="w-4 h-4 text-[var(--rc-text-muted)] flex-shrink-0" aria-hidden="true" />
    </div>

    <!-- 可选：紧贴搜索栏下方的横向快捷搜索胶囊条（如「最近搜索」） -->
    <div
      v-if="quickChipsData && quickChipsData.items.length > 0"
      data-decl-role="recent-searches-bar"
      class="decl-recent-searches-bar px-4 py-1.5 border-b border-[var(--rc-card-border)] bg-[var(--rc-surface-subtle)] flex items-center gap-1.5 text-[length:var(--rc-fs-caption)] flex-shrink-0 min-w-0"
    >
      <span v-if="quickChipsData.label" class="text-[var(--rc-text-muted)] whitespace-nowrap flex-shrink-0 mr-0.5">
        {{ cleanUiText(quickChipsData.label) }}
      </span>
      <div class="flex items-center gap-1.5 overflow-x-auto flex-nowrap min-w-0 flex-1">
        <div
          v-for="chip in quickChipsData.items"
          :key="chip"
          role="button"
          tabindex="0"
          class="decl-recent-chip inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--rc-card-border)] bg-[var(--rc-card-bg)] text-[var(--rc-text-secondary)] hover:border-[var(--rc-accent)] hover:text-[var(--rc-accent)] transition-colors cursor-pointer max-w-[180px] flex-shrink-0"
          @click="handleQuickChipSelect(chip)"
          @keydown.enter.prevent="handleQuickChipSelect(chip)"
          @keydown.space.prevent="handleQuickChipSelect(chip)"
        >
          <span class="truncate">{{ chip }}</span>
          <button
            v-if="typeof quickChipsData.onDelete === 'function'"
            type="button"
            class="decl-recent-chip-del opacity-60 hover:opacity-100 leading-none px-0.5 cursor-pointer flex-shrink-0"
            :aria-label="`${t('common.delete')} ${chip}`"
            @click.stop="handleQuickChipDelete(chip)"
          >×</button>
        </div>
      </div>
      <button
        v-if="typeof quickChipsData.onClear === 'function'"
        type="button"
        class="ml-1 text-[var(--rc-text-muted)] hover:text-[var(--rc-danger)] whitespace-nowrap cursor-pointer px-1 flex-shrink-0"
        @click="handleQuickChipClear"
      >
        {{ cleanUiText(quickChipsData.clearLabel || t('common.clear')) }}
      </button>
    </div>

    <!-- 第一段 Row 2：单行极简全局状态条（左摘要 + 右 1~2 个全局动作，遵循黄金法则 1/2/3）；只有文字时高 30，右侧有 28px 控件时高 37 -->
    <div
      v-if="hasCompactSubHeader"
      class="min-h-[30px] px-4 py-1 border-b border-[var(--rc-card-border)] bg-[var(--rc-surface-subtle)] flex items-center justify-between gap-2 text-[length:var(--rc-fs-caption)] min-w-0 flex-shrink-0"
    >
      <div class="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
        <!-- 优先展示单行融合摘要 summaryText -->
        <span
          v-if="filterBarData?.summaryText"
          class="text-[length:var(--rc-fs-caption)] tabular-nums text-[var(--rc-text-secondary)] truncate decl-summary-text"
          :title="cleanUiText(filterBarData.summaryText)"
        >
          {{ cleanUiText(filterBarData.summaryText) }}
        </span>
        <!-- 若未传 summaryText 但传了 metricGrid，则内联为紧凑单行指标文本 -->
        <div
          v-else-if="metricGridData?.items && metricGridData.items.length > 0"
          class="flex items-center gap-2 overflow-x-auto no-scrollbar text-[length:var(--rc-fs-caption)] tabular-nums truncate decl-summary-metrics"
        >
          <span
            v-for="(m, mIdx) in metricGridData.items"
            :key="m.id || mIdx"
            class="text-[var(--rc-text-secondary)] whitespace-nowrap"
          >
            <span class="text-[var(--rc-text-muted)]">{{ cleanUiText(m.label) }}: </span>
            <strong class="text-[var(--rc-text-primary)]">{{ m.value }}</strong>
            <span v-if="mIdx < metricGridData.items.length - 1" class="mx-1.5 text-[var(--rc-text-faint)]">·</span>
          </span>
        </div>
      </div>

      <!-- 右侧紧凑筛选下拉（最多 2 组，与搜索框 searchBarAccessory 互斥）+ 全局轻量按钮 -->
      <div
        v-if="visibleFilterGroups.length > 0 || visibleGlobalActions.length > 0"
        class="flex items-center gap-1.5 flex-shrink-0 ml-auto"
      >
        <RcSelect
          v-for="group in visibleFilterGroups"
          :key="group.id || group.label"
          size="small"
          class="detail-param-select decl-filter-group-select"
          :value="group.value"
          :options="group.options.map((opt) => ({ label: cleanUiText(opt.label), value: opt.value }))"
          :dropdown-match-select-width="false"
          placement="bottomRight"
          :aria-label="cleanUiText(group.label || t('declarative.list.filter'))"
          @update:value="value => group.onChange && group.onChange(value)"
        />
        <button
          v-for="act in visibleGlobalActions"
          :key="act.id || act.label || act.title"
          type="button"
          :disabled="act.disabled"
          class="decl-global-action-btn h-7 px-2 rounded-md text-[length:var(--rc-fs-caption)] font-medium transition-all flex items-center gap-1 whitespace-nowrap"
          @click="runGlobalAction(act)"
        >
          <span>{{ cleanUiText(act.label || act.title) }}</span>
          <span v-if="act.badge !== undefined" class="tabular-nums text-[length:var(--rc-fs-caption)] px-1 rounded bg-[var(--rc-surface-subtle)]">{{ act.badge }}</span>
        </button>
      </div>
    </div>

    <!-- 列表主体容器；最近一次是键盘操作时不显示鼠标悬停高亮，避免与选中行混淆 -->
    <div
      class="flex-1 flex overflow-hidden min-h-0"
      :class="{ 'is-keyboard-nav': inputMode === 'keyboard' }"
      @mousemove="handlePointerMove"
    >
      <!-- 左侧区域：支持范式二 (32% 空间导航树)、范式三 (34% 参数与画布工作台) 或范式一 (单栏/48% 列表) -->
      <div
        ref="listScrollRef"
        class="overflow-y-auto declarative-scrollbar p-2 space-y-2.5 min-w-0"
        :class="[
          workbenchPanelData && subListData
            ? 'w-[34%] flex-shrink-0 border-r border-[var(--rc-card-border)] bg-[var(--rc-surface-subtle)]'
            : subListData
            ? 'w-[32%] flex-shrink-0 border-r border-[var(--rc-card-border)]'
            : descriptor.props?.isShowingDetail && selectedItem?.props?.detail
            ? 'w-[48%] flex-shrink-0'
            : 'flex-1'
        ]"
      >
        <!-- 范式三：左侧参数配置与画布工作台面板 (workbenchPanel) -->
        <div v-if="workbenchPanelData" class="space-y-2">
          <!-- 标题与副标题分行：副标题再长也不会把标题挤成省略号；插件没写标题时不显示 -->
          <div
            v-if="workbenchPanelData.title || workbenchPanelData.subtitle"
            class="px-2.5 py-1.5 rounded-lg bg-[var(--rc-surface-hover)] border border-[var(--rc-card-border)] shadow-[var(--rc-card-shadow)] flex flex-col gap-0.5 min-w-0 decl-workbench-head"
          >
            <span v-if="workbenchPanelData.title" class="text-xs font-semibold text-[var(--rc-text-primary)] break-words decl-workbench-title">
              {{ cleanUiText(workbenchPanelData.title) }}
            </span>
            <span v-if="workbenchPanelData.subtitle" class="text-[length:var(--rc-fs-caption)] tabular-nums text-[var(--rc-text-muted)] break-words decl-workbench-subtitle">
              {{ cleanUiText(workbenchPanelData.subtitle) }}
            </span>
          </div>

          <!-- 参数表单项列表 -->
          <div class="space-y-1 bg-[var(--rc-canvas)]/40 rounded-xl p-2 border border-[var(--rc-card-border)] shadow-[var(--rc-card-shadow)]">
            <div
              v-for="field in workbenchPanelData.fields || []"
              :key="field.id"
              :data-decl-field-id="field.id || undefined"
              class="flex items-start justify-between gap-2 py-0.5 border-b border-[var(--rc-border-subtle)] last:border-b-0"
            >
              <!-- 行高与右侧控件同为 28：单行时与控件居中对齐，右侧是多行说明时仍跟首行对齐 -->
              <span class="text-xs leading-7 text-[var(--rc-text-secondary)] font-medium flex-shrink-0">
                {{ cleanUiText(field.label) }}
              </span>

              <!-- 右侧参数控件与可选行内辅助动作按钮 -->
              <div class="flex items-center justify-end gap-1.5 min-w-0 min-h-7">
                <!-- 下拉选择型参数 -->
                <RcSelect
                  v-if="field.type === 'select' && field.options"
                  size="small"
                  :class="['detail-param-select', field.action ? 'has-field-action' : '']"
                  :value="field.value"
                  :options="field.options.map((opt) => ({ label: cleanUiText(opt.label), value: opt.value }))"
                  :dropdown-match-select-width="false"
                  placement="bottomRight"
                  :aria-label="cleanUiText(field.label)"
                  @update:value="value => field.onChange && field.onChange(value)"
                />

                <!-- 布尔开关型参数：与列表复选框同一套主题样式 -->
                <label
                  v-else-if="field.type === 'toggle'"
                  class="flex items-center gap-1.5 text-[length:var(--rc-fs-caption)] text-[var(--rc-text-secondary)] cursor-pointer decl-field-toggle"
                >
                  <DeclCheckbox
                    :checked="Boolean(field.value)"
                    :aria-label="cleanUiText(field.label)"
                    @change="value => field.onChange && field.onChange(value)"
                  />
                  <span>{{ field.value ? t('declarative.list.enabled') : t('declarative.list.disabled') }}</span>
                </label>

                <!-- 可编辑文本输入型参数（需显式声明 type === 'text' 且绑定 onChange 回调） -->
                <input
                  v-else-if="field.type === 'text' && typeof field.onChange === 'function'"
                  type="text"
                  class="h-7 px-2 text-[length:var(--rc-fs-caption)] text-[var(--rc-text-primary)] placeholder:text-[var(--rc-text-faint)] bg-[var(--rc-surface)] border border-[var(--rc-border)] disabled:opacity-[var(--rc-disabled-opacity)] disabled:cursor-not-allowed rounded-md outline-none min-w-0 w-[160px] max-w-[175px] transition-colors decl-field-input"
                  :class="{ 'has-field-action': Boolean(field.action) }"
                  :value="field.value == null ? '' : String(field.value)"
                  :placeholder="field.placeholder ? cleanUiText(field.placeholder) : ''"
                  :disabled="Boolean(field.disabled)"
                  :aria-label="cleanUiText(field.label)"
                  @input="e => field.onChange && field.onChange(e.target.value)"
                />

                <!-- 文本/只读展示型参数：短的代码型值（如 1920x1080、H.264）等宽单行；说明性文字用正文字体换行显示 -->
                <span
                  v-else-if="isCodeLikeValue(field.value)"
                  class="px-2 py-0.5 text-[length:var(--rc-fs-caption)] font-mono text-[var(--rc-text-secondary)] bg-[var(--rc-surface-hover)] border border-[var(--rc-card-border)] rounded-md truncate max-w-[175px] decl-field-code"
                  :title="displayText(field.value)"
                >
                  {{ displayText(field.value) }}
                </span>
                <span
                  v-else
                  class="px-2 py-1 text-[length:var(--rc-fs-caption)] leading-snug text-right text-[var(--rc-text-secondary)] bg-[var(--rc-surface-hover)] border border-[var(--rc-card-border)] rounded-md min-w-0 whitespace-normal break-words decl-field-text"
                >
                  {{ displayText(field.value) }}
                </span>

                <!-- 行内辅助动作按钮（例如采集源下拉框旁的刷新图标按钮） -->
                <button
                  v-if="field.action && typeof field.action.onAction === 'function'"
                  type="button"
                  data-decl-field-action
                  :data-decl-field-action-for="field.id || undefined"
                  class="decl-field-action-btn flex-shrink-0"
                  :class="{ 'is-icon-only': Boolean(field.action.icon) }"
                  :disabled="Boolean(field.action.disabled || field.action.loading)"
                  :title="cleanUiText(field.action.label)"
                  :aria-label="cleanUiText(field.action.label)"
                  @click.stop="handleWorkbenchFieldAction(field)"
                >
                  <DeclarativeIcon
                    v-if="field.action.icon"
                    :icon="field.action.icon"
                    :size="13"
                    :class="{ 'animate-spin': Boolean(field.action.loading) }"
                  />
                  <span v-else class="truncate max-w-[72px]">{{ cleanUiText(field.action.label) }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- 底部输出预估 / 视觉预览摘要卡 (极简灰阶卡片，零彩色刺眼高亮) -->
          <div
            v-if="workbenchPanelData.previewCard"
            class="rounded-xl p-2.5 bg-[var(--rc-surface-hover)] border border-[var(--rc-card-border)] shadow-[var(--rc-card-shadow)] space-y-2"
          >
            <!-- 安全外链或 DataURL 封面预览图（固定 16:9 比例防 CLS，no-referrer 兼容防盗链） -->
            <div
              v-if="previewCardImageUrl"
              class="w-full aspect-video rounded-lg overflow-hidden bg-[var(--rc-canvas)] border border-[var(--rc-card-border)] decl-preview-cover"
            >
              <img
                :src="previewCardImageUrl"
                :alt="cleanUiText(workbenchPanelData.previewCard.title)"
                referrerpolicy="no-referrer"
                class="w-full h-full object-cover"
                @error="failedPreviewImageUrl = previewCardImageUrl"
              />
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-semibold text-[var(--rc-text-primary)] line-clamp-2 break-words">
                {{ cleanUiText(workbenchPanelData.previewCard.title) }}
              </span>
              <span
                v-if="workbenchPanelData.previewCard.badge"
                class="px-1.5 py-0.5 text-[length:var(--rc-fs-caption)] tabular-nums rounded bg-[var(--rc-surface-active)] text-[var(--rc-text-secondary)] border border-[var(--rc-card-border)] flex-shrink-0"
              >
                {{ cleanUiText(workbenchPanelData.previewCard.badge) }}
              </span>
            </div>
            <p v-if="workbenchPanelData.previewCard.subtitle" class="text-[length:var(--rc-fs-caption)] text-[var(--rc-text-muted)] leading-snug break-words">
              {{ cleanUiText(workbenchPanelData.previewCard.subtitle) }}
            </p>
            <div
              v-if="workbenchPanelData.previewCard.metrics && workbenchPanelData.previewCard.metrics.length > 0"
              class="grid grid-cols-2 gap-1.5 pt-0.5"
            >
              <div
                v-for="(m, mIdx) in workbenchPanelData.previewCard.metrics"
                :key="mIdx"
                class="px-2 py-1.5 rounded-lg bg-[var(--rc-canvas)]/50 border border-[var(--rc-card-border)] flex flex-col"
              >
                <span class="text-[length:var(--rc-fs-caption)] text-[var(--rc-text-muted)]">{{ cleanUiText(m.label) }}</span>
                <span class="text-xs tabular-nums font-semibold text-[var(--rc-text-primary)]">
                  {{ m.value }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 分组遍历 (仅在未启用 workbenchPanelData 时展示左侧导航列表，避免参数面板下方重复堆砌) -->
        <div
          v-if="!workbenchPanelData"
          :class="isCardSectionLayout && sections.length > 0 ? 'decl-section-cards-grid' : 'space-y-2.5'"
          :data-decl-section-layout="isCardSectionLayout ? 'cards' : 'list'"
          role="listbox"
          :aria-label="subListData ? t('declarative.list.navAriaLabel') : t('declarative.list.resultsAriaLabel')"
          data-decl-listbox
        >
          <div
            v-for="(sec, sIdx) in sections"
            :key="sec.id ?? sIdx"
            :data-decl-section-id="sec.id || undefined"
            class="decl-section relative"
            :class="{
              'space-y-0.5': !isCardSectionLayout,
              'is-card': isCardSectionLayout,
              'is-card-active': isCardSectionLayout && isSectionSelected(sec),
              'is-section-dragging': Boolean(sec.id && draggingSectionId === sec.id),
              'is-drop-before': Boolean(sec.id && dropTargetSection?.id === sec.id && dropTargetSection?.position === 'before'),
              'is-drop-after': Boolean(sec.id && dropTargetSection?.id === sec.id && dropTargetSection?.position === 'after')
            }"
            :role="sec.title ? 'group' : undefined"
            :aria-label="sec.title ? cleanUiText(sec.title) : undefined"
            @dragover="handleSectionDragOver(sec, $event)"
            @dragleave="handleSectionDragLeave(sec, $event)"
            @drop="handleSectionDrop(sec, $event)"
          >
            <!-- 分组标题：11px 弱化纯文字，不加背景与边框；支持折叠、手柄拖拽与右侧轻量操作 -->
            <div
              v-if="sec.title || sec.collapsible || sec.checkable || sec.headerActions.length > 0 || sec.onMoveUp || sec.onMoveDown"
              class="decl-section-title px-2 pt-1 pb-0.5 text-[length:var(--rc-fs-caption)] font-medium text-[var(--rc-text-muted)] flex items-center justify-between gap-2"
              :class="{
                'is-collapsible cursor-pointer': sec.collapsible
              }"
              @click="sec.collapsible && toggleSectionCollapse(sec)"
            >
              <div class="flex items-center gap-1.5 min-w-0 flex-1">
                <span
                  v-if="sec.reorderable && sec.id"
                  data-decl-section-drag-handle
                  draggable="true"
                  class="decl-section-drag-handle inline-flex items-center justify-center flex-shrink-0"
                  :title="t('declarative.list.dragToReorderSection')"
                  :aria-label="t('declarative.list.dragToReorderSection')"
                  @click.stop
                  @dragstart="handleSectionDragStart(sec, $event)"
                  @dragend="clearSectionDragState"
                >
                  <svg class="w-3 h-3" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                    <circle cx="4" cy="2.5" r="0.9" />
                    <circle cx="8" cy="2.5" r="0.9" />
                    <circle cx="4" cy="6" r="0.9" />
                    <circle cx="8" cy="6" r="0.9" />
                    <circle cx="4" cy="9.5" r="0.9" />
                    <circle cx="8" cy="9.5" r="0.9" />
                  </svg>
                </span>
                <span v-if="sec.checkable" class="inline-flex items-center flex-shrink-0" @click.stop>
                  <DeclCheckbox
                    :checked="sec.checked"
                    :aria-label="t('declarative.list.selectAllSection', { title: cleanUiText(sec.title) })"
                    @change="value => sec.onCheckChange && sec.onCheckChange(value)"
                  />
                </span>
                <button
                  v-if="sec.collapsible"
                  type="button"
                  data-decl-section-toggle
                  :aria-expanded="sec.collapsed ? 'false' : 'true'"
                  :title="sec.collapsed ? t('declarative.list.expandSection') : t('declarative.list.collapseSection')"
                  class="decl-section-toggle-btn inline-flex items-center gap-1 min-w-0 text-left bg-transparent border-0 p-0 text-inherit font-inherit cursor-pointer"
                  @click.stop="toggleSectionCollapse(sec)"
                >
                  <svg
                    class="w-3 h-3 flex-shrink-0 transition-transform duration-150"
                    :class="sec.collapsed ? '' : 'rotate-90'"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M4.5 2.5L8 6L4.5 9.5" />
                  </svg>
                  <span v-if="sec.title" class="truncate">{{ cleanUiText(sec.title) }}</span>
                </button>
                <span v-else-if="sec.title" class="truncate">{{ cleanUiText(sec.title) }}</span>
              </div>

              <span
                v-if="sec.subtitle"
                class="text-[length:var(--rc-fs-caption)] tabular-nums text-[var(--rc-text-faint)] truncate max-w-[45%]"
                :title="cleanUiText(sec.subtitle)"
              >{{ cleanUiText(sec.subtitle) }}</span>

              <div
                v-if="sec.headerActions.length > 0 || sec.onMoveUp || sec.onMoveDown"
                class="flex items-center gap-1 flex-shrink-0"
              >
                <!-- 分组头自定义轻量操作按钮（最多 2 个；带 active 态的取消选中按钮在折叠后仍常驻醒目提醒） -->
                <button
                  v-for="act in sec.headerActions"
                  :key="act.id || act.title"
                  type="button"
                  :data-decl-section-action="act.id"
                  :data-decl-section-action-active="act.active ? 'true' : undefined"
                  :disabled="Boolean(act.disabled)"
                  :title="cleanUiText(act.title)"
                  :aria-label="cleanUiText(act.title)"
                  class="decl-section-action-btn flex-shrink-0"
                  :class="{
                    'is-icon-only': Boolean(act.icon) && !act.label,
                    'is-active': Boolean(act.active)
                  }"
                  @click.stop="runSectionHeaderAction(act)"
                >
                  <DeclarativeIcon v-if="act.icon" :icon="act.icon" :size="12" />
                  <span v-if="act.label" class="truncate max-w-[72px]">{{ cleanUiText(act.label) }}</span>
                  <span v-else-if="!act.icon" class="truncate max-w-[64px]">{{ cleanUiText(act.title) }}</span>
                </button>

                <!-- 分组上移 / 下移小图标按钮（Hover / focus-visible 显现） -->
                <div
                  v-if="sec.onMoveUp || sec.onMoveDown"
                  class="flex items-center gap-0.5 flex-shrink-0"
                >
                  <button
                    type="button"
                    data-decl-section-move="up"
                    :disabled="sec.canMoveUp === false || !sec.onMoveUp"
                    :title="t('declarative.list.moveSectionUp')"
                    :aria-label="t('declarative.list.moveSectionUp')"
                    class="decl-section-move-btn"
                    @click.stop="moveSection(sec, 'up')"
                  >
                    <svg class="w-3 h-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M2.5 7.5L6 4L9.5 7.5" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    data-decl-section-move="down"
                    :disabled="sec.canMoveDown === false || !sec.onMoveDown"
                    :title="t('declarative.list.moveSectionDown')"
                    :aria-label="t('declarative.list.moveSectionDown')"
                    class="decl-section-move-btn"
                    @click.stop="moveSection(sec, 'down')"
                  >
                    <svg class="w-3 h-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M2.5 4.5L6 8L9.5 4.5" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>

            <!-- Items 遍历（折叠时隐藏，不进入键盘序列；卡片模式下在固定视口高度容器内独立滚动） -->
            <div
              v-if="!sec.collapsed"
              class="decl-section-items"
              :class="isCardSectionLayout ? 'decl-section-card-body declarative-scrollbar' : 'space-y-0.5'"
              :style="cardBodyStyle"
              :data-decl-section-card-body="isCardSectionLayout ? 'true' : undefined"
            >
              <div
                v-for="(item, iIdx) in sec.items"
                :key="item.props?.id ?? item.key ?? `${sIdx}-${iIdx}`"
                :ref="el => registerItemEl(item, el)"
                role="option"
                :aria-selected="selectedItem === item ? 'true' : 'false'"
                :data-decl-row-active="item.props?.active ? 'true' : undefined"
                class="decl-row flex items-center justify-between pl-[7px] pr-2.5 py-2 rounded-[var(--rc-radius-md)] text-sm cursor-pointer transition-colors duration-100"
                :class="{
                  'is-card-row': isCardSectionLayout,
                  'is-selected': selectedItem === item,
                  'is-active': Boolean(item.props?.active),
                  'is-dim': selectedItem === item && hasNavPane && !isNavPaneActive
                }"
                @mousedown="keepSearchFocus"
                @click="selectItem(item, true)"
                @dblclick="emit('trigger-primary', item)"
                @contextmenu.prevent="handleContextMenu(item, $event)"
              >
                <!-- 左侧选中标记（与悬浮条一致的小方块）、激活态前置勾选徽标、复选框、图标与文本 -->
                <div class="decl-row-main flex items-center gap-2 min-w-0 flex-1 overflow-hidden pr-2">
                  <span class="decl-row-marker mr-1" aria-hidden="true"></span>
                  <span
                    v-if="item.props?.active"
                    data-decl-active-badge
                    class="decl-row-active-badge flex-shrink-0"
                    aria-hidden="true"
                  >
                    <svg class="w-2.5 h-2.5" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M2.5 6.2L5 8.7L9.5 3.5" />
                    </svg>
                  </span>
                  <DeclCheckbox
                    v-if="item.props?.checkable"
                    :checked="item.props?.checked ?? false"
                    :aria-label="t('declarative.list.checkItem', { title: displayText(item.props?.title) })"
                    @change="toggleItemCheck(item)"
                  />
                  <DeclarativeIcon
                    v-if="item.props?.icon"
                    :icon="resolveRowIcon(item)"
                    :size="rowIconSize(resolveRowIcon(item), 15)"
                    class="decl-row-icon"
                  />
                  <div class="flex flex-col justify-center min-w-0 flex-1 overflow-hidden">
                    <span
                      class="decl-row-title truncate font-medium leading-snug text-[length:var(--rc-fs-body)]"
                      :title="displayText(item.props?.title)"
                    >{{ displayText(item.props?.title) }}</span>
                    <span
                      v-if="item.props?.subtitle"
                      class="text-[length:var(--rc-fs-caption)] text-[var(--rc-text-muted)] truncate leading-tight"
                      :title="displayText(item.props.subtitle)"
                    >
                      {{ displayText(item.props.subtitle) }}
                    </span>
                  </div>
                </div>

                <!-- 次要行尾按钮放在 Accessories 左侧，避免不同行的按钮数量差异导致右侧标签与主按钮列错位 -->
                <div
                  v-if="canShowInlineRowActions && getRowActions(item).length === 2"
                  class="decl-row-actions flex items-center flex-shrink-0 mr-1"
                  :class="{ 'is-keep-visible': isRowKeepVisible(item) }"
                >
                  <button
                    type="button"
                    data-decl-row-secondary
                    class="decl-row-action-btn is-secondary"
                    :title="resolveActionTitle(getRowActions(item)[1])"
                    @mousedown.stop.prevent
                    @click.stop="handleRowInlineActionClick(item, getRowActions(item)[1])"
                  >
                    <DeclarativeIcon
                      v-if="getRowActions(item)[1].props?.icon"
                      :icon="getRowActions(item)[1].props.icon"
                      :size="13"
                      class="flex-shrink-0"
                    />
                    <span class="truncate">{{ resolveActionTitle(getRowActions(item)[1]) }}</span>
                  </button>
                </div>

                <!-- 右侧 Accessories：与右栏明细共用同一组件 -->
                <div v-if="item.props?.accessories?.length" class="flex items-center justify-end gap-1.5 flex-shrink-0 max-w-[45%] overflow-hidden">
                  <ListAccessory v-for="(acc, aIdx) in item.props.accessories" :key="aIdx" :accessory="acc" />
                </div>

                <!-- 行尾快捷操作区：宽列表单/双动作直接展示按钮，>=3 动作主按钮+···；非激活行仅悬停/选中显现 -->
                <div
                  v-if="canShowInlineRowActions && getRowActions(item).length > 0"
                  class="decl-row-actions flex items-center gap-1.5 flex-shrink-0 ml-1"
                  :class="{ 'is-keep-visible': isRowKeepVisible(item) }"
                >
                  <button
                    type="button"
                    data-decl-row-primary
                    class="decl-row-action-btn"
                    :class="isRowStopAction(getRowActions(item)[0]) ? 'is-stop' : 'is-primary'"
                    :title="resolveActionTitle(getRowActions(item)[0])"
                    @mousedown.stop.prevent
                    @click.stop="handleRowInlineActionClick(item, getRowActions(item)[0])"
                  >
                    <DeclarativeIcon
                      v-if="getRowActions(item)[0].props?.icon"
                      :icon="getRowActions(item)[0].props.icon"
                      :size="13"
                      class="flex-shrink-0"
                    />
                    <span class="truncate">{{ resolveActionTitle(getRowActions(item)[0]) }}</span>
                  </button>
                  <button
                    v-if="getRowActions(item).length >= 3"
                    type="button"
                    data-decl-row-more
                    class="decl-row-more-btn flex-shrink-0"
                    :title="rowMoreTitle"
                    :aria-label="rowMoreTitle"
                    @mousedown.stop.prevent
                    @click.stop="handleRowMoreClick(item, $event)"
                  >
                    <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                      <circle cx="3" cy="8" r="1.25" />
                      <circle cx="8" cy="8" r="1.25" />
                      <circle cx="13" cy="8" r="1.25" />
                    </svg>
                  </button>
                  <span v-else class="w-6 flex-shrink-0" aria-hidden="true" />
                </div>
                <button
                  v-else-if="hasRowActions(item)"
                  type="button"
                  data-decl-row-more
                  class="decl-row-more-btn flex-shrink-0 ml-1"
                  :title="rowMoreTitle"
                  :aria-label="rowMoreTitle"
                  @mousedown.stop.prevent
                  @click.stop="handleRowMoreClick(item, $event)"
                >
                  <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="3" cy="8" r="1.25" />
                    <circle cx="8" cy="8" r="1.25" />
                    <circle cx="13" cy="8" r="1.25" />
                  </svg>
                </button>
              </div>
              <div
                v-if="isCardSectionLayout && sec.items.length === 0"
                class="decl-section-card-empty"
                data-decl-section-card-empty
              >
                {{ sec.subtitle ? cleanUiText(sec.subtitle) : t('declarative.empty.noItems') }}
              </div>
            </div>
          </div>

          <!-- 插件用 List.EmptyView 声明了空状态时用它的图标、标题和说明；加载中仍先显示转圈，不下结论 -->
          <DeclEmptyState
            v-if="flatItems.length === 0 && sections.length === 0"
            class="decl-list-empty"
            compact
            :loading="Boolean(descriptor.props?.isLoading)"
            :icon="pluginEmptyView?.icon || (hasSearchText() ? 'magnifying-glass' : '')"
            :title="pluginEmptyView && !descriptor.props?.isLoading ? pluginEmptyView.title : listEmptyText"
            :description="pluginEmptyView && !descriptor.props?.isLoading ? pluginEmptyView.description : ''"
          />
        </div>
      </div>

      <!-- 方案二/三：右侧联动可操作文件/任务列表 (占 66%~68% 宽) -->
      <div
        v-if="subListData"
        :class="workbenchPanelData ? 'w-[66%]' : 'w-[68%]'"
        class="flex-1 flex flex-col overflow-hidden bg-[var(--rc-surface-subtle)]"
      >
        <!-- 右栏顶部状态与全选控制栏：插件没写标题、也不可全选时不显示 -->
        <div
          v-if="subListData.title || subListData.subtitle || subListData.checkable"
          class="px-4 py-1.5 border-b border-[var(--rc-card-border)] flex items-center justify-between gap-2 bg-[var(--rc-surface-subtle)] decl-sublist-head"
        >
          <div class="flex items-center gap-2 min-w-0">
            <DeclCheckbox
              v-if="subListData.checkable"
              :checked="subListData.checked ?? false"
              :aria-label="t('declarative.list.selectAll')"
              @change="value => subListData.onCheckChange && subListData.onCheckChange(value)"
            />
            <span v-if="subListData.title" class="text-xs font-semibold text-[var(--rc-text-primary)] truncate">{{ cleanUiText(subListData.title) }}</span>
          </div>
          <span v-if="subListData.subtitle" class="text-[length:var(--rc-fs-caption)] tabular-nums text-[var(--rc-text-muted)] flex-shrink-0">
            {{ cleanUiText(subListData.subtitle) }}
          </span>
        </div>

        <!-- 右栏可勾选、带单色体积进度条的明细列表 -->
        <div
          ref="subListScrollRef"
          class="flex-1 overflow-y-auto declarative-scrollbar p-2 space-y-0.5"
          role="listbox"
          :aria-label="cleanUiText(subListData.title) || t('declarative.list.detailsAriaLabel')"
          aria-multiselectable="true"
          data-decl-sublistbox
        >
          <div
            v-for="(fItem, fIdx) in subListItems"
            :key="fItem.props?.id ?? fItem.key ?? `sub-${fIdx}`"
            :ref="el => registerSubItemEl(fItem, el)"
            role="option"
            :aria-selected="selectedSubItem === fItem ? 'true' : 'false'"
            class="decl-row flex items-center justify-between pl-[7px] pr-3 py-2 rounded-[var(--rc-radius-md)] text-sm cursor-pointer transition-colors duration-100"
            :class="{
              'is-selected': selectedSubItem === fItem,
              'is-dim': selectedSubItem === fItem && isNavPaneActive
            }"
            @mousedown="keepSearchFocus"
            @click="selectSubItem(fItem, true)"
            @dblclick="emit('trigger-primary', fItem)"
            @contextmenu.prevent="handleSubContextMenu(fItem, $event)"
          >
            <!-- 左侧选中标记 + 复选框/线性锁图标 + 标题与副标题 -->
            <div class="decl-row-main flex items-center gap-2.5 min-w-0 flex-1 overflow-hidden pr-3">
              <span class="decl-row-marker mr-0.5" aria-hidden="true"></span>
              <DeclCheckbox
                v-if="fItem.props?.checkable"
                :checked="fItem.props?.checked ?? false"
                :aria-label="t('declarative.list.checkItem', { title: displayText(fItem.props?.title) })"
                @change="toggleItemCheck(fItem)"
              />
              <!-- 只有插件明确声明不可勾选（checkable: false）或给出锁定原因时才显示锁；未设置 checkable 的普通行不显示 -->
              <span
                v-else-if="isSubItemLocked(fItem)"
                class="w-3.5 h-3.5 flex items-center justify-center text-[var(--rc-text-muted)] flex-shrink-0 decl-sub-lock"
                :title="subItemLockedReason(fItem)"
              >
                <DeclarativeIcon icon="lock" :size="13" />
              </span>
              <DeclarativeIcon
                v-if="fItem.props?.icon"
                :icon="resolveRowIcon(fItem)"
                :size="rowIconSize(resolveRowIcon(fItem), 16)"
                class="decl-row-icon"
              />
              <div class="flex flex-col justify-center min-w-0 flex-1 overflow-hidden">
                <span
                  class="decl-row-title truncate font-medium leading-snug text-[length:var(--rc-fs-body)]"
                  :title="displayText(fItem.props?.title)"
                >{{ displayText(fItem.props?.title) }}</span>
                <span
                  v-if="fItem.props?.subtitle"
                  class="text-[length:var(--rc-fs-caption)] text-[var(--rc-text-muted)] truncate leading-tight"
                  :title="displayText(fItem.props.subtitle)"
                >
                  {{ displayText(fItem.props.subtitle) }}
                </span>
              </div>
            </div>

            <!-- 次要行尾按钮放在 Accessories 左侧，对齐右侧标签与主按钮列 -->
            <div
              v-if="getRowActions(fItem).length === 2"
              class="decl-row-actions flex items-center flex-shrink-0 mr-1"
              :class="{ 'is-keep-visible': isRowKeepVisible(fItem) }"
            >
              <button
                type="button"
                data-decl-row-secondary
                class="decl-row-action-btn is-secondary"
                :title="resolveActionTitle(getRowActions(fItem)[1])"
                @mousedown.stop.prevent
                @click.stop="handleSubRowInlineActionClick(fItem, getRowActions(fItem)[1])"
              >
                <DeclarativeIcon
                  v-if="getRowActions(fItem)[1].props?.icon"
                  :icon="getRowActions(fItem)[1].props.icon"
                  :size="13"
                  class="flex-shrink-0"
                />
                <span class="truncate">{{ resolveActionTitle(getRowActions(fItem)[1]) }}</span>
              </button>
            </div>

            <!-- 右侧 Accessories：与左栏共用同一组件 -->
            <div v-if="fItem.props?.accessories?.length" class="flex items-center justify-end gap-2 flex-shrink-0 max-w-[45%] overflow-hidden">
              <ListAccessory v-for="(acc, aIdx) in fItem.props.accessories" :key="aIdx" :accessory="acc" />
            </div>

            <!-- 右栏行尾快捷操作区（同样遵循单/双动作直出 + >=3 主按钮与···） -->
            <div
              v-if="getRowActions(fItem).length > 0"
              class="decl-row-actions flex items-center gap-1.5 flex-shrink-0 ml-1"
              :class="{ 'is-keep-visible': isRowKeepVisible(fItem) }"
            >
              <button
                type="button"
                data-decl-row-primary
                class="decl-row-action-btn"
                :class="isRowStopAction(getRowActions(fItem)[0]) ? 'is-stop' : 'is-primary'"
                :title="resolveActionTitle(getRowActions(fItem)[0])"
                @mousedown.stop.prevent
                @click.stop="handleSubRowInlineActionClick(fItem, getRowActions(fItem)[0])"
              >
                <DeclarativeIcon
                  v-if="getRowActions(fItem)[0].props?.icon"
                  :icon="getRowActions(fItem)[0].props.icon"
                  :size="13"
                  class="flex-shrink-0"
                />
                <span class="truncate">{{ resolveActionTitle(getRowActions(fItem)[0]) }}</span>
              </button>
              <button
                v-if="getRowActions(fItem).length >= 3"
                type="button"
                data-decl-row-more
                class="decl-row-more-btn flex-shrink-0"
                :title="rowMoreTitle"
                :aria-label="rowMoreTitle"
                @mousedown.stop.prevent
                @click.stop="handleSubRowMoreClick(fItem, $event)"
              >
                <svg class="w-3.5 h-3.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <circle cx="3" cy="8" r="1.25" />
                  <circle cx="8" cy="8" r="1.25" />
                  <circle cx="13" cy="8" r="1.25" />
                </svg>
              </button>
              <span v-else class="w-6 flex-shrink-0" aria-hidden="true" />
            </div>
          </div>

          <DeclEmptyState
            v-if="subListItems.length === 0"
            class="decl-sublist-empty"
            compact
            :loading="Boolean(descriptor.props?.isLoading)"
            :title="subListData.emptyText ? cleanUiText(subListData.emptyText) : listEmptyText"
          />
        </div>
      </div>

      <!-- 右侧 Detail 分栏 (仅在无 subListData 且启用了 isShowingDetail 时展示) -->
      <div
        v-else-if="descriptor.props?.isShowingDetail && selectedItem?.props?.detail"
        class="w-[52%] min-h-0 border-l border-[var(--rc-card-border)] overflow-hidden flex flex-col bg-[var(--rc-surface-subtle)]"
      >
        <DetailRenderer
          ref="listDetailRef"
          :descriptor="selectedItem.props.detail"
          :is-list-detail="true"
          :item-key="getItemKey(selectedItem)"
          :actions="activeActions"
          @trigger-action="act => emit('trigger-action', act)"
          @open-action-panel="emit('open-action-panel')"
        />
      </div>
    </div>
  </div>
</template>

<script setup>
import { CircleXIcon } from '@lucide/vue'
import { SpinnerIcon } from '@/utils/appIcons'
import { RcSelect } from '@/components/base'
import { ref, computed, watch, onMounted, nextTick } from "vue";
import DeclarativeIcon from "./DeclarativeIcon.vue";
import DetailRenderer from "./DetailRenderer.vue";
import DeclCheckbox from "./DeclCheckbox.vue";
import DeclEmptyState from "./DeclEmptyState.vue";
import ListAccessory from "./ListAccessory.vue";
import { cleanUiText, displayText, resolveActionTitle, isDestructiveAction } from "../uiText.js";
import { normalizeIconName } from "../icons.js";
import { resolveColoredFileTypeIcon } from "@/utils/fileTypeIcon";
import { SHELL_SHORTCUTS } from "@/utils/shellShortcuts.js";
import { shortcutLabel } from "@/utils/platform.js";
import { useAppI18n } from "@/i18n";

const { t, locale } = useAppI18n();

const rowMoreTitle = computed(() => {
  void locale.value;
  return SHELL_SHORTCUTS.ACTION_PANEL
    ? t("declarative.list.moreActionsTitle", { shortcut: shortcutLabel(SHELL_SHORTCUTS.ACTION_PANEL) })
    : t("declarative.list.moreActionsTitleNoShortcut");
});

const props = defineProps({
  descriptor: {
    type: Object,
    required: true
  },
  initialSnapshot: {
    type: Object,
    default: null
  },
  footerActions: {
    type: Array,
    default: () => []
  },
  activeActions: {
    type: Array,
    default: () => []
  }
});

const emit = defineEmits(["select", "trigger-primary", "trigger-action", "action-panel-change", "open-action-panel", "action-error"]);

/** 状态栏按钮与动作面板一致：等待插件回调，失败交给视图如实提示，不能静默 */
async function runGlobalAction(act) {
  if (!act || act.disabled || typeof act.onAction !== "function") return;
  try {
    await act.onAction();
  } catch (err) {
    console.error("[ListRenderer] 状态栏动作执行失败:", err);
    emit("action-error", err);
  }
}

const searchInputRef = ref(null);
const listScrollRef = ref(null);
const subListScrollRef = ref(null);
const listDetailRef = ref(null);
const localSearchText = ref("");
const isSearchComposing = ref(false);
const selectedItem = ref(null);
const selectedSubItem = ref(null);
// 布局二（左导航 + 右可勾选明细）键盘焦点所在栏：'sub' 右栏明细（默认）/ 'nav' 左栏导航
const activePane = ref("sub");
const itemElements = new Map();
// 最近一次的操作方式：'keyboard' 时不显示鼠标悬停高亮，避免悬停行和选中行同时高亮分不清
const inputMode = ref("pointer");
let lastPointer = null;
let filtersRestored = false;
let selectionRestored = false;
let subSelectionRestored = false;

/** 鼠标真的移动了才切回鼠标模式（列表滚动时浏览器补发的同位置事件不算） */
function handlePointerMove(e) {
  const pos = `${e?.screenX ?? ""},${e?.screenY ?? ""}`;
  if (lastPointer === pos) return;
  lastPointer = pos;
  inputMode.value = "pointer";
}

function markKeyboardNav() {
  inputMode.value = "keyboard";
}

function markSearchEditMode() {
  inputMode.value = "pointer";
}

function registerItemEl(item, el) {
  if (el) {
    itemElements.set(item, el);
  } else {
    itemElements.delete(item);
  }
}

// 右栏子列表行的 DOM，用于键盘选择后滚动到可视区（行卸载时删除，避免旧条目堆积）
const subItemElements = new Map();
function registerSubItemEl(item, el) {
  if (el) subItemElements.set(item, el);
  else subItemElements.delete(item);
}

// 搜索词变化后，下一批结果到来时把选中项重置到第一项（对齐 Raycast）；用户手动 ↑↓ / 点击后取消
let pendingResetToFirst = false;
// 最近一次已应用的受控 selectedItemId（只在插件改变它时生效，不和用户的方向键选择抢）
let lastAppliedSelectedItemId = null;

// 分组拖拽排序状态
const draggingSectionId = ref(null);
const dropTargetSection = ref(null);

function clearSectionDragState() {
  draggingSectionId.value = null;
  dropTargetSection.value = null;
}

function readDragSectionId(e) {
  try {
    const raw = e?.dataTransfer?.getData?.("text/plain");
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function resolveDropPosition(e) {
  const current = e?.currentTarget;
  let rect = current && typeof current.getBoundingClientRect === "function" ? current.getBoundingClientRect() : null;
  if ((!rect || rect.height === 0) && e?.target && typeof e.target.getBoundingClientRect === "function") {
    const targetRect = e.target.getBoundingClientRect();
    if (targetRect && targetRect.height > 0) rect = targetRect;
  }
  if (!rect) return "after";
  const midY = rect.top + rect.height / 2;
  return typeof e?.clientY === "number" && e.clientY < midY ? "before" : "after";
}

function handleSectionDragStart(sec, e) {
  if (!sec?.reorderable || !sec.id) return;
  draggingSectionId.value = sec.id;
  if (e?.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData("text/plain", sec.id);
    } catch {
      // 测试环境或只读 dataTransfer 场景下已由 draggingSectionId 持有来源 ID
    }
    const headerEl = e.currentTarget?.closest?.(".decl-section-title");
    if (headerEl && typeof e.dataTransfer.setDragImage === "function") {
      try {
        e.dataTransfer.setDragImage(headerEl, 12, 12);
      } catch {
        // 忽略测试环境 setDragImage 异常
      }
    }
  }
}

function handleSectionDragOver(sec, e) {
  if (!sec?.reorderable || !sec.id) return;
  const fromId = draggingSectionId.value || readDragSectionId(e);
  if (!fromId || fromId === sec.id) return;
  e.preventDefault();
  if (e?.dataTransfer) {
    e.dataTransfer.dropEffect = "move";
  }
  dropTargetSection.value = {
    id: sec.id,
    position: resolveDropPosition(e)
  };
}

function handleSectionDragLeave(sec, e) {
  if (!sec?.id || dropTargetSection.value?.id !== sec.id) return;
  const current = e?.currentTarget;
  const related = e?.relatedTarget;
  if (current && related && typeof current.contains === "function" && current.contains(related)) {
    return;
  }
  dropTargetSection.value = null;
}

function handleSectionDrop(sec, e) {
  if (!sec?.reorderable || !sec.id) return;
  e.preventDefault();
  const fromId = draggingSectionId.value || readDragSectionId(e);
  const position =
    dropTargetSection.value?.id === sec.id
      ? dropTargetSection.value.position
      : resolveDropPosition(e);
  clearSectionDragState();
  if (!fromId || fromId === sec.id) return;
  if (typeof props.descriptor.props?.onSectionReorder === "function") {
    props.descriptor.props.onSectionReorder(fromId, sec.id, position);
  }
}

function toggleSectionCollapse(sec) {
  if (!sec?.collapsible) return;
  if (typeof sec.onCollapseChange === "function") {
    sec.onCollapseChange(!sec.collapsed);
  }
}

function moveSection(sec, direction) {
  if (!sec) return;
  if (direction === "up") {
    if (sec.canMoveUp === false || typeof sec.onMoveUp !== "function") return;
    sec.onMoveUp();
  } else if (direction === "down") {
    if (sec.canMoveDown === false || typeof sec.onMoveDown !== "function") return;
    sec.onMoveDown();
  }
}

/** 分组头轻量操作按钮：等待插件回调，失败交给视图如实提示 */
async function runSectionHeaderAction(act) {
  if (!act || act.disabled || typeof act.onAction !== "function") return;
  try {
    await act.onAction();
  } catch (err) {
    console.error("[ListRenderer] 分组头动作执行失败:", err);
    emit("action-error", err);
  }
}

// 解析 children 中的 Section 或 Item
const sections = computed(() => {
  const children = props.descriptor.children || [];
  const list = [];

  for (const child of children) {
    if (child.type === "List.Section") {
      const items = (child.children || []).filter(c => c.type === "List.Item");
      const keepWhenEmpty = Boolean(child.props?.keepWhenEmpty);
      const collapsible = Boolean(child.props?.collapsible);
      const collapsed = Boolean(child.props?.collapsed);
      // 过滤空分组，避免列表顶部裸露「分组 (0)」标题；显式声明保留空分组或处于折叠态时保留
      if (items.length === 0 && !keepWhenEmpty && !(collapsible && collapsed)) continue;
      const rawId = child.props?.id;
      const id = rawId !== undefined && rawId !== null && String(rawId) !== "" ? String(rawId) : undefined;
      const rawHeaderActions = Array.isArray(child.props?.headerActions) ? child.props.headerActions : [];
      list.push({
        id,
        title: child.props?.title,
        subtitle: child.props?.subtitle,
        checkable: Boolean(child.props?.checkable),
        checked: child.props?.checked ?? false,
        onCheckChange: child.props?.onCheckChange,
        collapsible,
        collapsed,
        onCollapseChange: typeof child.props?.onCollapseChange === "function" ? child.props.onCollapseChange : undefined,
        reorderable: Boolean(child.props?.reorderable),
        canMoveUp: child.props?.canMoveUp,
        canMoveDown: child.props?.canMoveDown,
        onMoveUp: typeof child.props?.onMoveUp === "function" ? child.props.onMoveUp : undefined,
        onMoveDown: typeof child.props?.onMoveDown === "function" ? child.props.onMoveDown : undefined,
        headerActions: rawHeaderActions.filter(a => a && typeof a === "object").slice(0, 2),
        keepWhenEmpty,
        items
      });
    } else if (child.type === "List.Item") {
      list.push({
        id: undefined,
        title: null,
        subtitle: null,
        checkable: false,
        checked: false,
        collapsible: false,
        collapsed: false,
        reorderable: false,
        headerActions: [],
        keepWhenEmpty: false,
        items: [child]
      });
    }
  }

  return list;
});

function toggleItemCheck(item) {
  const curr = item?.props?.checked === true;
  if (typeof item?.props?.onCheckChange === "function") {
    item.props.onCheckChange(!curr);
  } else if (typeof item?.props?.onToggleCheck === "function") {
    item.props.onToggleCheck(!curr);
  }
}

const flatItems = computed(() => {
  const result = [];
  for (const sec of sections.value) {
    if (sec.collapsed) continue;
    for (const item of sec.items) {
      result.push(item);
    }
  }
  return result;
});

// 范式三：左侧加工参数与画布工作台面板数据 (workbenchPanel)
const workbenchPanelData = computed(() => {
  const wp = props.descriptor.props?.workbenchPanel;
  return wp ? (wp.props || wp) : null;
});

function handleWorkbenchFieldAction(field) {
  const action = field?.action;
  if (!action || typeof action.onAction !== "function") return;
  if (action.disabled || action.loading) return;
  try {
    const ret = action.onAction();
    if (ret && typeof ret.catch === "function") {
      ret.catch((err) => emit("action-error", err));
    }
  } catch (err) {
    emit("action-error", err);
  }
}

const failedPreviewImageUrl = ref("");
const previewCardImageUrl = computed(() => {
  const raw = workbenchPanelData.value?.previewCard?.imageUrl;
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === failedPreviewImageUrl.value) return "";
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("data:image/")) {
    return trimmed;
  }
  return "";
});
watch(
  () => workbenchPanelData.value?.previewCard?.imageUrl,
  () => {
    failedPreviewImageUrl.value = "";
  }
);

// 范式二/三：右侧联动可操作文件/任务列表数据 (subList)
const subListData = computed(() => {
  const sl = props.descriptor.props?.subList;
  return sl ? (sl.props || sl) : null;
});

const subListItems = computed(() => {
  const sl = subListData.value;
  if (!sl) return [];
  if (Array.isArray(sl.items)) return sl.items;
  return [];
});

// 布局二才有可键盘切换的左栏导航；布局三左栏是参数面板（不渲染导航条目）
const hasNavPane = computed(() => Boolean(subListData.value) && !workbenchPanelData.value);
const isNavPaneActive = computed(() => hasNavPane.value && activePane.value === "nav");

// 分组卡片网格模式：仅在单栏全宽模式下生效，与布局二/三及右侧 Detail 预览互斥
const CARD_ROW_PITCH_PX = 34;
const CARD_BODY_VERTICAL_PADDING_PX = 8;
const isCardSectionLayout = computed(
  () =>
    props.descriptor.props?.sectionLayout === "cards" &&
    !subListData.value &&
    !workbenchPanelData.value &&
    !(props.descriptor.props?.isShowingDetail && selectedItem.value?.props?.detail)
);
const cardVisibleItems = computed(() => {
  const raw = props.descriptor.props?.sectionCardVisibleItems;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 10;
  return Math.min(20, Math.max(4, Math.trunc(raw)));
});
const cardBodyStyle = computed(() => {
  if (!isCardSectionLayout.value) return undefined;
  const maxHeightPx = cardVisibleItems.value * CARD_ROW_PITCH_PX + CARD_BODY_VERTICAL_PADDING_PX;
  return { maxHeight: `${maxHeightPx}px` };
});

function isSectionSelected(sec) {
  return Boolean(selectedItem.value && Array.isArray(sec?.items) && sec.items.includes(selectedItem.value));
}

/** 卡片模式下按 ← / → 在相邻非空卡片之间横向切换选中项 */
function focusAdjacentSection(delta) {
  if (!isCardSectionLayout.value) return false;
  const step = delta < 0 ? -1 : 1;
  const activeSections = sections.value.filter((sec) => !sec.collapsed && sec.items.length > 0);
  if (activeSections.length <= 1) return false;
  markKeyboardNav();
  const currSecIdx = activeSections.findIndex((sec) => sec.items.includes(selectedItem.value));
  const currRowIdx = currSecIdx >= 0 ? Math.max(0, activeSections[currSecIdx].items.indexOf(selectedItem.value)) : 0;
  const targetSecIdx =
    currSecIdx === -1
      ? step > 0
        ? 0
        : activeSections.length - 1
      : (currSecIdx + step + activeSections.length) % activeSections.length;
  const targetSec = activeSections[targetSecIdx];
  const targetItem = targetSec.items[Math.min(currRowIdx, targetSec.items.length - 1)];
  if (!targetItem) return false;
  pendingResetToFirst = false;
  selectItem(targetItem);
  scrollToSelected();
  return true;
}

/** 把当前栏的选中项告诉宿主，底栏黄金三键与 ⌘K 面板跟着它走 */
function emitActiveSelection() {
  const item = subListData.value && !isNavPaneActive.value ? selectedSubItem.value : selectedItem.value;
  emit("select", item || null);
  emit("action-panel-change", item?.props?.actions || props.descriptor.props?.actions);
}

/** 切换布局二的键盘焦点栏，返回是否真的切换了 */
function setActivePane(pane) {
  if (!hasNavPane.value) return false;
  const next = pane === "nav" ? "nav" : "sub";
  if (next === "nav" && flatItems.value.length === 0) return false;
  if (next === "sub" && subListItems.value.length === 0) return false;
  if (activePane.value === next) return false;
  activePane.value = next;
  if (next === "nav" && !selectedItem.value && flatItems.value.length > 0) {
    selectedItem.value = flatItems.value[0];
  }
  emitActiveSelection();
  if (next === "nav") scrollToSelected();
  return true;
}

/** 搜索框里按 ↑ / ↓ 移动选中项；输入法组字时方向键是给候选框用的，不处理 */
function handleSearchVertical(e, step) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (step > 0) focusNextItem();
  else focusPrevItem();
}

function hasActionNode(node) {
  if (!node || typeof node !== "object") return false;
  if (node.type === "Action" || (typeof node.type === "string" && node.type.startsWith("Action."))) {
    return true;
  }
  if (Array.isArray(node.children)) {
    return node.children.some((child) => hasActionNode(child));
  }
  return false;
}

function collectLeafActions(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectLeafActions(child, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (node.type === "Action" || (typeof node.type === "string" && node.type.startsWith("Action."))) {
    if (node.type !== "ActionPanel.Submenu") {
      out.push(node);
      return out;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectLeafActions(child, out);
  }
  return out;
}

const listHasActions = computed(() => hasActionNode(props.descriptor.props?.actions));
const listFallbackActions = computed(() => collectLeafActions(props.descriptor.props?.actions));
const canShowInlineRowActions = computed(
  () =>
    !isCardSectionLayout.value &&
    !subListData.value &&
    !(props.descriptor.props?.isShowingDetail && selectedItem.value?.props?.detail)
);

function hasRowActions(item) {
  return Boolean(hasActionNode(item?.props?.actions) || listHasActions.value);
}

function getRowActions(item) {
  const own = collectLeafActions(item?.props?.actions);
  return own.length > 0 ? own : listFallbackActions.value;
}

function isRowStopIcon(action) {
  if (!action) return false;
  const icon = String(action.props?.icon || "").toLowerCase();
  return icon === "stop" || icon === "stop-circle" || icon === "x-circle";
}

function isRowStopAction(action) {
  if (!action) return false;
  return isDestructiveAction(action) || isRowStopIcon(action);
}

function isRowKeepVisible(item) {
  const actions = getRowActions(item);
  return actions.length > 0 && isRowStopIcon(actions[0]);
}

/** 布局一右侧 Detail 面板获焦，支持 ↑/↓/PageUp/PageDown 滚动 */
function focusListDetail() {
  if (subListData.value) return false;
  if (!props.descriptor.props?.isShowingDetail || !selectedItem.value?.props?.detail) return false;
  const el = listDetailRef.value?.getScrollElement?.();
  if (!el) return false;
  listDetailRef.value?.focusScroll?.();
  return true;
}

/** 搜索框里按 ← / →：处于列表键盘浏览态或光标已在最左（或最右）边缘时切换左右栏或切入 Detail 滚动，否则照常移动光标 */
function handleSearchArrow(e, pane) {
  if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.isComposing || e.keyCode === 229) return;
  const el = e.target;
  const len = typeof el?.value === "string" ? el.value.length : 0;
  const start = el?.selectionStart ?? 0;
  const end = el?.selectionEnd ?? 0;
  const atEdge = pane === "nav" ? start === 0 && end === 0 : start === len && end === len;
  if (inputMode.value !== "keyboard" && !atEdge) return;
  if (hasNavPane.value) {
    if (setActivePane(pane)) e.preventDefault();
    return;
  }
  if (isCardSectionLayout.value) {
    if (focusAdjacentSection(pane === "nav" ? -1 : 1)) e.preventDefault();
    return;
  }
  if (pane === "sub" && focusListDetail()) {
    e.preventDefault();
  }
}

/** 点列表行不夺走搜索框焦点，否则之后的打字与快捷键都落空 */
function keepSearchFocus(e) {
  const tag = e?.target?.tagName ? String(e.target.tagName).toUpperCase() : "";
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (typeof document !== "undefined" && document.activeElement === searchInputRef.value) {
    e.preventDefault();
  }
}

// 筛选 Accessory
const searchBarAccessory = computed(() => {
  return props.descriptor.props?.searchBarAccessory || null;
});

/**
 * 下拉选项按分组展开：直接子项归入无标题分组，List.Dropdown.Section 内的选项归入该分组。
 * 相邻的无标题选项合并为一组，保持插件声明的顺序。
 */
const dropdownGroups = computed(() => {
  if (!searchBarAccessory.value) return [];
  const groups = [];
  for (const child of searchBarAccessory.value.children || []) {
    if (child?.type === "List.Dropdown.Item") {
      const last = groups[groups.length - 1];
      if (last && !last.title) last.items.push(child);
      else groups.push({ title: "", items: [child] });
    } else if (child?.type === "List.Dropdown.Section") {
      const items = (child.children || []).filter((c) => c?.type === "List.Dropdown.Item");
      if (items.length > 0) groups.push({ title: String(child.props?.title || ""), items });
    }
  }
  return groups;
});

const dropdownOptions = computed(() => dropdownGroups.value.flatMap((g) => g.items));

// 非受控下拉框（插件只给 onChange）记住用户选的值，重渲染或从下一层页面返回时仍显示它
const localDropdownValue = ref(null);

/** 下拉框当前显示的值：受控 value → 用户刚选的值 → defaultValue → 第一个选项（不留空白） */
const dropdownValue = computed(() => {
  const p = searchBarAccessory.value?.props;
  if (p?.value !== undefined && p?.value !== null && p?.value !== "") return String(p.value);
  if (localDropdownValue.value !== null) return localDropdownValue.value;
  if (p?.defaultValue !== undefined && p?.defaultValue !== null && p?.defaultValue !== "") return String(p.defaultValue);
  const first = dropdownOptions.value[0]?.props?.value;
  return first === undefined || first === null ? "" : String(first);
});

/** 转成 RcSelect 选项：无标题分组的选项平铺，有标题的分组用 { label, options } */
const dropdownSelectOptions = computed(() =>
  dropdownGroups.value.flatMap((group) => {
    const options = group.items.map((opt) => ({ label: cleanUiText(opt.props?.title), value: String(opt.props?.value ?? "") }));
    return group.title ? [{ label: cleanUiText(group.title), options }] : options;
  })
);

function handleDropdownChange(val) {
  localDropdownValue.value = val;
  searchBarAccessory.value?.props?.onChange?.(val);
}

// 顶栏指标看板数据
const metricGridData = computed(() => {
  const mg = props.descriptor.props?.metricGrid;
  if (!mg) return null;
  return mg.props || mg;
});

// 顶栏比例分布条数据
const distributionBarData = computed(() => {
  const db = props.descriptor.props?.distributionBar;
  if (!db) return null;
  return db.props || db;
});

function handleDistributionSelect(id) {
  const db = distributionBarData.value;
  if (!db) return;
  if (id === "ALL" || id === "all") {
    if (typeof db.onSelectSegment === "function") {
      db.onSelectSegment(undefined);
    } else if (typeof db.onSelect === "function") {
      db.onSelect("all");
    }
    return;
  }
  const currActive = db.activeId ?? db.activeSegmentId;
  const nextId = currActive === id ? undefined : id;
  if (typeof db.onSelectSegment === "function") {
    db.onSelectSegment(nextId);
  } else if (typeof db.onSelect === "function") {
    db.onSelect(nextId || "all");
  }
}

// 顶栏分段控制器数据
const segmentedControlData = computed(() => {
  const sc = props.descriptor.props?.segmentedControl;
  if (!sc) return null;
  return sc.props || sc;
});

const segmentBtnElements = new Map();
function registerSegmentBtnEl(idx, el) {
  if (el) {
    segmentBtnElements.set(idx, el);
  } else {
    segmentBtnElements.delete(idx);
  }
}

function isSegmentOptionSelected(opt, idx) {
  const opts = segmentedControlData.value?.options || [];
  const currVal = segmentedControlData.value?.value;
  if (currVal === opt.value) return true;
  const hasMatch = opts.some((item) => item.value === currVal);
  return !hasMatch && idx === 0;
}

function handleSegmentedChange(value) {
  segmentedControlData.value?.onChange?.(value);
}

function stepSegmentedOption(currIdx, delta) {
  const opts = segmentedControlData.value?.options || [];
  if (opts.length === 0) return;
  const nextIdx = (currIdx + delta + opts.length) % opts.length;
  const nextOpt = opts[nextIdx];
  if (!nextOpt) return;
  handleSegmentedChange(nextOpt.value);
  segmentBtnElements.get(nextIdx)?.focus?.();
  nextTick(() => {
    segmentBtnElements.get(nextIdx)?.focus?.();
  });
}

// 二级筛选与向导工具栏数据（严格按插件显式声明的全局状态摘要与全局动作渲染，不自动克隆单条动作）
const filterBarData = computed(() => {
  const fb = props.descriptor.props?.filterBar;
  return fb ? (fb.props || fb) : null;
});

const quickChipsData = computed(() => {
  const qc = filterBarData.value?.quickChips;
  if (!qc || !Array.isArray(qc.items)) return null;
  const seen = new Set();
  const items = [];
  for (const raw of qc.items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
    if (items.length >= 8) break;
  }
  return { ...qc, items };
});

function handleQuickChipSelect(chip) {
  if (typeof quickChipsData.value?.onSelect === "function") {
    void quickChipsData.value.onSelect(chip);
  }
}

function handleQuickChipDelete(chip) {
  if (typeof quickChipsData.value?.onDelete === "function") {
    void quickChipsData.value.onDelete(chip);
  }
}

function handleQuickChipClear() {
  if (typeof quickChipsData.value?.onClear === "function") {
    void quickChipsData.value.onClear();
  }
}

// 存在右侧勾选列表 / 工作台面板时，底部黄金三键已承担批量执行主动作；通过语义字段过滤顶栏重复的批量主动作按钮
const REDUNDANT_BATCH_ACTION_ROLES = new Set([
  "batch-primary",
  "primary-batch",
  "batch-clean",
  "batch-execute"
]);
const REDUNDANT_BATCH_ACTION_IDS = new Set([
  "batch-clean",
  "clean-selected",
  "clean-all",
  "batch-execute",
  "run-selected",
  "delete-selected"
]);

function isRedundantBatchPrimaryAction(action) {
  if (!action || typeof action !== "object") return false;
  if (action.hideWhenSubList === true || action.redundantWithFooterPrimary === true) return true;
  const role = typeof action.role === "string" ? action.role.trim().toLowerCase() : "";
  if (role && REDUNDANT_BATCH_ACTION_ROLES.has(role)) return true;
  const actionId = typeof (action.actionId || action.id) === "string"
    ? String(action.actionId || action.id).trim().toLowerCase()
    : "";
  return Boolean(actionId && REDUNDANT_BATCH_ACTION_IDS.has(actionId));
}

const visibleGlobalActions = computed(() => {
  const actions = filterBarData.value?.actions || [];
  if (!Array.isArray(actions) || actions.length === 0) return [];
  const filtered = (subListData.value || workbenchPanelData.value)
    ? actions.filter((a) => !isRedundantBatchPrimaryAction(a))
    : actions;
  // 只合并相同的本地回调。同名动作可能针对不同对象，禁用状态和徽标也不能丢失。
  const visible = filtered.length > 0 ? filtered : actions.slice(-1);
  return visible.filter((button) =>
    button.disabled || button.badge !== undefined || typeof button.onAction !== "function" ||
    !props.footerActions.some(({ type, props: action }) =>
      type === "Action" && !action?.remote && !action?.sessionId && action?.onAction === button.onAction
    )
  ).slice(0, 4);
});

const visibleFilterGroups = computed(() => {
  if (searchBarAccessory.value) return [];
  const groups = filterBarData.value?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return [];
  return groups
    .filter((g) => g && Array.isArray(g.options) && g.options.length > 0)
    .slice(0, 2);
});

const hasCompactSubHeader = computed(() => {
  const fb = filterBarData.value;
  const mg = metricGridData.value;
  return Boolean(
    fb?.summaryText ||
    (mg?.items && mg.items.length > 0) ||
    visibleFilterGroups.value.length > 0 ||
    visibleGlobalActions.value.length > 0
  );
});

/** 代码型短值上限：超过这个长度的值按说明文字换行显示 */
const CODE_VALUE_MAX_LENGTH = 24;

/**
 * 字段值是否按“代码型短值”显示（等宽、单行）：不含中日韩文字、不含换行、长度不超过上限。
 * 其余（说明性文字）用正文字体并允许换行，避免被截成“JPEG / PNG / HEIC 可清…”。
 */
function isCodeLikeValue(value) {
  if (value === undefined || value === null) return true;
  const text = String(value);
  if (text.length > CODE_VALUE_MAX_LENGTH) return false;
  if (/[\r\n]/.test(text)) return false;
  return !/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/.test(text);
}

function dispatchSearchTextChange(val) {
  if (props.descriptor.props?.onSearchTextChange) {
    // 插件按搜索词重新生成结果：结果到来时选中第一项，而不是停在旧的示例 / 规则行上
    pendingResetToFirst = true;
    props.descriptor.props.onSearchTextChange(val);
  }
}

function handleSearchCompositionStart() {
  isSearchComposing.value = true;
}

function handleSearchCompositionEnd(e) {
  isSearchComposing.value = false;
  const val = e?.target?.value ?? localSearchText.value;
  localSearchText.value = val;
  dispatchSearchTextChange(val);
}

function handleSearchInput(e) {
  inputMode.value = "pointer";
  const val = e.target.value;
  localSearchText.value = val;
  // 中文 IME 组字期间不触发搜索回调、不重置选中项，等 compositionend 后统一派发一次
  if (isSearchComposing.value || e.isComposing) return;
  dispatchSearchTextChange(val);
}

const showSearchClearBtn = computed(() => {
  const raw = isSearchComposing.value
    ? localSearchText.value
    : (props.descriptor.props?.searchText ?? localSearchText.value);
  return String(raw ?? "").length > 0;
});

function handleSearchClear() {
  isSearchComposing.value = false;
  localSearchText.value = "";
  if (searchInputRef.value) {
    searchInputRef.value.value = "";
  }
  dispatchSearchTextChange("");
  nextTick(() => {
    searchInputRef.value?.focus();
  });
}

function currentSearchValue() {
  return String(props.descriptor.props?.searchText ?? localSearchText.value ?? "");
}

function hasSearchText() {
  return currentSearchValue().trim().length > 0;
}

function rowIconSize(icon, defaultSize) {
  const src = typeof icon === "string"
    ? icon
    : (icon && typeof icon === "object" && typeof icon.source === "string" ? icon.source : "");
  return src.trim().toLowerCase().startsWith("data:image/") ? 26 : defaultSize;
}

const FILE_EXT_TITLE_RE = /(?:^|[\\/])([^\\/:*?"<>|]+\.[a-z0-9]{1,8})$/i;

// 对默认单色 Icon.Folder / Icon.Document（无显式 tintColor、非自定义图片）按文件名自动升级为彩色语义图标
function resolveRowIcon(item) {
  const icon = item?.props?.icon;
  if (!icon) return icon;
  if (typeof icon === "object" && icon.tintColor) return icon;
  const rawSrc = typeof icon === "string" ? icon : (typeof icon?.source === "string" ? icon.source : "");
  const trimmed = rawSrc.trim();
  if (!trimmed) return icon;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("http://") || lower.startsWith("https://")) return icon;

  const key = normalizeIconName(trimmed);
  if (key === "folder") {
    return resolveColoredFileTypeIcon("", true);
  }
  if (key === "document") {
    const title = String(item?.props?.title ?? "").trim();
    const m = title.match(FILE_EXT_TITLE_RE);
    if (m && m[1]) {
      return resolveColoredFileTypeIcon(m[1], false);
    }
  }
  return icon;
}

// subList 行是否受保护：插件显式写 checkable: false，或给出 lockedReason
function isSubItemLocked(item) {
  const p = item?.props;
  if (!p || p.checkable) return false;
  return p.checkable === false || (typeof p.lockedReason === "string" && p.lockedReason.trim().length > 0);
}

function subItemLockedReason(item) {
  const reason = item?.props?.lockedReason;
  return typeof reason === "string" && reason.trim() ? cleanUiText(reason.trim()) : t("declarative.list.lockedDefault");
}

// 插件声明的空状态（List.EmptyView）：放在顶层或某个 Section 里都认；只取第一个，标题为空时视为未声明
const pluginEmptyView = computed(() => {
  const findIn = (children) => (children || []).find((child) => child?.type === "List.EmptyView");
  const children = props.descriptor.children || [];
  let node = findIn(children);
  if (!node) {
    for (const child of children) {
      if (child?.type === "List.Section") {
        node = findIn(child.children);
        if (node) break;
      }
    }
  }
  const title = typeof node?.props?.title === "string" ? cleanUiText(node.props.title.trim()) : "";
  if (!title) return null;
  const description = typeof node.props.description === "string" ? cleanUiText(node.props.description.trim()) : "";
  return { title, description, icon: node.props.icon || "" };
});

// 列表为空时的提示：加载中不下结论；有搜索词才说"未找到匹配"；否则是中性的"暂无内容"
const listEmptyText = computed(() => {
  if (props.descriptor.props?.isLoading) return t("declarative.empty.loading");
  if (hasSearchText()) return t("declarative.empty.noMatch");
  return t("declarative.empty.noItems");
});

function clearSearch() {
  localSearchText.value = "";
  if (props.descriptor.props?.onSearchTextChange) {
    props.descriptor.props.onSearchTextChange("");
  }
  searchInputRef.value?.focus();
}

function getViewStateSnapshot() {
  const sel = selectedItem.value;
  const selectedId = sel?.id || sel?.props?.id || sel?.props?.title || "";
  return {
    searchText: currentSearchValue(),
    segmentedValue: String(segmentedControlData.value?.value ?? ""),
    dropdownValue: searchBarAccessory.value ? dropdownValue.value : "",
    selectedId: String(selectedId),
    selectedSubId: getItemKey(selectedSubItem.value)
  };
}

function tryRestoreInitialSnapshot() {
  const snap = props.initialSnapshot;
  if (!snap || typeof snap !== "object") return;

  if (!filtersRestored) {
    filtersRestored = true;
    // 从推入的页面返回：插件状态没变，只恢复输入框文字，不回调插件（否则会重复请求或重置插件状态）
    if (snap.fromStack) {
      if (snap.searchText) localSearchText.value = String(snap.searchText);
      if (snap.dropdownValue) localDropdownValue.value = String(snap.dropdownValue);
      return;
    }
    if (snap.searchText) {
      localSearchText.value = String(snap.searchText);
      props.descriptor.props?.onSearchTextChange?.(String(snap.searchText));
    }
    if (snap.segmentedValue && segmentedControlData.value?.onChange) {
      segmentedControlData.value.onChange(String(snap.segmentedValue));
    }
    if (snap.dropdownValue && searchBarAccessory.value?.props?.onChange) {
      searchBarAccessory.value.props.onChange(String(snap.dropdownValue));
    }
  }
}

function getItemKey(it) {
  if (!it) return "";
  return String(it.id ?? it.props?.id ?? it.key ?? it.props?.title ?? "");
}

function selectItem(item, invokeOnSelect = false, { silent = false } = {}) {
  const prevKey = getItemKey(selectedItem.value);
  const nextKey = getItemKey(item);
  selectedItem.value = item;
  // 用户点击 / 左栏导航：进入手动选择状态，不再被搜索后的重置覆盖；双栏导航下同步激活左栏焦点
  if (invokeOnSelect) {
    pendingResetToFirst = false;
    if (hasNavPane.value) activePane.value = "nav";
  }
  if (invokeOnSelect && typeof item?.props?.onSelect === "function") {
    try {
      item.props.onSelect();
    } catch (err) {
      console.warn("[ListRenderer] item.onSelect error:", err);
    }
  }
  if (!subListData.value || isNavPaneActive.value) {
    emit("select", item);
    emit("action-panel-change", item?.props?.actions || props.descriptor.props?.actions);
  }
  if (nextKey && nextKey !== prevKey && subListScrollRef.value) {
    subListScrollRef.value.scrollTop = 0;
  }
  if (!silent && nextKey && nextKey !== prevKey && typeof props.descriptor.props?.onSelectionChange === "function") {
    try {
      props.descriptor.props.onSelectionChange(item?.id ?? item?.props?.id ?? nextKey);
    } catch (err) {
      console.warn("[ListRenderer] onSelectionChange error:", err);
    }
  }
}

function selectSubItem(fItem, activate = false) {
  selectedSubItem.value = fItem;
  if (activate) pendingResetToFirst = false;
  // 鼠标点右栏条目时键盘焦点回到右栏；左栏有键盘焦点时，右栏随左栏刷新不改变底栏动作
  if (activate && hasNavPane.value) activePane.value = "sub";
  if (isNavPaneActive.value) return;
  emit("select", fItem);
  emit("action-panel-change", fItem?.props?.actions || props.descriptor.props?.actions);
}

function getPointerAnchor(e) {
  if (e && typeof e.clientX === "number" && typeof e.clientY === "number") {
    return { x: e.clientX, y: e.clientY };
  }
  return null;
}

function getButtonAnchor(e) {
  const btn = e?.currentTarget;
  if (btn && typeof btn.getBoundingClientRect === "function") {
    const rect = btn.getBoundingClientRect();
    return { x: rect.right, y: rect.bottom + 4 };
  }
  return getPointerAnchor(e);
}

function handleSubContextMenu(fItem, e) {
  selectSubItem(fItem, true);
  emit("open-action-panel", fItem, getPointerAnchor(e));
}

function handleContextMenu(item, e) {
  selectItem(item, true);
  emit("open-action-panel", item, getPointerAnchor(e));
}

function handleRowMoreClick(item, e) {
  selectItem(item, true);
  emit("open-action-panel", item, getButtonAnchor(e));
}

function handleSubRowMoreClick(fItem, e) {
  selectSubItem(fItem, true);
  emit("open-action-panel", fItem, getButtonAnchor(e));
}

function handleRowInlineActionClick(item, action) {
  if (!action) return;
  selectItem(item, true);
  emit("trigger-action", action);
}

function handleSubRowInlineActionClick(fItem, action) {
  if (!action) return;
  selectSubItem(fItem, true);
  emit("trigger-action", action);
}

function focusNextItem() {
  markKeyboardNav();
  if (isNavPaneActive.value) {
    moveNavSelection(1);
    return;
  }
  // 布局三或布局二焦点在右栏时，仅在右栏非空时移动，禁止穿透暗改左栏
  if (workbenchPanelData.value || subListData.value) {
    const items = subListItems.value;
    if (items.length === 0) return;
    pendingResetToFirst = false;
    const currIdx = items.indexOf(selectedSubItem.value);
    const nextIdx = (currIdx + 1) % items.length;
    selectSubItem(items[nextIdx]);
    scrollToSelectedSub();
    return;
  }
  const items = flatItems.value;
  if (items.length === 0) return;
  pendingResetToFirst = false;
  const currIdx = items.indexOf(selectedItem.value);
  const nextIdx = (currIdx + 1) % items.length;
  selectItem(items[nextIdx]);
  scrollToSelected();
}

function focusPrevItem() {
  markKeyboardNav();
  if (isNavPaneActive.value) {
    moveNavSelection(-1);
    return;
  }
  // 布局三或布局二焦点在右栏时，仅在右栏非空时移动，禁止穿透暗改左栏
  if (workbenchPanelData.value || subListData.value) {
    const items = subListItems.value;
    if (items.length === 0) return;
    pendingResetToFirst = false;
    const currIdx = items.indexOf(selectedSubItem.value);
    const prevIdx = currIdx === -1 ? items.length - 1 : (currIdx - 1 + items.length) % items.length;
    selectSubItem(items[prevIdx]);
    scrollToSelectedSub();
    return;
  }
  const items = flatItems.value;
  if (items.length === 0) return;
  pendingResetToFirst = false;
  const currIdx = items.indexOf(selectedItem.value);
  const prevIdx = currIdx === -1 ? items.length - 1 : (currIdx - 1 + items.length) % items.length;
  selectItem(items[prevIdx]);
  scrollToSelected();
}

function focusFirstItem() {
  markKeyboardNav();
  if (isNavPaneActive.value) {
    const items = flatItems.value;
    if (items.length === 0) return;
    selectItem(items[0], true);
    scrollToSelected();
    return;
  }
  if (workbenchPanelData.value || subListData.value) {
    const items = subListItems.value;
    if (items.length === 0) return;
    pendingResetToFirst = false;
    selectSubItem(items[0]);
    scrollToSelectedSub();
    return;
  }
  const items = flatItems.value;
  if (items.length === 0) return;
  pendingResetToFirst = false;
  selectItem(items[0]);
  scrollToSelected();
}

function focusLastItem() {
  markKeyboardNav();
  if (isNavPaneActive.value) {
    const items = flatItems.value;
    if (items.length === 0) return;
    selectItem(items[items.length - 1], true);
    scrollToSelected();
    return;
  }
  if (workbenchPanelData.value || subListData.value) {
    const items = subListItems.value;
    if (items.length === 0) return;
    pendingResetToFirst = false;
    selectSubItem(items[items.length - 1]);
    scrollToSelectedSub();
    return;
  }
  const items = flatItems.value;
  if (items.length === 0) return;
  pendingResetToFirst = false;
  selectItem(items[items.length - 1]);
  scrollToSelected();
}

function clampPageTargetIndex(currIdx, delta, length) {
  if (currIdx === -1) {
    return delta >= 0 ? Math.min(delta - 1, length - 1) : 0;
  }
  return Math.min(Math.max(currIdx + delta, 0), length - 1);
}

/** 按指定行数翻页移动选中项（默认跨 8 行钳制，不循环回绕） */
function focusPageItems(deltaRows = 8) {
  const step = Number.isFinite(deltaRows) ? Math.trunc(deltaRows) : 8;
  if (step === 0) return;
  markKeyboardNav();
  if (isNavPaneActive.value) {
    const items = flatItems.value;
    if (items.length === 0) return;
    const currIdx = items.indexOf(selectedItem.value);
    const nextIdx = clampPageTargetIndex(currIdx, step, items.length);
    selectItem(items[nextIdx], true);
    scrollToSelected();
    return;
  }
  if (workbenchPanelData.value || subListData.value) {
    const items = subListItems.value;
    if (items.length === 0) return;
    pendingResetToFirst = false;
    const currIdx = items.indexOf(selectedSubItem.value);
    const nextIdx = clampPageTargetIndex(currIdx, step, items.length);
    selectSubItem(items[nextIdx]);
    scrollToSelectedSub();
    return;
  }
  const items = flatItems.value;
  if (items.length === 0) return;
  pendingResetToFirst = false;
  const currIdx = items.indexOf(selectedItem.value);
  const nextIdx = clampPageTargetIndex(currIdx, step, items.length);
  selectItem(items[nextIdx]);
  scrollToSelected();
}

/** 左栏导航键盘移动：与鼠标点击一致，调用条目的 onSelect 让右栏跟着切换 */
function moveNavSelection(step) {
  const items = flatItems.value;
  if (items.length === 0) return;
  const currIdx = items.indexOf(selectedItem.value);
  const nextIdx = currIdx === -1 ? (step < 0 ? items.length - 1 : 0) : (currIdx + step + items.length) % items.length;
  selectItem(items[nextIdx], true);
  scrollToSelected();
}

function scrollToSelected() {
  nextTick(() => {
    if (!selectedItem.value) return;
    const el = itemElements.get(selectedItem.value);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  });
}

/** 右栏子列表选中行滚动到可视区（连续按键时不用平滑滚动，避免落后于选中项） */
function scrollToSelectedSub() {
  nextTick(() => {
    if (!selectedSubItem.value) return;
    const el = subItemElements.get(selectedSubItem.value);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  });
}

watch(
  () => props.initialSnapshot,
  () => {
    filtersRestored = false;
    selectionRestored = false;
    subSelectionRestored = false;
    tryRestoreInitialSnapshot();
  },
  { immediate: true }
);

/** 搜索后的重置在结果加载完成（isLoading 为 false）的那一帧之后结束，加载中的中间帧也选第一项 */
function settleResetToFirst() {
  if (!props.descriptor.props?.isLoading) pendingResetToFirst = false;
}

/**
 * 受控 selectedItemId：插件给出（或改变）它时选中对应条目；命中返回 true。
 * 只在值变化时应用一次，之后用户的方向键选择不会被拉回去。
 */
function applyControlledSelection(items, isSub) {
  const raw = props.descriptor.props?.selectedItemId;
  if (raw === undefined || raw === null || raw === "") {
    lastAppliedSelectedItemId = null;
    return false;
  }
  const wanted = String(raw);
  if (wanted === lastAppliedSelectedItemId) return false;
  const matched = items.find((it) => getItemKey(it) === wanted || String(it?.props?.id ?? "") === wanted);
  if (!matched) return false;
  lastAppliedSelectedItemId = wanted;
  pendingResetToFirst = false;
  if (isSub) {
    selectSubItem(matched);
    scrollToSelectedSub();
  } else {
    // 选中的就是插件指定的条目，不再回调 onSelectionChange，避免受控回环
    selectItem(matched, false, { silent: true });
    scrollToSelected();
  }
  return true;
}

watch(flatItems, (items) => {
  if (items.length === 0) {
    selectedItem.value = null;
    // 列表已空：通知宿主清掉旧选中项，底栏与快捷键不能再作用于看不见的旧条目（旧闭包）
    if (!subListData.value) {
      if (!props.descriptor.props?.isLoading) pendingResetToFirst = false;
      emit("select", null);
      emit("action-panel-change", props.descriptor.props?.actions || null);
    } else if (isNavPaneActive.value) {
      activePane.value = "sub";
      emitActiveSelection();
    }
    return;
  }

  if (!subListData.value && applyControlledSelection(items, false)) return;

  // 搜索词刚变化（布局一）：结果到来时选中第一项，忽略按 key 保留
  if (pendingResetToFirst && !subListData.value) {
    settleResetToFirst();
    selectItem(items[0]);
    scrollToSelected();
    return;
  }

  const snap = props.initialSnapshot;
  if (!selectionRestored && snap?.selectedId) {
    const matched = items.find(
      (it) =>
        String(it.id ?? "") === String(snap.selectedId) ||
        String(it.props?.id ?? "") === String(snap.selectedId) ||
        String(it.props?.title ?? "") === String(snap.selectedId)
    );
    if (matched) {
      selectionRestored = true;
      selectItem(matched);
      scrollToSelected();
      return;
    }
  }

  if (selectedItem.value) {
    if (items.includes(selectedItem.value)) {
      return;
    }
    const currentKey = getItemKey(selectedItem.value);
    if (currentKey) {
      const matchedByKey = items.find((it) => getItemKey(it) === currentKey);
      if (matchedByKey) {
        selectedItem.value = matchedByKey;
        if (!subListData.value || isNavPaneActive.value) {
          emit("select", matchedByKey);
          emit("action-panel-change", matchedByKey?.props?.actions || props.descriptor.props?.actions);
        }
        return;
      }
    }
  }

  selectItem(items[0]);
}, { immediate: true });

watch(hasNavPane, (has) => {
  if (!has) activePane.value = "sub";
});

watch(subListItems, (items) => {
  if (!subListData.value) return;
  if (items.length === 0) {
    selectedSubItem.value = null;
    if (!props.descriptor.props?.isLoading) pendingResetToFirst = false;
    // 右栏已空：通知宿主，底栏回落到 List 级动作，不能对看不见的旧文件执行动作
    if (!isNavPaneActive.value) {
      emit("select", null);
      emit("action-panel-change", props.descriptor.props?.actions || null);
    }
    return;
  }
  if (applyControlledSelection(items, true)) return;
  const snap = props.initialSnapshot;
  if (!subSelectionRestored && snap?.selectedSubId) {
    const restored = items.find((it) => getItemKey(it) === String(snap.selectedSubId));
    if (restored) {
      subSelectionRestored = true;
      selectSubItem(restored);
      scrollToSelectedSub();
      return;
    }
  }
  // 搜索词刚变化（布局二 / 三过滤右栏）：选中右栏第一项
  if (pendingResetToFirst) {
    settleResetToFirst();
    selectSubItem(items[0]);
    scrollToSelectedSub();
    return;
  }
  if (selectedSubItem.value) {
    const currKey = getItemKey(selectedSubItem.value);
    const matched = items.find((it) => getItemKey(it) === currKey);
    if (matched) {
      selectSubItem(matched);
      return;
    }
  }
  selectSubItem(items[0]);
  scrollToSelectedSub();
}, { immediate: true });

onMounted(() => {
  tryRestoreInitialSnapshot();
  searchInputRef.value?.focus();
});

defineExpose({
  focusNextItem,
  focusPrevItem,
  focusFirstItem,
  focusLastItem,
  focusPageItems,
  focusAdjacentSection,
  getSelectedItem: () => (subListData.value && !isNavPaneActive.value ? selectedSubItem.value || selectedItem.value : selectedItem.value),
  getActivePane: () => (isNavPaneActive.value ? "nav" : "sub"),
  setActivePane,
  focusListDetail,
  toggleItemCheck,
  focusSearch: () => searchInputRef.value?.focus(),
  hasSearchText,
  clearSearch,
  getViewStateSnapshot
});
</script>

<style scoped>
/* 搜索栏右侧筛选下拉与详情参数下拉：宽度随内容，设上下限 */
.list-dropdown {
  min-width: 112px;
  max-width: 220px;
}

.detail-param-select {
  min-width: 96px;
  max-width: 175px;
}

.detail-param-select.has-field-action,
.decl-field-input.has-field-action {
  max-width: 145px;
}

.decl-segmented-group {
  background: var(--rc-surface-hover);
  border: 1px solid var(--rc-card-border);
}

.decl-segmented-btn {
  border: 1px solid transparent;
  color: var(--rc-text-muted);
}

.decl-segmented-btn:not(.is-selected):hover {
  background: var(--rc-state-hover-bg);
  border-color: var(--rc-state-hover-border);
  color: var(--rc-text-primary);
}

.decl-segmented-btn.is-selected {
  background: var(--rc-state-selected-bg);
  color: var(--rc-state-selected-text);
  border-color: var(--rc-btn-soft-border);
  box-shadow: var(--rc-state-selected-shadow);
}

.decl-global-action-btn {
  border: 1px solid var(--rc-btn-ghost-border);
  background: var(--rc-btn-ghost-bg);
  color: var(--rc-btn-ghost-text);
  box-shadow: var(--rc-card-shadow);
}

.decl-global-action-btn:hover:not(:disabled) {
  background: var(--rc-btn-ghost-bg-hover);
  border-color: var(--rc-btn-ghost-border-hover);
  color: var(--rc-btn-ghost-text);
}

.decl-global-action-btn:disabled {
  opacity: var(--rc-disabled-opacity);
  cursor: not-allowed;
}

.decl-field-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-btn-secondary-border);
  background: var(--rc-btn-secondary-bg);
  color: var(--rc-btn-secondary-text);
  box-shadow: var(--rc-btn-secondary-shadow);
  font-size: var(--rc-fs-caption);
  line-height: 1;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
}

.decl-field-action-btn.is-icon-only {
  width: 28px;
  padding: 0;
}

.decl-field-action-btn:hover:not(:disabled) {
  background: var(--rc-btn-secondary-bg-hover);
  color: var(--rc-btn-secondary-text);
  border-color: var(--rc-btn-secondary-border-hover);
}

.decl-field-action-btn:disabled {
  opacity: var(--rc-disabled-opacity);
  cursor: not-allowed;
}

.decl-field-input:focus {
  border-color: transparent;
  box-shadow: var(--rc-focus-ring);
}

/*
 * 列表行三态语义体系：
 * - 默认态：1px 透明占位边框，避免切换选中/悬浮时产生抖动；
 * - 悬浮态：接入 --rc-state-hover-bg 与 --rc-state-hover-border（键盘导航时静默复位）；
 * - 选中态：接入 --rc-state-selected-* 与左侧 --rc-state-selected-bar 标记；
 * - 失焦栏选中态：接入 --rc-state-dim-bg 与 --rc-state-dim-border，不与焦点栏抢视觉权重。
 */
.decl-row {
  border: 1px solid transparent;
  color: var(--rc-text-secondary);
  box-shadow: none;
  transition: background-color var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, box-shadow var(--rc-dur-fast) ease, color var(--rc-dur-fast) ease;
}

.decl-row-icon {
  color: var(--rc-text-muted);
}

.decl-row-title {
  color: var(--rc-text-primary);
}

.decl-row:not(.is-selected):hover {
  background: var(--rc-state-hover-bg);
  border-color: var(--rc-state-hover-border);
}

.is-keyboard-nav .decl-row:not(.is-selected):hover {
  background: transparent;
  border-color: transparent;
}

.decl-row.is-selected {
  background: var(--rc-state-selected-bg);
  border-color: var(--rc-state-selected-border);
  color: var(--rc-state-selected-text);
  box-shadow: var(--rc-state-selected-shadow);
  font-weight: 500;
}

.decl-row.is-selected .decl-row-icon,
.decl-row.is-selected .decl-row-title {
  color: var(--rc-state-selected-text);
}

/* 选中项所在栏没有键盘焦点（布局二另一栏）：保留位置但弱化，不和当前栏抢高亮 */
.decl-row.is-selected.is-dim {
  background: var(--rc-state-dim-bg);
  border-color: var(--rc-state-dim-border);
  color: var(--rc-text-secondary);
  box-shadow: none;
  font-weight: 400;
}

.decl-row.is-selected.is-dim .decl-row-icon {
  color: var(--rc-text-muted);
}

.decl-row.is-selected.is-dim .decl-row-title {
  color: var(--rc-text-secondary);
}

/* 行尾快捷按钮组：非激活行默认隐藏（悬停/选中显现），激活停止态常驻可见 */
.decl-row-actions {
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}

.decl-row-actions.is-keep-visible,
.decl-row:hover .decl-row-actions,
.decl-row.is-selected .decl-row-actions,
.decl-row-actions:focus-within {
  opacity: 1;
  pointer-events: auto;
}

.is-keyboard-nav .decl-row:not(.is-selected):hover .decl-row-actions:not(.is-keep-visible) {
  opacity: 0;
  pointer-events: none;
}

.decl-row-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  max-width: 128px;
  height: 24px;
  padding: 0 9px;
  border-radius: var(--rc-radius-sm);
  border: 1px solid var(--rc-border);
  background: var(--rc-surface);
  color: var(--rc-text-primary);
  font-size: var(--rc-fs-small);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.decl-row-action-btn.is-primary,
.decl-row-action-btn.is-stop {
  width: 120px;
  max-width: 120px;
}

.decl-row-action-btn.is-secondary {
  background: transparent;
  color: var(--rc-text-secondary);
}

.decl-row-action-btn:hover {
  border-color: var(--rc-accent);
  color: var(--rc-accent-text);
  background: var(--rc-accent-subtle);
}

.decl-row.is-selected .decl-row-action-btn.is-primary {
  background: var(--rc-btn-primary-bg);
  border-color: var(--rc-btn-primary-border);
  color: var(--rc-btn-primary-text);
  outline-offset: 2px;
}

.decl-row.is-selected .decl-row-action-btn.is-primary:hover {
  background: var(--rc-btn-primary-bg-hover);
}

.decl-row-action-btn.is-stop {
  background: var(--rc-error-subtle);
  border-color: color-mix(in srgb, var(--rc-error) 35%, var(--rc-border));
  color: var(--rc-error);
}

.decl-row-action-btn.is-stop:hover {
  background: var(--rc-error);
  border-color: var(--rc-error);
  color: var(--rc-accent-contrast);
}

/* 行尾更多操作按钮（⋯）：静态隐藏零噪音，Hover 或选中态平滑显现 */
.decl-row-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--rc-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--rc-text-muted);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.decl-row:hover .decl-row-more-btn,
.decl-row.is-selected .decl-row-more-btn,
.decl-row-more-btn:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

.is-keyboard-nav .decl-row:not(.is-selected):hover .decl-row-more-btn {
  opacity: 0;
  pointer-events: none;
}

.decl-row-more-btn:hover {
  background: var(--rc-btn-ghost-bg-hover);
  border-color: var(--rc-btn-ghost-border-hover);
  color: var(--rc-btn-ghost-text);
}

.decl-row.is-active:not(.is-selected) {
  background: color-mix(in srgb, var(--rc-accent) 7%, transparent);
  color: var(--rc-text-primary);
}

.decl-row-active-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--rc-accent) 16%, transparent);
  color: var(--rc-accent);
}

/* 选中标记紧贴左边缘，光晕会被 overflow 切掉半边：把裁切范围往左扩到行边缘，占位不变 */
.decl-row-main {
  margin-left: -7px;
  padding-left: 7px;
}

/* 选中标记：与悬浮条 .launcher-marker 相同的小方块与间距（距行左边 8px、到右侧内容 12px），未选中时透明占位 */
.decl-row-marker {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-radius: var(--rc-marker-radius);
  background: transparent;
}

.decl-row.is-selected .decl-row-marker {
  background: var(--rc-state-selected-bar);
  box-shadow: var(--rc-marker-glow);
}

/* 另一栏有焦点时，本栏的选中标记转灰，不和当前栏抢 */
.decl-row.is-selected.is-dim .decl-row-marker {
  background: var(--rc-border-highlight);
  box-shadow: none;
}

/* 分组头交互：折叠箭头、拖拽指示线、自定义轻量按钮与上下移按钮 */
.decl-section.is-section-dragging {
  opacity: 0.55;
}

.decl-section.is-drop-before::before,
.decl-section.is-drop-after::after {
  content: "";
  position: absolute;
  left: 6px;
  right: 6px;
  height: 2px;
  border-radius: 1px;
  background: var(--rc-accent);
  pointer-events: none;
  z-index: 2;
}

.decl-section.is-drop-before::before {
  top: -2px;
}

.decl-section.is-drop-after::after {
  bottom: -2px;
}

.decl-section-title.is-collapsible:hover {
  color: var(--rc-text-secondary);
}

.decl-section-drag-handle {
  width: 16px;
  height: 20px;
  border-radius: var(--rc-radius-sm);
  color: var(--rc-text-faint);
  opacity: 0.6;
  cursor: grab;
  transition: opacity 120ms ease, color 120ms ease, background-color 120ms ease;
}

.decl-section-drag-handle:hover {
  opacity: 1;
  color: var(--rc-text-primary);
  background: var(--rc-surface-hover);
}

.decl-section-drag-handle:active {
  cursor: grabbing;
}

.decl-section-toggle-btn {
  border-radius: var(--rc-radius-xs);
  outline-offset: 2px;
}

.decl-section-action-btn,
.decl-section-move-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--rc-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-caption);
  line-height: 1;
  cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.decl-section-action-btn.is-active {
  background: var(--rc-btn-soft-bg);
  color: var(--rc-btn-soft-text);
  border-color: var(--rc-btn-soft-border);
  font-weight: 500;
}

.decl-section-action-btn.is-active:hover:not(:disabled) {
  background: var(--rc-btn-soft-bg-hover);
  border-color: var(--rc-btn-soft-border-hover);
  color: var(--rc-btn-soft-text);
}

.decl-section-action-btn.is-icon-only,
.decl-section-move-btn {
  width: 20px;
  padding: 0;
}

.decl-section-move-btn {
  opacity: 0;
  pointer-events: none;
}

.decl-section-title:hover .decl-section-move-btn:not(:disabled),
.decl-section-title:focus-within .decl-section-move-btn:not(:disabled),
.decl-section-move-btn:focus-visible:not(:disabled) {
  opacity: 1;
  pointer-events: auto;
}

.decl-section-title:hover .decl-section-move-btn:disabled,
.decl-section-title:focus-within .decl-section-move-btn:disabled {
  opacity: var(--rc-disabled-opacity);
  pointer-events: auto;
  cursor: not-allowed;
}

.decl-section-action-btn:hover:not(:disabled),
.decl-section-move-btn:hover:not(:disabled) {
  background: var(--rc-state-hover-bg);
  border-color: var(--rc-state-hover-border);
  color: var(--rc-text-primary);
}

.decl-section-action-btn:disabled {
  opacity: var(--rc-disabled-opacity);
  cursor: not-allowed;
}

/* 分组卡片网格模式（sectionLayout="cards"）：自适应 2~3 列，每张卡片头部与独立滚动正文分区清晰 */
.decl-section-cards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
  gap: 10px;
  align-items: start;
}

.decl-section.is-card {
  display: flex;
  flex-direction: column;
  border-radius: var(--rc-radius-lg);
  border: 1px solid var(--rc-card-border);
  background: var(--rc-surface-subtle);
  box-shadow: var(--rc-card-shadow);
  overflow: hidden;
  transition: border-color var(--rc-dur-fast) ease, box-shadow var(--rc-dur-fast) ease;
}

.decl-section.is-card.is-card-active {
  border-color: var(--rc-btn-soft-border);
}

.decl-section.is-card > .decl-section-title {
  padding: 7px 10px;
  background: var(--rc-surface-hover);
  border-bottom: 1px solid var(--rc-border-subtle);
  color: var(--rc-text-primary);
  font-weight: 600;
}

.decl-section-card-body {
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.decl-row.is-card-row {
  min-height: 32px;
  padding: 5px 8px 5px 5px;
}

.decl-section-card-empty {
  padding: 16px 10px;
  text-align: center;
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
  line-height: 1.45;
  word-break: break-word;
}

.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
}

.no-scrollbar::-webkit-scrollbar {
  display: none;
}
</style>
