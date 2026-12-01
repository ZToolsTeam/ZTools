/**
 * 人民币大写与中文数字视图（calc-rmb）：
 * - 输入阿拉伯数字：票据人民币大写、中文大写、中文小写；
 * - 输入中文数字：阿拉伯数字（含口语省略提示）、票据大写、中文大写、中文小写；
 * - 票据规则（人民币前缀、元/圆、整/正、分位处理、零元）在动作面板与规则区切换。
 */
import { List, ActionPanel, Action, Icon, Clipboard, showToast, Toast, useState, useLocale } from "@ztools/declarative-ui";
import { t } from "./i18n.js";
import { CHINESE_INPUT_EXAMPLES } from "./chinese-number.zh-data.js";
import { ConversionError, DEFAULT_TICKET_RULES, TICKET_ROUNDING_MODES, convertChineseNumberInput, numberToChinese } from "./chinese-number.js";
export { toChineseAmount, numberToChinese, numberToTicketUppercase, parseChineseNumber, chineseToNumber, convertChineseNumberInput, DEFAULT_TICKET_RULES } from "./chinese-number.js";
/** 结果行的固定 id 与文案；票据大写行沿用 rmb-result，旧快捷入口与测试都依赖它 */
const ROW_META = {
    arabic: { id: "rmb-arabic", tagKey: "rmbTagArabic", copyKey: "rmbActionCopyArabic" },
    ticket: { id: "rmb-result", tagKey: "rmbTagTicket", copyKey: "rmbActionCopy" },
    upper: { id: "rmb-upper", tagKey: "rmbTagUpper", copyKey: "rmbActionCopyUpper" },
    lower: { id: "rmb-lower", tagKey: "rmbTagLower", copyKey: "rmbActionCopyLower" }
};
const ARABIC_EXAMPLES = [
    { value: "12345.67", labelKey: "rmbExampleInvoice" },
    { value: "0.05", labelKey: "rmbExampleFen" },
    { value: "100200300.50", labelKey: "rmbExampleLarge" }
];
const CHINESE_EXAMPLE_LABEL_KEYS = ["rmbExampleTicketReverse", "rmbExampleLowerReverse", "rmbExampleColloquial"];
function roundingLabel(mode) {
    if (mode === "half-up")
        return t("rmbRoundingHalfUp");
    if (mode === "truncate")
        return t("rmbRoundingTruncate");
    return t("rmbRoundingExact");
}
function nextRounding(mode) {
    const index = TICKET_ROUNDING_MODES.indexOf(mode);
    return TICKET_ROUNDING_MODES[(index + 1) % TICKET_ROUNDING_MODES.length] ?? "exact";
}
const RULES = [
    {
        id: "prefix",
        label: (r) => t("rmbRulePrefix", { value: r.currencyPrefix ? t("rmbRulePrefixOn") : t("rmbRulePrefixOff") }),
        hint: () => t("rmbRulePrefixHint"),
        active: (r) => r.currencyPrefix,
        next: (r) => ({ ...r, currencyPrefix: !r.currencyPrefix })
    },
    {
        id: "yuan",
        label: (r) => t("rmbRuleYuan", { value: r.formalYuan ? t("rmbRuleYuanFormal") : t("rmbRuleYuanStandard") }),
        hint: () => t("rmbRuleYuanHint"),
        active: (r) => r.formalYuan,
        next: (r) => ({ ...r, formalYuan: !r.formalYuan })
    },
    {
        id: "whole",
        label: (r) => t("rmbRuleWhole", { value: r.wholeAlt ? t("rmbRuleWholeAlt") : t("rmbRuleWholeStandard") }),
        hint: () => t("rmbRuleWholeHint"),
        active: (r) => r.wholeAlt,
        next: (r) => ({ ...r, wholeAlt: !r.wholeAlt })
    },
    {
        id: "rounding",
        label: (r) => t("rmbRuleRounding", { value: roundingLabel(r.roundingMode) }),
        hint: () => t("rmbRuleRoundingHint"),
        active: (r) => r.roundingMode !== "exact",
        next: (r) => ({ ...r, roundingMode: nextRounding(r.roundingMode) })
    },
    {
        id: "zero-yuan",
        label: (r) => t("rmbRuleZeroYuan", { value: r.showZeroYuan ? t("rmbRuleZeroYuanShow") : t("rmbRuleZeroYuanHide") }),
        hint: () => t("rmbRuleZeroYuanHint"),
        active: (r) => r.showZeroYuan,
        next: (r) => ({ ...r, showZeroYuan: !r.showZeroYuan })
    }
];
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export default function RmbCommand(props) {
    const locale = useLocale();
    const initialQuery = typeof props?.initialQuery === "string" ? props.initialQuery : "";
    const [text, setText] = useState(initialQuery);
    const [rules, setRules] = useState(DEFAULT_TICKET_RULES);
    const trimmed = text.trim();
    const isChineseLocale = /^zh(?:[-_]|$)/i.test(String(locale ?? ""));
    let conversion = null;
    let inputError = "";
    if (trimmed) {
        try {
            conversion = convertChineseNumberInput(trimmed, rules);
        }
        catch (error) {
            inputError = error instanceof ConversionError ? error.message : errorMessage(error);
        }
    }
    const copy = async (value, label) => {
        await Clipboard.copy(value);
        await showToast(Toast.Style.Success, t("copiedToastTitle", { label }), value);
    };
    const paste = async (value) => {
        await Clipboard.paste(value);
        await showToast(Toast.Style.Success, t("pastedToastTitle"), value);
    };
    const toggleRule = async (rule) => {
        const updated = rule.next(rules);
        setRules(updated);
        await showToast(Toast.Style.Success, t("rmbRuleChangedToast", { rule: rule.label(updated) }));
    };
    const rulesSubmenu = () => ActionPanel.Submenu({ title: t("rmbRulesSubmenu"), icon: Icon.Gear }, RULES.map((rule) => Action({
        key: `rule-${rule.id}`,
        title: rule.label(rules),
        icon: rule.active(rules) ? Icon.Check : Icon.Circle,
        onAction: () => toggleRule(rule)
    })));
    const rowSubtitle = (row) => {
        if (row.kind === "ticket")
            return t("rmbRowTicketSubtitle", { rounding: roundingLabel(rules.roundingMode) });
        if (row.kind === "upper")
            return t("rmbRowUpperSubtitle");
        if (row.kind === "lower")
            return t("rmbRowLowerSubtitle");
        // 口语省略写法（三百五、一万五）与规范写法（三百零五）结果不同，附上规范读法便于核对
        return row.colloquial && row.value
            ? t("rmbRowArabicColloquialSubtitle", { reading: numberToChinese(row.value, "lower") })
            : t("rmbRowArabicSubtitle");
    };
    const resultItem = (row) => {
        const meta = ROW_META[row.kind];
        const tag = t(meta.tagKey);
        const value = row.value;
        if (row.error || value === undefined) {
            return List.Item({
                id: meta.id,
                title: row.error ?? "",
                subtitle: t("rmbRowTicketFailedSubtitle"),
                icon: Icon.ExclamationMark,
                accessories: [{ text: tag }],
                actions: ActionPanel({ title: tag }, [rulesSubmenu()])
            });
        }
        return List.Item({
            id: meta.id,
            title: value,
            subtitle: rowSubtitle(row),
            icon: row.kind === "ticket" ? Icon.Document : Icon.Text,
            accessories: [{ text: tag }, { text: t("accessoryEnterCopy"), icon: Icon.CopyClipboard }],
            actions: ActionPanel({ title: tag }, [
                Action({ title: t(meta.copyKey), icon: Icon.CopyClipboard, onAction: () => copy(value, tag) }),
                Action({
                    title: t("actionPasteToApp"),
                    icon: Icon.Checkmark,
                    shortcut: { modifiers: ["ctrl", "shift"], key: "v" },
                    onAction: () => paste(value)
                }),
                Action({
                    title: t("rmbActionCopyPair"),
                    icon: Icon.Document,
                    shortcut: { modifiers: ["ctrl", "alt"], key: "c" },
                    onAction: () => copy(`${trimmed} = ${value}`, t("labelFullExpr"))
                }),
                rulesSubmenu()
            ])
        });
    };
    const exampleItem = (value, label, index) => List.Item({
        id: `rmb-eg-${index}`,
        title: value,
        subtitle: label,
        icon: Icon.Star,
        actions: ActionPanel({ title: t("panelExamples") }, [
            Action({ title: t("rmbActionFillExample"), icon: Icon.Pencil, onAction: () => setText(value) }),
            Action({ title: t("actionCopyExpr"), icon: Icon.CopyClipboard, onAction: () => copy(value, label) })
        ])
    });
    const children = [];
    if (inputError) {
        children.push(List.Section({ title: t("rmbSectionResults") }, [
            List.Item({
                id: "rmb-error",
                title: inputError,
                subtitle: t("rmbErrorSubtitle"),
                icon: Icon.ExclamationMark,
                actions: ActionPanel({}, [
                    Action({ title: t("rmbActionClearInput"), icon: Icon.Trash, onAction: () => setText("") })
                ])
            })
        ]));
    }
    else if (conversion) {
        children.push(List.Section({ title: t("rmbSectionResults") }, conversion.rows.map(resultItem)));
    }
    else {
        children.push(List.Item({ id: "rmb-input", title: t("rmbIdleTitle"), subtitle: t("rmbIdleSubtitle"), icon: Icon.Text }));
        // 中文输入示例本身是中文，只在中文界面展示
        const examples = [
            ...ARABIC_EXAMPLES.map((eg) => ({ value: eg.value, label: t(eg.labelKey) })),
            ...(isChineseLocale
                ? CHINESE_INPUT_EXAMPLES.map((value, index) => ({ value, label: t(CHINESE_EXAMPLE_LABEL_KEYS[index] ?? "rmbExampleLowerReverse") }))
                : [])
        ];
        children.push(List.Section({ title: t("rmbSectionExamples") }, examples.map((eg, index) => exampleItem(eg.value, eg.label, index))));
    }
    children.push(List.Section({ title: t("rmbSectionRules") }, RULES.map((rule) => List.Item({
        id: `rmb-rule-${rule.id}`,
        title: rule.label(rules),
        subtitle: rule.hint(),
        icon: rule.active(rules) ? Icon.Check : Icon.Circle,
        actions: ActionPanel({ title: t("rmbRulesSubmenu") }, [
            Action({ title: t("rmbActionToggleRule"), icon: Icon.Repeat, onAction: () => toggleRule(rule) })
        ])
    }))));
    return List({
        navigationTitle: t("rmbNavTitle"),
        searchText: text,
        onSearchTextChange: setText,
        searchBarPlaceholder: t("rmbSearchPlaceholder")
    }, children);
}
