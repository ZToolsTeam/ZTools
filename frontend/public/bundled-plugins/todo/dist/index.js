import { List, Form, ActionPanel, Action, Icon, Color, showToast, Toast, Clipboard, useNavigation, useState, useEffect, useRef, useLocale, LocalStorage, confirmAlert } from "@ztools/declarative-ui";
import { t } from "./i18n.js";
import { createTodo, updateTodoItem, deleteTodoItem, clearCompletedTodos, filterAndSearchTodos, readStoredTodos, formatListDate, formatLocalDateKey, isValidDateKey, isTodoDueTodayOrOverdue, parseQuickAddInput, normalizeTags, exportTodosToMarkdown, CorruptTodosError, isBlankQuery, quickAddTitle, TODOS_STORAGE_KEY } from "./logic.js";
import { updateStorageItem, hostUpgradeError } from "./host-compat.js";
function errorMessage(err) {
    return err instanceof Error && err.message ? err.message : String(err);
}
function parseTagsText(raw) {
    return normalizeTags((raw || "").split(/[\s,，]+/).filter(Boolean));
}
function formatPriorityLabel(priority) {
    return priority === "high" ? t("priorityHigh") : priority === "low" ? t("priorityLow") : t("priorityMedium");
}
function formatQuickAddSubtitle(parsed) {
    if (!parsed.hasSyntaxSugar)
        return t("quickAddSubtitle");
    const parts = [formatPriorityLabel(parsed.priority)];
    if (parsed.tags.length > 0) {
        parts.push(parsed.tags.map((tag) => `#${tag}`).join(" "));
    }
    if (parsed.dueDate) {
        const todayKey = formatLocalDateKey();
        parts.push(parsed.dueDate === todayKey ? t("dueTodayTag") : t("dueDateTag", { date: parsed.dueDate }));
    }
    return t("quickAddSugarSubtitle", { details: parts.join(" · ") });
}
function TodoFormEditor(options) {
    useLocale();
    const { pop } = useNavigation();
    const [title, setTitle] = useState(options.initialTitle);
    const [priority, setPriority] = useState(options.initialPriority);
    const [tagsText, setTagsText] = useState(options.initialTags.join(" "));
    const [dueDate, setDueDate] = useState(options.initialDueDate);
    const [error, setError] = useState(undefined);
    const [dueDateError, setDueDateError] = useState(undefined);
    // 保存进行中再按 ⌘↵ 不会重复提交
    const submitting = useRef(false);
    const handleSubmit = async (values) => {
        const todoTitle = typeof values.title === "string" && values.title ? values.title : title;
        const todoPriority = (typeof values.priority === "string" && values.priority ? values.priority : priority);
        const todoTagsRaw = typeof values.tags === "string" ? values.tags : tagsText;
        const todoDueRaw = (typeof values.dueDate === "string" ? values.dueDate : dueDate).trim();
        if (!todoTitle || !todoTitle.trim()) {
            setError(t("titleEmptyError"));
            await showToast(Toast.Style.Failure, t("titleEmptyToast"));
            return;
        }
        if (todoDueRaw && !isValidDateKey(todoDueRaw)) {
            setDueDateError(t("dueDateInvalidError"));
            await showToast(Toast.Style.Failure, t("dueDateInvalidToast"), t("dueDateInvalidError"));
            return;
        }
        if (submitting.current)
            return;
        submitting.current = true;
        try {
            const ok = await options.onSave({
                title: todoTitle.trim(),
                priority: todoPriority,
                tags: parseTagsText(todoTagsRaw),
                dueDate: todoDueRaw
            });
            if (!ok)
                return;
            await showToast(Toast.Style.Success, t(options.successToastKey));
            pop();
        }
        catch (err) {
            const message = errorMessage(err);
            setError(message);
            await showToast(Toast.Style.Failure, t(options.failedToastKey), message);
        }
        finally {
            submitting.current = false;
        }
    };
    return Form({
        navigationTitle: options.navigationTitle,
        // 只保留「保存」：返回用 Esc，表单里 ⌘↵ 也是保存
        actions: ActionPanel({ title: t("formActionsTitle") }, [
            Action.SubmitForm({
                title: t("saveTodo"),
                icon: Icon.Check,
                onSubmit: handleSubmit
            })
        ])
    }, [
        Form.TextField({
            id: "title",
            title: t("titleField"),
            placeholder: t("titlePlaceholder"),
            value: title,
            error,
            autoFocus: true,
            onChange: (val) => {
                setTitle(val);
                if (error)
                    setError(undefined);
            }
        }),
        Form.Dropdown({
            id: "priority",
            title: t("priorityField"),
            value: priority,
            onChange: (val) => setPriority(val)
        }, [
            Form.Dropdown.Item({ title: t("priorityHigh"), value: "high" }),
            Form.Dropdown.Item({ title: t("priorityMedium"), value: "medium" }),
            Form.Dropdown.Item({ title: t("priorityLow"), value: "low" })
        ]),
        Form.TextField({
            id: "tags",
            title: t("tagsField"),
            placeholder: t("tagsPlaceholder"),
            value: tagsText,
            onChange: setTagsText
        }),
        Form.TextField({
            id: "dueDate",
            title: t("dueDateField"),
            placeholder: t("dueDatePlaceholder"),
            value: dueDate,
            error: dueDateError,
            onChange: (val) => {
                setDueDate(val);
                if (dueDateError)
                    setDueDateError(undefined);
            }
        })
    ]);
}
/**
 * 新建待办事项 Form 表单
 */
export function CreateTodoForm({ onCreated, initialTitle = "", initialPriority = "medium", initialTags = [], initialDueDate = "" }) {
    return TodoFormEditor({
        navigationTitle: t("formNavTitle"),
        initialTitle,
        initialPriority,
        initialTags,
        initialDueDate,
        successToastKey: "createSuccess",
        failedToastKey: "createFailed",
        onSave: async ({ title, priority, tags, dueDate }) => {
            const newTodo = createTodo(title, priority, {
                tags,
                dueDate: dueDate || undefined
            });
            return onCreated(newTodo);
        }
    });
}
/**
 * 编辑已有待办事项 Form 表单（保留原完成状态与创建时间）
 */
export function EditTodoForm({ todo, onSaved }) {
    return TodoFormEditor({
        navigationTitle: t("formEditNavTitle"),
        initialTitle: todo.title,
        initialPriority: todo.priority,
        initialTags: todo.tags || [],
        initialDueDate: todo.dueDate || "",
        successToastKey: "editSuccess",
        failedToastKey: "editFailed",
        onSave: onSaved
    });
}
function toLoadError(err) {
    if (err instanceof CorruptTodosError)
        return { message: err.message, corrupt: true, raw: err.raw };
    return { message: err instanceof Error ? err.message : String(err), corrupt: false };
}
/**
 * 待办事项主列表视图
 */
export default function TodoCommand() {
    useLocale();
    const [todos, setTodos] = useState([]);
    const [loaded, setLoaded] = useState(false);
    const [loadError, setLoadError] = useState(undefined);
    // 回车快速添加进行中：连按两次回车不会添加两条
    const adding = useRef(false);
    const [reloadSeq, setReloadSeq] = useState(0);
    const writable = useRef(false);
    const [filter, setFilter] = useState("all");
    const [searchText, setSearchText] = useState("");
    const { push } = useNavigation();
    // 首次打开时从宿主插件存储读回待办
    useEffect(() => {
        let cancelled = false;
        writable.current = false;
        setLoaded(false);
        setLoadError(undefined);
        LocalStorage.getItem(TODOS_STORAGE_KEY)
            .then((raw) => {
            if (cancelled)
                return;
            setTodos(readStoredTodos(raw));
            writable.current = true;
        })
            .catch((err) => {
            if (cancelled)
                return;
            const failure = toLoadError(err);
            setLoadError(failure);
            showToast(Toast.Style.Failure, t("readFailed"), failure.message);
        })
            .finally(() => {
            if (!cancelled)
                setLoaded(true);
        });
        return () => {
            cancelled = true;
        };
    }, [reloadSeq]);
    // 只输入了空白字符时不展示任何待办：否则回车会切换当前选中的那条
    const blankQuery = isBlankQuery(searchText);
    const filtered = blankQuery ? [] : filterAndSearchTodos(todos, filter, searchText);
    // 先写入存储再更新界面：写入失败时界面保持原样
    const commit = async (mutate) => {
        if (!writable.current) {
            await showToast(Toast.Style.Failure, t("cannotEditTitle"), t("cannotEditDesc"));
            return false;
        }
        try {
            const next = await updateStorageItem(LocalStorage, TODOS_STORAGE_KEY, raw => mutate(readStoredTodos(raw)));
            setTodos(next);
            return true;
        }
        catch (err) {
            // 其他窗口把数据写坏了：停止修改，进入可备份的错误状态
            if (err instanceof CorruptTodosError) {
                writable.current = false;
                setLoadError(toLoadError(err));
            }
            await showToast(Toast.Style.Failure, t("saveFailed"), errorMessage(err));
            return false;
        }
    };
    const handleToggle = async (id) => {
        const target = todos.find((t) => t.id === id);
        if (!target)
            return;
        const completed = !target.completed;
        const completedAt = Date.now();
        if (!(await commit(current => {
            if (!current.some(item => item.id === id))
                throw new Error(t("deletedByOtherWindow"));
            return current.map(item => item.id === id ? { ...item, completed, completedAt: completed ? (item.completedAt ?? completedAt) : undefined } : item);
        })))
            return;
        await showToast(Toast.Style.Success, completed ? t("markedCompleted") : t("markedIncomplete"));
    };
    const handleDelete = async (item) => {
        const confirmed = await confirmAlert({
            title: t("deleteConfirmTitle", { title: item.title }),
            message: t("deleteConfirmMsg"),
            primaryAction: { title: t("deleteConfirmPrimary"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!confirmed)
            return;
        if (await commit(current => deleteTodoItem(current, item.id)))
            await showToast(Toast.Style.Success, t("todoDeleted"));
    };
    const handleClearCompleted = async () => {
        const completedCount = todos.filter((item) => item.completed).length;
        if (completedCount === 0) {
            await showToast(Toast.Style.Success, t("noCompletedTodos"));
            return;
        }
        const confirmed = await confirmAlert({
            title: t("clearCompletedConfirmTitle", { count: completedCount }),
            message: t("clearCompletedConfirmMsg"),
            primaryAction: { title: t("clearCompletedConfirmPrimary"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!confirmed)
            return;
        let count = 0;
        if (await commit((current) => {
            count = current.filter((t) => t.completed).length;
            return clearCompletedTodos(current);
        })) {
            await showToast(Toast.Style.Success, count > 0 ? t("clearedCompleted", { count }) : t("noCompletedTodos"));
        }
    };
    const handleQuickAdd = async (parsed) => {
        if (adding.current)
            return;
        adding.current = true;
        try {
            const currentTodayKey = formatLocalDateKey();
            const effectiveDueDate = parsed.dueDate ?? (filter === "today" ? currentTodayKey : undefined);
            const item = createTodo(parsed.title, parsed.priority, {
                tags: parsed.tags,
                dueDate: effectiveDueDate
            });
            if (await commit(current => [item, ...current])) {
                setSearchText("");
                if (filter === "completed" || (filter === "today" && item.dueDate && item.dueDate > currentTodayKey)) {
                    setFilter("all");
                }
                await showToast(Toast.Style.Success, t("todoAdded"));
            }
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("addFailed"), errorMessage(err));
        }
        finally {
            adding.current = false;
        }
    };
    const handleExportMarkdown = async () => {
        const target = filtered.length > 0 ? filtered : todos;
        if (target.length === 0) {
            await showToast(Toast.Style.Failure, t("exportMarkdownEmpty"));
            return;
        }
        try {
            const markdown = exportTodosToMarkdown(target);
            await Clipboard.copy(markdown);
            await showToast(Toast.Style.Success, t("exportMarkdownSuccess", { count: target.length }));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("exportMarkdownFailed"), errorMessage(err));
        }
    };
    const handleOpenCreateForm = (initialInput = "") => {
        if (!writable.current) {
            showToast(Toast.Style.Failure, t("cannotEditTitle"), t("cannotEditDesc"));
            return;
        }
        const parsed = parseQuickAddInput(initialInput);
        const currentTodayKey = formatLocalDateKey();
        const defaultDueDate = parsed.dueDate || (filter === "today" ? currentTodayKey : "");
        push(() => CreateTodoForm({
            initialTitle: parsed.hasSyntaxSugar ? parsed.title : initialInput.trim(),
            initialPriority: parsed.hasSyntaxSugar ? parsed.priority : "medium",
            initialTags: parsed.hasSyntaxSugar ? parsed.tags : [],
            initialDueDate: defaultDueDate,
            onCreated: async (newTodo) => {
                const ok = await commit(current => [newTodo, ...current]);
                if (ok && (filter === "completed" || (filter === "today" && (!newTodo.dueDate || newTodo.dueDate > currentTodayKey)))) {
                    setFilter("all");
                }
                return ok;
            }
        }));
    };
    const handleOpenEditForm = (todo) => {
        if (!writable.current) {
            showToast(Toast.Style.Failure, t("cannotEditTitle"), t("cannotEditDesc"));
            return;
        }
        push(() => EditTodoForm({
            todo,
            onSaved: (updates) => commit((current) => {
                if (!current.some((item) => item.id === todo.id)) {
                    throw new Error(t("deletedByOtherWindow"));
                }
                return updateTodoItem(current, todo.id, updates);
            })
        }));
    };
    const reload = () => setReloadSeq(n => n + 1);
    // 数据损坏时：先把原值完整备份到新键并读回核验，再原子地从空列表重新开始（需确认）
    const backupAndReset = async (failure) => {
        const confirmed = await confirmAlert({
            title: t("backupConfirmTitle"),
            message: t("backupConfirmMsg"),
            primaryAction: { title: t("backupConfirmPrimary"), style: "destructive" },
            dismissAction: { title: t("cancel") }
        });
        if (!confirmed)
            return;
        try {
            if (typeof LocalStorage.compareAndSet !== "function")
                throw hostUpgradeError(t("backupConfirmPrimary"));
            const current = await LocalStorage.getItem(TODOS_STORAGE_KEY);
            if (JSON.stringify(current) !== JSON.stringify(failure.raw))
                throw new Error(t("backupChangedError"));
            const backupKey = `${TODOS_STORAGE_KEY}.backup-${Date.now()}`;
            await LocalStorage.setItem(backupKey, current);
            if (JSON.stringify(await LocalStorage.getItem(backupKey)) !== JSON.stringify(current))
                throw new Error(t("backupVerifyError"));
            if (!(await LocalStorage.compareAndSet(TODOS_STORAGE_KEY, current, [])))
                throw new Error(t("backupRaceError"));
        }
        catch (err) {
            await showToast(Toast.Style.Failure, t("backupFailed"), err instanceof Error ? err.message : String(err));
            return;
        }
        await showToast(Toast.Style.Success, t("backupSuccess"));
        reload();
    };
    // 整个插件的动作只放在 List 级：客户端会把它们以「全局操作」附在每条待办的动作后面，单条待办里不再重复
    const globalActions = ActionPanel({ title: t("globalActions") }, [
        ...(loadError ? [Action({ title: t("reloadTodos"), icon: Icon.Repeat, onAction: reload })] : []),
        ...(loadError?.corrupt ? [Action({ title: t("backupAndRestart"), icon: Icon.Download, onAction: () => backupAndReset(loadError) })] : []),
        Action({
            title: t("newTodo"),
            icon: Icon.Plus,
            shortcut: { modifiers: ["ctrl"], key: "n" },
            onAction: () => handleOpenCreateForm()
        }),
        ...(todos.length > 0 && !loadError ? [Action({
                title: t("exportMarkdown"),
                icon: Icon.Document,
                shortcut: { modifiers: ["ctrl", "shift"], key: "m" },
                onAction: handleExportMarkdown
            })] : []),
        // 没有已完成项时不提供「清空已完成」，避免空状态下次动作是无效操作
        ...(todos.some((item) => item.completed) ? [Action({
                title: t("clearCompleted"),
                icon: Icon.Trash,
                onAction: handleClearCompleted
            })] : [])
    ]);
    // 有输入且没有标题完全相同的待办时，「添加待办」始终排第一，回车即添加；
    // 部分匹配的已有待办排在后面，要操作它们用 ↓ 选中
    const quickTitle = loaded && !loadError ? quickAddTitle(filtered, searchText) : null;
    const parsedQuick = quickTitle ? parseQuickAddInput(searchText) : null;
    const todayKey = formatLocalDateKey();
    const activeCount = todos.filter((item) => !item.completed).length;
    const todayCount = todos.filter((item) => !item.completed && Boolean(item.dueDate) && item.dueDate <= todayKey).length;
    const completedCount = todos.length - activeCount;
    const emptyTitle = loadError ? (loadError.corrupt ? t("emptyCorrupt") : t("emptyLoadErr")) : blankQuery
        ? t("emptyBlankQuery")
        : !loaded
            ? t("emptyLoading")
            : todos.length === 0
                ? t("emptyNone")
                : t("emptyFilterNone");
    const emptyDescription = loadError ? (loadError.corrupt ? t("emptyLoadErrCorruptSub", { message: loadError.message }) : t("emptyLoadErrSub", { message: loadError.message })) : blankQuery ? t("emptyBlankQuerySub") : !loaded ? "" : t("emptyHintSub");
    const sectionTitle = filter === "all"
        ? t("sectionAll", { count: filtered.length })
        : filter === "today"
            ? t("sectionToday", { count: filtered.length })
            : filter === "active"
                ? t("sectionActive", { count: filtered.length })
                : t("sectionCompleted", { count: filtered.length });
    return List({
        // 读取完成前交给客户端显示加载状态，不提前下「还没有待办」的结论
        isLoading: !loaded && !loadError,
        navigationTitle: t("navTitle"),
        searchBarPlaceholder: t("searchPlaceholder"),
        searchText,
        onSearchTextChange: (text) => setSearchText(text),
        ...(loadError ? {} : {
            filterBar: {
                ...(todos.length > 0 ? { summaryText: t("summaryBar", { active: activeCount, today: todayCount, completed: completedCount }) } : {}),
                actions: [
                    {
                        id: "new-todo",
                        label: t("newTodoBtn"),
                        title: t("newTodo"),
                        icon: Icon.Plus,
                        style: "primary",
                        onAction: () => handleOpenCreateForm(searchText.trim())
                    }
                ]
            }
        }),
        searchBarAccessory: List.Dropdown({
            tooltip: t("filterTooltip"),
            value: filter,
            onChange: (val) => setFilter(val)
        }, [
            List.Dropdown.Item({ title: t("filterAll"), value: "all" }),
            List.Dropdown.Item({ title: t("filterToday"), value: "today" }),
            List.Dropdown.Item({ title: t("filterActive"), value: "active" }),
            List.Dropdown.Item({ title: t("filterCompleted"), value: "completed" })
        ]),
        actions: globalActions
    }, [
        // 没有任何条目时不输出分组：否则空状态上方会多一个「全部待办 (0)」标题
        ...(quickTitle || filtered.length > 0 ? [List.Section({
                title: sectionTitle
            }, [
                ...(quickTitle && parsedQuick
                    ? [
                        List.Item({
                            id: "quick-add",
                            title: t("quickAddTitle", { title: quickTitle }),
                            subtitle: formatQuickAddSubtitle(parsedQuick),
                            icon: Icon.Plus,
                            actions: ActionPanel({ title: t("actionsTitle") }, [
                                Action({ title: t("quickAddAction"), icon: Icon.Plus, onAction: () => handleQuickAdd(parsedQuick) }),
                                Action({ title: t("addWithDetailsAction"), icon: Icon.Pencil, onAction: () => handleOpenCreateForm(searchText) })
                            ])
                        })
                    ]
                    : []),
                ...filtered.map((item) => {
                    const dueState = !item.completed ? isTodoDueTodayOrOverdue(item) : null;
                    const dueAccessory = item.dueDate
                        ? dueState === "overdue"
                            ? { tag: { value: t("dueOverdueTag"), color: Color.Red } }
                            : dueState === "today"
                                ? { tag: t("dueTodayTag") }
                                : { tag: item.dueDate }
                        : null;
                    return List.Item({
                        id: item.id,
                        title: item.title,
                        subtitle: formatPriorityLabel(item.priority),
                        icon: item.completed ? Icon.Check : Icon.Circle,
                        accessories: [
                            ...(item.tags && item.tags.length > 0 ? item.tags.map((tag) => ({ tag: `#${tag}` })) : []),
                            ...(dueAccessory ? [dueAccessory] : []),
                            {
                                text: item.completed ? t("statusCompleted") : t("statusPending")
                            },
                            ...(item.createdAt > 0 ? [{ text: formatListDate(item.createdAt) }] : [])
                        ],
                        actions: ActionPanel({ title: t("todoActionsTitle") }, [
                            Action({
                                title: item.completed ? t("markIncomplete") : t("markCompleted"),
                                icon: item.completed ? Icon.Circle : Icon.Check,
                                onAction: () => handleToggle(item.id)
                            }),
                            Action({
                                title: t("editTodo"),
                                icon: Icon.Pencil,
                                shortcut: { modifiers: ["ctrl"], key: "e" },
                                onAction: () => handleOpenEditForm(item)
                            }),
                            Action.CopyToClipboard({
                                title: t("copyTitle"),
                                content: item.title,
                                icon: Icon.CopyClipboard
                            }),
                            Action({
                                title: t("deleteTodo"),
                                icon: Icon.Trash,
                                style: Action.Style.Destructive,
                                shortcut: { modifiers: ["ctrl"], key: "backspace" },
                                onAction: () => handleDelete(item)
                            })
                        ])
                    });
                })
            ])] : []),
        // 没有可显示的待办时用空状态说明原因与下一步，不再塞一条可选中的占位行；
        // 空列表时回车、⌘K 由客户端回退到上面的 List 级动作（新建 / 重新读取）
        ...(!quickTitle && filtered.length === 0 ? [renderEmptyState(emptyTitle, emptyDescription, loadError ? Icon.ExclamationMark : Icon.CheckCircle)] : [])
    ]);
}
/**
 * 空列表时的空状态。客户端在运行时提供 SDK：新版客户端有 List.EmptyView，渲染成居中、不可选中的空状态；
 * 旧版客户端没有它，退回一条不带动作的占位条目（与旧版插件行为一致，回车仍走 List 级动作）。
 */
function renderEmptyState(title, description, icon) {
    const emptyView = List.EmptyView;
    if (typeof emptyView === "function") {
        return emptyView({ title, description: description || undefined, icon });
    }
    return List.Item({ id: "empty-item", title, subtitle: description || undefined, icon: Icon.Document });
}
