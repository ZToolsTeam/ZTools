import { getLocale } from "@ztools/declarative-ui";
import { QUICK_TODAY_TOKEN_ZH, QUICK_TOMORROW_TOKEN_ZH } from "./quick-sugar.zh-data.js";
/**
 * ZTools 极简待办事项业务逻辑 (纯函数)
 */
const TODO_LOGIC_MESSAGES = {
    "zh-CN": {
        titleRequired: "待办事项标题不能为空",
        uuidUnavailable: "无法生成唯一标识，请重启客户端后重试",
        corruptData: "已保存的待办数据损坏，为保护原数据已暂停修改"
    },
    "en-US": {
        titleRequired: "Todo title cannot be empty",
        uuidUnavailable: "Unable to generate unique ID; please restart the client and try again",
        corruptData: "Saved todo data is corrupted; modifications are paused to protect original data"
    }
};
function todoLogicStrings() {
    const locale = getLocale();
    return TODO_LOGIC_MESSAGES[locale] ?? TODO_LOGIC_MESSAGES["en-US"];
}
export function formatLocalDateKey(timestamp = Date.now()) {
    const d = new Date(timestamp);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
export function isValidDateKey(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}
export function normalizeTags(tags) {
    if (!Array.isArray(tags))
        return [];
    const seen = new Set();
    const out = [];
    for (const raw of tags) {
        if (typeof raw !== "string")
            continue;
        const cleaned = raw.trim().replace(/^#+/, "").trim();
        if (!cleaned)
            continue;
        const key = cleaned.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(cleaned);
        if (out.length >= 5)
            break;
    }
    return out;
}
/**
 * 解析搜索框快录语法糖：
 * - `!!` 或 `!high` 设为高优先级，`!low` 设为低优先级
 * - `#标签` 提取标签（最多 5 个，去重）
 * - `@today` / `@今天` / `@tomorrow` / `@明天` / `@YYYY-MM-DD` 设置截止日期
 */
export function parseQuickAddInput(input, now = Date.now()) {
    const raw = (input || "").trim();
    if (!raw) {
        return { title: "", priority: "medium", tags: [], hasSyntaxSugar: false };
    }
    let priority = "medium";
    const rawTags = [];
    let dueDate;
    let hasSyntaxSugar = false;
    const titleParts = [];
    for (const token of raw.split(/\s+/)) {
        const lower = token.toLowerCase();
        if (token === "!!" || lower === "!high") {
            priority = "high";
            hasSyntaxSugar = true;
            continue;
        }
        if (lower === "!low") {
            priority = "low";
            hasSyntaxSugar = true;
            continue;
        }
        if (token.startsWith("#") && token.length > 1) {
            const tag = token.slice(1).replace(/^#+/, "");
            if (tag) {
                rawTags.push(tag);
                hasSyntaxSugar = true;
                continue;
            }
        }
        if (lower === "@today" || token === QUICK_TODAY_TOKEN_ZH) {
            dueDate = formatLocalDateKey(now);
            hasSyntaxSugar = true;
            continue;
        }
        if (lower === "@tomorrow" || token === QUICK_TOMORROW_TOKEN_ZH) {
            const tomorrow = new Date(now);
            tomorrow.setDate(tomorrow.getDate() + 1);
            dueDate = formatLocalDateKey(tomorrow.getTime());
            hasSyntaxSugar = true;
            continue;
        }
        if (token.startsWith("@") && isValidDateKey(token.slice(1))) {
            dueDate = token.slice(1);
            hasSyntaxSugar = true;
            continue;
        }
        titleParts.push(token);
    }
    return {
        title: titleParts.join(" ").trim(),
        priority,
        tags: normalizeTags(rawTags),
        ...(dueDate ? { dueDate } : {}),
        hasSyntaxSugar
    };
}
export function createTodo(title, priority = "medium", extra) {
    const s = todoLogicStrings();
    const trimmed = (title || "").trim();
    if (!trimmed) {
        throw new Error(s.titleRequired);
    }
    if (typeof globalThis.crypto?.randomUUID !== 'function') {
        throw new Error(s.uuidUnavailable);
    }
    const tags = normalizeTags(extra?.tags);
    const dueDate = isValidDateKey(extra?.dueDate) ? extra.dueDate : undefined;
    return {
        id: "todo_" + Date.now().toString(36) + "_" + globalThis.crypto.randomUUID(),
        title: trimmed,
        completed: false,
        priority,
        createdAt: Date.now(),
        ...(tags.length > 0 ? { tags } : {}),
        ...(dueDate ? { dueDate } : {})
    };
}
export function toggleTodoStatus(todos, id) {
    return todos.map((item) => {
        if (item.id === id) {
            const nextCompleted = !item.completed;
            return {
                ...item,
                completed: nextCompleted,
                completedAt: nextCompleted ? Date.now() : undefined
            };
        }
        return item;
    });
}
export function updateTodoItem(todos, id, updates) {
    const s = todoLogicStrings();
    const trimmed = (updates.title || "").trim();
    if (!trimmed) {
        throw new Error(s.titleRequired);
    }
    const priority = updates.priority === "high" || updates.priority === "low" ? updates.priority : "medium";
    return todos.map((item) => {
        if (item.id === id) {
            const nextTags = updates.tags !== undefined ? normalizeTags(updates.tags) : item.tags;
            const nextDueDate = updates.dueDate !== undefined
                ? (isValidDateKey(updates.dueDate) ? updates.dueDate : undefined)
                : item.dueDate;
            const next = {
                ...item,
                title: trimmed,
                priority
            };
            if (nextTags && nextTags.length > 0) {
                next.tags = nextTags;
            }
            else {
                delete next.tags;
            }
            if (nextDueDate) {
                next.dueDate = nextDueDate;
            }
            else {
                delete next.dueDate;
            }
            return next;
        }
        return item;
    });
}
export function deleteTodoItem(todos, id) {
    return todos.filter((item) => item.id !== id);
}
export function clearCompletedTodos(todos) {
    return todos.filter((item) => !item.completed);
}
export function isTodoDueTodayOrOverdue(item, now = Date.now()) {
    if (!item.dueDate || !isValidDateKey(item.dueDate))
        return null;
    const today = formatLocalDateKey(now);
    if (item.dueDate < today)
        return "overdue";
    if (item.dueDate === today)
        return "today";
    return null;
}
export function filterAndSearchTodos(todos, filter = "all", searchQuery = "", now = Date.now()) {
    let list = todos;
    const todayKey = formatLocalDateKey(now);
    // 1. 状态过滤
    if (filter === "active") {
        list = list.filter((item) => !item.completed);
    }
    else if (filter === "completed") {
        list = list.filter((item) => item.completed);
    }
    else if (filter === "today") {
        list = list.filter((item) => !item.completed && Boolean(item.dueDate) && item.dueDate <= todayKey);
    }
    // 2. 关键词检索（支持标题、#标签、@today/@今天、@tomorrow/@明天 匹配）
    const q = (searchQuery || "").trim().toLowerCase();
    if (q) {
        const tagQuery = q.startsWith("#") ? q.slice(1) : q;
        const tomorrow = new Date(now);
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowKey = formatLocalDateKey(tomorrow.getTime());
        list = list.filter((item) => {
            if (item.title.toLowerCase().includes(q))
                return true;
            if (item.tags?.some((tag) => tag.toLowerCase().includes(tagQuery) || `#${tag.toLowerCase()}` === q))
                return true;
            if ((q === "@today" || q === QUICK_TODAY_TOKEN_ZH) && item.dueDate === todayKey)
                return true;
            if ((q === "@tomorrow" || q === QUICK_TOMORROW_TOKEN_ZH) && item.dueDate === tomorrowKey)
                return true;
            if (item.dueDate && item.dueDate.includes(q.replace(/^@/, "")))
                return true;
            return false;
        });
    }
    // 3. 排序：有关键词时标题完全相同的排最前；其余未完成在前（高优先级排前），已完成在后
    const priorityWeight = {
        high: 3,
        medium: 2,
        low: 1
    };
    return [...list].sort((a, b) => {
        if (q) {
            const aExact = isSameTitle(a.title, q);
            const bExact = isSameTitle(b.title, q);
            if (aExact !== bExact)
                return aExact ? -1 : 1;
        }
        if (a.completed !== b.completed) {
            return a.completed ? 1 : -1;
        }
        const diff = priorityWeight[b.priority] - priorityWeight[a.priority];
        if (diff !== 0)
            return diff;
        return b.createdAt - a.createdAt;
    });
}
function isSameTitle(title, query) {
    return title.trim().toLowerCase() === query.trim().toLowerCase();
}
/** 搜索框里只有空白字符：此时既不能添加，也不能让回车改动任何已有待办 */
export function isBlankQuery(searchText) {
    return typeof searchText === "string" && searchText.length > 0 && !searchText.trim();
}
/**
 * 回车快速添加的标题：解析语法糖后标题非空、且当前可见列表里没有标题完全相同（忽略大小写）的待办时返回纯标题，否则返回 null。
 * 只是部分匹配已有待办时照样可以添加，「添加待办」条目排在第一位，回车不会误改已有待办。
 */
export function quickAddTitle(visible, searchText) {
    const parsed = parseQuickAddInput(searchText);
    if (!parsed.title)
        return null;
    return visible.some((item) => isSameTitle(item.title, parsed.title)) ? null : parsed.title;
}
/**
 * 将待办列表导出为标准 Markdown Checklist，便于直接粘贴进日报/周报或笔记文档
 */
export function exportTodosToMarkdown(todos, heading) {
    if (!Array.isArray(todos) || todos.length === 0)
        return "";
    const lines = todos.map((item) => {
        const box = item.completed ? "x" : " ";
        const parts = [`- [${box}] ${item.title}`];
        if (item.priority === "high")
            parts.push("[!]");
        if (item.tags && item.tags.length > 0) {
            parts.push(item.tags.map((tag) => `#${tag}`).join(" "));
        }
        if (item.dueDate) {
            parts.push(`@${item.dueDate}`);
        }
        return parts.join(" ");
    });
    return heading ? `## ${heading}\n\n${lines.join("\n")}` : lines.join("\n");
}
export const TODOS_STORAGE_KEY = "todo.items.v1";
/**
 * 校验从存储读回的待办列表：结构不对的条目直接丢弃，不让损坏数据导致整个列表崩溃
 */
export function sanitizeStoredTodos(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (!item || typeof item !== "object")
            continue;
        const t = item;
        if (typeof t.id !== "string" || seen.has(t.id))
            continue;
        if (typeof t.title !== "string" || !t.title.trim())
            continue;
        seen.add(t.id);
        const priority = t.priority === "high" || t.priority === "low" ? t.priority : "medium";
        const tags = Array.isArray(t.tags) ? normalizeTags(t.tags.filter((v) => typeof v === "string")) : [];
        const dueDate = isValidDateKey(t.dueDate) ? t.dueDate : undefined;
        out.push({
            id: t.id,
            title: t.title,
            completed: t.completed === true,
            priority,
            createdAt: typeof t.createdAt === "number" ? t.createdAt : 0,
            ...(t.completed === true && typeof t.completedAt === "number" ? { completedAt: t.completedAt } : {}),
            ...(tags.length > 0 ? { tags } : {}),
            ...(dueDate ? { dueDate } : {})
        });
    }
    return out;
}
/** 已保存的待办数据结构不对：携带读回的原值，便于先完整备份再重新开始 */
export class CorruptTodosError extends Error {
    raw;
    constructor(raw) {
        super(todoLogicStrings().corruptData);
        this.name = "CorruptTodosError";
        this.raw = raw;
    }
}
/**
 * 把存储读回的值转成待办列表；结构不对（不是数组或有无法识别的条目）时抛 CorruptTodosError，绝不在它上面写入
 */
export function readStoredTodos(raw) {
    const items = sanitizeStoredTodos(raw);
    if (raw !== undefined && (!Array.isArray(raw) || items.length !== raw.length)) {
        throw new CorruptTodosError(raw);
    }
    return items;
}
/**
 * 列表行右侧的日期：没有记录时间（旧数据为 0）时不显示；不是今年的带上年份，避免跨年后分不清
 */
export function formatListDate(timestamp, now = Date.now()) {
    if (!Number.isFinite(timestamp) || timestamp <= 0)
        return "";
    const date = new Date(timestamp);
    const sameYear = date.getFullYear() === new Date(now).getFullYear();
    return date.toLocaleDateString(getLocale(), sameYear ? { month: "2-digit", day: "2-digit" } : { year: "numeric", month: "2-digit", day: "2-digit" });
}
