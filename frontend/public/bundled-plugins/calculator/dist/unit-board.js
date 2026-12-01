/**
 * 单位换算看板：选定分类后，把输入数值一次换算成该分类下的全部单位。
 * - 分类下拉切换 9 大分类（长度、质量、面积、体积、速度、角度、数据存储、功与能量、温度）；
 * - 输入框支持数值、科学计数法与算式（3*12），也可输入“5 kg”直接切换分类与基准单位；
 * - 每行可复制带单位结果、纯数值、换算等式，设为基准单位，调整保留小数位数。
 */
import { List, ActionPanel, Action, Icon, Clipboard, showToast, Toast, useState, useLocale } from "@ztools/declarative-ui";
import { t, getUnitCategoryName, getUnitSystemLabel } from "./i18n.js";
import { UNIT_CATEGORIES, convertUnitValue, evaluateMathExpression, findUnitCategory, formatUnitValue, getUnitName, getUnitSymbol, resolveUnitAlias } from "./calculator-engine.js";
const PRECISION_OPTIONS = [0, 2, 4, 6, 8, 10];
const DEFAULT_PRECISION = 4;
const PLAIN_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
/** “5 kg”“3斤”“100 km/h”：数值 + 单位，单位写法与内联换算一致 */
const VALUE_WITH_UNIT_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z\u4e00-\u9fa5°′″][a-z0-9\u4e00-\u9fa5°′″²³/·]*)$/i;
/** 解析看板输入：空输入按 1 处理；数值；数值 + 已知单位；其余交给安全算式求值 */
function parseBoardInput(raw, locale) {
    const text = raw.trim();
    if (!text)
        return { kind: "value", value: 1 };
    if (PLAIN_NUMBER_RE.test(text)) {
        const value = Number(text);
        return Number.isFinite(value) ? { kind: "value", value } : { kind: "error" };
    }
    const withUnit = text.match(VALUE_WITH_UNIT_RE);
    if (withUnit) {
        const ref = resolveUnitAlias(withUnit[2] ?? "");
        const value = Number(withUnit[1]);
        if (ref && Number.isFinite(value))
            return { kind: "value", value, unitOverride: ref };
    }
    const math = evaluateMathExpression(text, { locale });
    if (math.isCalculation && !math.error && math.answer !== null && Number.isFinite(math.answer)) {
        return { kind: "value", value: math.answer };
    }
    return { kind: "error" };
}
export default function UnitBoardCommand(props) {
    const locale = useLocale();
    const initialCategory = (props?.categoryId && findUnitCategory(props.categoryId)) || UNIT_CATEGORIES[0];
    const initialUnit = initialCategory.units.find((unit) => unit.id === props?.unitId)?.id ?? initialCategory.defaultFrom;
    const [categoryId, setCategoryId] = useState(initialCategory.id);
    const [fromUnitId, setFromUnitId] = useState(initialUnit);
    const [searchText, setSearchText] = useState(typeof props?.initialValue === "string" ? props.initialValue : "");
    const [precision, setPrecision] = useState(DEFAULT_PRECISION);
    const parsed = parseBoardInput(searchText, locale);
    // 输入里带了单位（5 kg）时以输入为准，不改动保存的分类，清掉单位后恢复原来的选择
    const selectedCategory = findUnitCategory(categoryId) ?? UNIT_CATEGORIES[0];
    const category = parsed.kind === "value" && parsed.unitOverride ? parsed.unitOverride.category : selectedCategory;
    const fromUnit = parsed.kind === "value" && parsed.unitOverride
        ? parsed.unitOverride.unit
        : category.units.find((unit) => unit.id === fromUnitId) ?? category.units[0];
    const categoryName = getUnitCategoryName(category.id);
    const fromSymbol = getUnitSymbol(fromUnit, locale);
    const fromLabel = `${getUnitName(fromUnit, locale)} [${fromSymbol}]`;
    const value = parsed.kind === "value" ? parsed.value : 1;
    const valueText = formatUnitValue(value, 12);
    const copy = async (text, label) => {
        await Clipboard.copy(text);
        await showToast(Toast.Style.Success, t("copiedToastTitle", { label }), text);
    };
    const changeCategory = (nextId) => {
        const next = findUnitCategory(nextId);
        if (!next)
            return;
        // 输入里带单位（5 kg）时切换分类要去掉单位，否则显示仍由输入里的单位决定
        if (parsed.kind === "value" && parsed.unitOverride)
            setSearchText(valueText);
        setCategoryId(next.id);
        setFromUnitId(next.defaultFrom);
    };
    const setBaseUnit = async (unit) => {
        // 输入里带单位时先去掉单位，只保留数值，避免设好的基准被输入里的单位覆盖
        if (parsed.kind === "value" && parsed.unitOverride)
            setSearchText(valueText);
        setCategoryId(category.id);
        setFromUnitId(unit.id);
        await showToast(Toast.Style.Success, t("unitBoardBaseChangedToast", { unit: `${getUnitName(unit, locale)} (${getUnitSymbol(unit, locale)})` }));
    };
    const precisionSubmenu = () => ActionPanel.Submenu({ title: t("unitBoardPrecisionSubmenu"), icon: Icon.Gear }, PRECISION_OPTIONS.map((digits) => Action({
        key: `precision-${digits}`,
        title: t("unitBoardPrecisionOption", { digits }),
        icon: digits === precision ? Icon.Check : Icon.Circle,
        onAction: () => setPrecision(digits)
    })));
    const unitItem = (unit) => {
        const isBase = unit.id === fromUnit.id;
        const symbol = getUnitSymbol(unit, locale);
        const name = getUnitName(unit, locale);
        const subtitle = t("unitBoardRowSubtitle", { name, system: getUnitSystemLabel(unit.system) });
        const converted = convertUnitValue(value, category.id, fromUnit.id, unit.id);
        if (!converted.ok) {
            return List.Item({
                id: `unit-${unit.id}`,
                title: t("unitBoardOverflow"),
                subtitle,
                icon: Icon.ExclamationMark,
                accessories: [{ text: symbol }],
                actions: ActionPanel({ title: name }, [
                    Action({ title: t("unitBoardActionSetBase", { name }), icon: Icon.ArrowRight, onAction: () => setBaseUnit(unit) }),
                    precisionSubmenu()
                ])
            });
        }
        const formatted = formatUnitValue(converted.value, precision);
        const withUnit = `${formatted} ${symbol}`;
        return List.Item({
            id: `unit-${unit.id}`,
            title: withUnit,
            subtitle,
            icon: isBase ? Icon.Check : Icon.Circle,
            keywords: [name, symbol, unit.id],
            accessories: isBase
                ? [{ text: t("unitBoardBaseAccessory") }]
                : [{ text: t("accessoryEnterCopy"), icon: Icon.CopyClipboard }],
            actions: ActionPanel({ title: name }, [
                Action({ title: t("unitBoardActionCopyWithUnit", { text: withUnit }), icon: Icon.CopyClipboard, onAction: () => copy(withUnit, name) }),
                Action({
                    title: t("unitBoardActionCopyNumber"),
                    icon: Icon.CopyClipboard,
                    shortcut: { modifiers: ["ctrl", "shift"], key: "c" },
                    onAction: () => copy(formatted, name)
                }),
                Action({
                    title: t("actionPasteToApp"),
                    icon: Icon.Checkmark,
                    shortcut: { modifiers: ["ctrl", "shift"], key: "v" },
                    onAction: async () => {
                        await Clipboard.paste(withUnit);
                        await showToast(Toast.Style.Success, t("pastedToastTitle"), withUnit);
                    }
                }),
                Action({
                    title: t("unitBoardActionCopyEquation"),
                    icon: Icon.Document,
                    shortcut: { modifiers: ["ctrl", "alt"], key: "c" },
                    onAction: () => copy(`${valueText} ${fromSymbol} = ${withUnit}`, t("labelFullExpr"))
                }),
                Action({
                    title: t("unitBoardActionSetBase", { name }),
                    icon: Icon.ArrowRight,
                    shortcut: { modifiers: ["ctrl"], key: "b" },
                    onAction: () => setBaseUnit(unit)
                }),
                precisionSubmenu()
            ])
        });
    };
    const resetAction = Action({ title: t("unitBoardResetInput"), icon: Icon.Repeat, onAction: () => setSearchText("1") });
    const children = [];
    if (parsed.kind === "error") {
        children.push(List.Item({
            id: "unit-input-error",
            title: t("unitBoardInvalidInput"),
            subtitle: searchText.trim(),
            icon: Icon.ExclamationMark,
            accessories: [{ text: t("unitBoardInvalidAccessory") }],
            actions: ActionPanel({}, [resetAction])
        }));
    }
    else if (category.id === "temp" && !convertUnitValue(value, "temp", fromUnit.id, "celsius").ok) {
        children.push(List.Item({
            id: "unit-input-error",
            title: t("unitBoardBelowAbsoluteZero"),
            subtitle: `${valueText} ${fromSymbol}`,
            icon: Icon.ExclamationMark,
            actions: ActionPanel({}, [resetAction])
        }));
    }
    else {
        children.push(List.Section({ title: t("unitBoardSection", { category: categoryName, value: valueText, unit: fromLabel, precision }) }, category.units.map(unitItem)));
    }
    return List({
        navigationTitle: t("unitBoardNavTitle"),
        searchBarPlaceholder: t("unitBoardPlaceholder", { unit: fromLabel }),
        searchText,
        onSearchTextChange: setSearchText,
        searchBarAccessory: List.Dropdown({ tooltip: t("unitBoardCategoryTooltip"), value: category.id, onChange: changeCategory }, UNIT_CATEGORIES.map((item) => List.Dropdown.Item({
            key: item.id,
            title: t("unitBoardCategoryOption", { name: getUnitCategoryName(item.id), count: item.units.length }),
            value: item.id
        })))
    }, children);
}
