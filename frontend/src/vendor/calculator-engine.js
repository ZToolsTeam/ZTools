// 由 scripts/sync-bundled-plugins.mjs 从 plugins/calculator/dist/calculator-engine.js 生成，请勿手改
/**
 * 实时数学计算与色彩检测引擎 (Safe Expression Evaluator & Color Inspector)
 * 纯算法实现，彻底禁止 eval() 与 new Function()，完全符合 AST 安全扫描规范
 */
import { calculatorPluginStorage as LocalStorage } from '../utils/calculatorPluginStorage.js';
import { getLocale } from "@ztools/declarative-ui";
const HISTORY_STORAGE_KEY = "ztools-calculator-history-v1";
/** 未置顶历史最多保留的条数；置顶项不受限制，不会被淘汰 */
export const MAX_RECENT_HISTORY = 100;
const ENGINE_MESSAGES = {
    "zh-CN": {
        invalidNumber: '数字格式不正确: "{value}"',
        unknownIdentifier: '未知标识符: "{word}"',
        illegalChar: '非法输入字符: "{char}"',
        mismatchedParens: "括号不匹配",
        missingUnaryOperand: "负号后缺少数字",
        missingBinaryOperand: "运算符参数不足",
        divideByZero: "除数不能为零",
        unimplementedOp: "未实现的运算符: {op}",
        missingFuncArg: "函数参数不足",
        negativeSqrt: "负数没有实数平方根",
        unimplementedFunc: "未实现的函数: {fn}",
        incompleteExpr: "计算表达式格式不完整",
        overflowOrNonReal: "计算结果溢出或无实数解",
        belowAbsoluteZero: "温度不能低于绝对零度（0 K / -273.15 °C / -459.67 °F）",
        unitOverflow: "换算结果超出数值范围",
        unitCategoryMismatch: '单位类型不一致，无法换算："{from}" 属于 {fromCategory}，"{to}" 属于 {toCategory}',
        unitDetails: "单位换算 ({category}): {from} -> {to}",
        dateOutOfRange: "日期超出可表示范围",
        dateNotExist: '日期不存在: "{expr}"',
        dateToday: "今天",
        dateDaysLater: "{days} 天后",
        dateDaysAgo: "{days} 天前",
        dateFutureDetails: "{expr} (未来 {count} {unit})",
        datePastDetails: "{expr} (过去 {count} {unit})",
        dateForwardDetails: "{desc} (往后 {count} {unit})",
        dateBackwardDetails: "{desc} (往前 {count} {unit})",
        weekdays: "星期日,星期一,星期二,星期三,星期四,星期五,星期六",
        historyCorrupt: "计算历史数据损坏，原数据已保留，请先恢复数据后重试",
        historyUpgradeRequired: "请升级 ZTools 以安全保存计算历史",
        historyChanged: "计算历史已变化，请重新读取后重试",
        uuidUnavailable: "无法生成唯一标识，请重启客户端后重试"
    },
    "en-US": {
        invalidNumber: 'Invalid number format: "{value}"',
        unknownIdentifier: 'Unknown identifier: "{word}"',
        illegalChar: 'Invalid character: "{char}"',
        mismatchedParens: "Mismatched parentheses",
        missingUnaryOperand: "Missing operand after unary minus",
        missingBinaryOperand: "Insufficient operands for operator",
        divideByZero: "Division by zero",
        unimplementedOp: "Unsupported operator: {op}",
        missingFuncArg: "Missing function argument",
        negativeSqrt: "Square root of a negative number is not real",
        unimplementedFunc: "Unsupported function: {fn}",
        incompleteExpr: "Incomplete expression",
        overflowOrNonReal: "Result overflowed or is not a real number",
        belowAbsoluteZero: "Temperature cannot be below absolute zero (0 K / -273.15 °C / -459.67 °F)",
        unitOverflow: "Conversion result exceeds numeric range",
        unitCategoryMismatch: 'Cannot convert between different unit types: "{from}" is {fromCategory}, "{to}" is {toCategory}',
        unitDetails: "Unit conversion ({category}): {from} -> {to}",
        dateOutOfRange: "Date is out of representable range",
        dateNotExist: 'Date does not exist: "{expr}"',
        dateToday: "Today",
        dateDaysLater: "in {days} [[days:day|days]]",
        dateDaysAgo: "{days} [[days:day|days]] ago",
        dateFutureDetails: "{expr} (+{count} {unit})",
        datePastDetails: "{expr} (-{count} {unit})",
        dateForwardDetails: "{desc} (+{count} {unit})",
        dateBackwardDetails: "{desc} (-{count} {unit})",
        weekdays: "Sun,Mon,Tue,Wed,Thu,Fri,Sat",
        historyCorrupt: "Calculation history data is corrupted. Original data is preserved; please recover before retrying.",
        historyUpgradeRequired: "Please upgrade ZTools to safely save calculation history.",
        historyChanged: "Calculation history has changed; please reload and try again.",
        uuidUnavailable: "Unable to generate a unique ID. Please restart ZTools and try again."
    }
};
function resolveEngineLocale(explicitLocale) {
    const globalRecord = globalThis;
    const docLang = typeof document !== "undefined" && typeof document.documentElement?.lang === "string"
        ? document.documentElement.lang
        : undefined;
    const runtimeLocale = typeof getLocale === "function" ? getLocale() : undefined;
    const raw = explicitLocale ||
        (docLang && docLang.trim() ? docLang : undefined) ||
        (typeof globalRecord.__ztoolsLocale === "string" ? globalRecord.__ztoolsLocale : undefined) ||
        runtimeLocale;
    if (typeof raw === "string" && /^zh(?:[-_]|$)/i.test(raw.trim())) {
        return "zh-CN";
    }
    return "en-US";
}
function engineT(key, params, explicitLocale) {
    const locale = resolveEngineLocale(explicitLocale);
    let template = ENGINE_MESSAGES[locale][key];
    if (params) {
        template = template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, token) => Object.prototype.hasOwnProperty.call(params, token) ? String(params[token]) : match);
    }
    if (template.includes("[[")) {
        template = template.replace(/\[\[([A-Za-z0-9_.-]+):([^|\]]+)\|([^\]]+)\]\]/g, (_m, k, one, other) => {
            const v = params?.[k];
            const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/,/g, ""));
            return n === 1 ? one : other;
        });
    }
    return template;
}
/** 单独一个数字（可带正负号、小数、科学计数法）：1e-9、-12.5、.5 */
const PLAIN_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
/** 单独一个整数（可带正负号） */
const PLAIN_INTEGER_RE = /^[+-]?\d+$/;
/** 单独一个带前缀的进制字面量：0xFF、0b1010、0o77 */
const RADIX_LITERAL_RE = /^(0x[0-9a-f]+|0b[01]+|0o[0-7]+)$/;
/** 换算里的数字：可带正负号，最多一个小数点 */
const UNIT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
/**
 * 计算结果的显示格式：
 * - 0 与 -0 统一显示 0；
 * - 普通整数加千分位；
 * - 绝对值小于 1e-6 或不小于 1e21 用科学计数法（15 位有效数字），避免极小数被舍成 0；
 * - 其余小数保留 15 位有效数字（双精度可靠位数，去掉 0.1+0.2 这类浮点尾差）。
 */
export function formatCalculatorNumber(val, explicitLocale) {
    if (val === 0)
        return "0";
    const abs = Math.abs(val);
    if (abs < 1e-6 || abs >= 1e21)
        return String(Number(val.toPrecision(15)));
    const locale = resolveEngineLocale(explicitLocale);
    if (Number.isInteger(val))
        return val.toLocaleString(locale);
    return val.toLocaleString(locale, { maximumSignificantDigits: 15 });
}
/** 按小数位四舍五入，并把 -0 规范成 0 */
function roundTo(val, digits) {
    const rounded = parseFloat(val.toFixed(digits));
    return rounded === 0 ? 0 : rounded;
}
const FUNCTIONS = new Set([
    "sqrt", "cbrt", "sin", "cos", "tan", "asin", "acos", "atan",
    "log", "log10", "log2", "ln", "abs", "round", "floor", "ceil", "exp"
]);
const CONSTANTS = {
    pi: Math.PI,
    e: Math.E
};
function tokenize(expr, locale) {
    const tokens = [];
    let i = 0;
    const s = expr.trim();
    // 隐式乘法：2(3)、2pi、(1+2)(3+4)、3sqrt(4)
    const pushImplicitMultiply = () => {
        const prev = tokens[tokens.length - 1];
        if (prev && (prev.type === "NUMBER" || prev.type === "CONST" || prev.type === "RPAREN")) {
            tokens.push({ type: "OP", value: "*" });
        }
    };
    while (i < s.length) {
        const c = s[i];
        if (/\s/.test(c)) {
            i++;
            continue;
        }
        if (/[0-9.]/.test(c)) {
            pushImplicitMultiply();
            let numStr = "";
            while (i < s.length && /[0-9.]/.test(s[i])) {
                numStr += s[i++];
            }
            // 科学计数法：1e21、2.5E-3
            const sci = s.slice(i).match(/^[eE][+-]?\d+/);
            if (sci) {
                numStr += sci[0];
                i += sci[0].length;
            }
            if ((numStr.match(/\./g) || []).length > 1 || numStr === ".")
                throw new Error(engineT("invalidNumber", { value: numStr }, locale));
            // 数字后的 % ：后面紧跟数字或括号时是取余（10 % 3），否则是百分号（50%）
            if (i < s.length && s[i] === "%" && !/^%\s*[0-9.(a-zA-Z]/.test(s.slice(i))) {
                i++;
                tokens.push({ type: "NUMBER", value: parseFloat(numStr) / 100 });
            }
            else {
                tokens.push({ type: "NUMBER", value: parseFloat(numStr) });
            }
            continue;
        }
        if (c === "*" && s[i + 1] === "*") {
            tokens.push({ type: "OP", value: "^" });
            i += 2;
            continue;
        }
        if (c === "+" || c === "-" || c === "*" || c === "/" || c === "^" || c === "%" || c === "×" || c === "÷") {
            // 出现在开头、左括号或运算符之后的 +/- 是正负号，不是加减
            const prev = tokens[tokens.length - 1];
            const isPrefix = !prev || prev.type === "OP" || prev.type === "NEG" || prev.type === "LPAREN" || prev.type === "FUNC";
            if (isPrefix && (c === "-" || c === "+")) {
                if (c === "-")
                    tokens.push({ type: "NEG", value: "neg" });
                i++;
                continue;
            }
            tokens.push({ type: "OP", value: c === "×" ? "*" : c === "÷" ? "/" : c });
            i++;
            continue;
        }
        if (c === "(") {
            pushImplicitMultiply();
            tokens.push({ type: "LPAREN", value: "(" });
            i++;
            continue;
        }
        if (c === ")") {
            tokens.push({ type: "RPAREN", value: ")" });
            i++;
            continue;
        }
        if (/[a-zA-Z]/.test(c)) {
            let word = "";
            while (i < s.length && /[a-zA-Z0-9]/.test(s[i])) {
                word += s[i++];
            }
            const lower = word.toLowerCase();
            if (FUNCTIONS.has(lower) || CONSTANTS[lower] !== undefined)
                pushImplicitMultiply();
            if (FUNCTIONS.has(lower)) {
                tokens.push({ type: "FUNC", value: lower });
            }
            else if (CONSTANTS[lower] !== undefined) {
                tokens.push({ type: "CONST", value: CONSTANTS[lower] });
            }
            else {
                throw new Error(engineT("unknownIdentifier", { word }, locale));
            }
            continue;
        }
        throw new Error(engineT("illegalChar", { char: c }, locale));
    }
    return tokens;
}
const PRECEDENCE = {
    "+": 1,
    "-": 1,
    "*": 2,
    "/": 2,
    "%": 2,
    neg: 2.5,
    "^": 3
};
function shuntingYard(tokens, locale) {
    const output = [];
    const ops = [];
    for (const token of tokens) {
        if (token.type === "NUMBER" || token.type === "CONST") {
            output.push(token);
        }
        else if (token.type === "FUNC" || token.type === "NEG") {
            // 前缀运算（函数、负号）直接入栈，等右侧操作数就绪后再弹出
            ops.push(token);
        }
        else if (token.type === "OP") {
            const op = token.value;
            while (ops.length > 0 &&
                (ops[ops.length - 1].type === "OP" || ops[ops.length - 1].type === "NEG") &&
                (PRECEDENCE[ops[ops.length - 1].value] > PRECEDENCE[op] ||
                    (PRECEDENCE[ops[ops.length - 1].value] === PRECEDENCE[op] && op !== "^"))) {
                output.push(ops.pop());
            }
            ops.push(token);
        }
        else if (token.type === "LPAREN") {
            ops.push(token);
        }
        else if (token.type === "RPAREN") {
            while (ops.length > 0 && ops[ops.length - 1].type !== "LPAREN") {
                output.push(ops.pop());
            }
            if (ops.length === 0)
                throw new Error(engineT("mismatchedParens", undefined, locale));
            ops.pop(); // pop LPAREN
            if (ops.length > 0 && ops[ops.length - 1].type === "FUNC") {
                output.push(ops.pop());
            }
        }
    }
    while (ops.length > 0) {
        const top = ops.pop();
        if (top.type === "LPAREN" || top.type === "RPAREN") {
            throw new Error(engineT("mismatchedParens", undefined, locale));
        }
        output.push(top);
    }
    return output;
}
function evaluateRpn(rpn, locale) {
    const stack = [];
    for (const token of rpn) {
        if (token.type === "NUMBER") {
            stack.push(token.value);
        }
        else if (token.type === "CONST") {
            stack.push(token.value);
        }
        else if (token.type === "NEG") {
            if (stack.length < 1)
                throw new Error(engineT("missingUnaryOperand", undefined, locale));
            stack.push(-stack.pop());
        }
        else if (token.type === "OP") {
            if (stack.length < 2)
                throw new Error(engineT("missingBinaryOperand", undefined, locale));
            const b = stack.pop();
            const a = stack.pop();
            switch (token.value) {
                case "+":
                    stack.push(a + b);
                    break;
                case "-":
                    stack.push(a - b);
                    break;
                case "*":
                    stack.push(a * b);
                    break;
                case "/":
                    if (b === 0)
                        throw new Error(engineT("divideByZero", undefined, locale));
                    stack.push(a / b);
                    break;
                case "%":
                    if (b === 0)
                        throw new Error(engineT("divideByZero", undefined, locale));
                    stack.push(a % b);
                    break;
                case "^":
                    stack.push(Math.pow(a, b));
                    break;
                default: throw new Error(engineT("unimplementedOp", { op: String(token.value) }, locale));
            }
        }
        else if (token.type === "FUNC") {
            if (stack.length < 1)
                throw new Error(engineT("missingFuncArg", undefined, locale));
            const arg = stack.pop();
            switch (token.value) {
                case "sqrt":
                    if (arg < 0)
                        throw new Error(engineT("negativeSqrt", undefined, locale));
                    stack.push(Math.sqrt(arg));
                    break;
                case "cbrt":
                    stack.push(Math.cbrt(arg));
                    break;
                case "sin":
                    stack.push(Math.sin(arg));
                    break;
                case "cos":
                    stack.push(Math.cos(arg));
                    break;
                case "tan":
                    stack.push(Math.tan(arg));
                    break;
                case "asin":
                    stack.push(Math.asin(arg));
                    break;
                case "acos":
                    stack.push(Math.acos(arg));
                    break;
                case "atan":
                    stack.push(Math.atan(arg));
                    break;
                case "log":
                case "log10":
                    stack.push(Math.log10(arg));
                    break;
                case "log2":
                    stack.push(Math.log2(arg));
                    break;
                case "ln":
                    stack.push(Math.log(arg));
                    break;
                case "abs":
                    stack.push(Math.abs(arg));
                    break;
                case "round":
                    stack.push(Math.round(arg));
                    break;
                case "floor":
                    stack.push(Math.floor(arg));
                    break;
                case "ceil":
                    stack.push(Math.ceil(arg));
                    break;
                case "exp":
                    stack.push(Math.exp(arg));
                    break;
                default: throw new Error(engineT("unimplementedFunc", { fn: String(token.value) }, locale));
            }
        }
    }
    if (stack.length !== 1)
        throw new Error(engineT("incompleteExpr", undefined, locale));
    const result = stack[0];
    if (!Number.isFinite(result))
        throw new Error(engineT("overflowOrNonReal", undefined, locale));
    return result;
}
export function evaluateMathExpression(input, options = {}) {
    if (!input || typeof input !== "string") {
        return { isCalculation: false, expression: "", answer: null, formattedAnswer: "" };
    }
    const trimmed = input.trim();
    const hasMathSignal = /[+\-*/%^()×÷]/.test(trimmed) || /^\d[\d.]*\s*pi$/i.test(trimmed) ||
        PLAIN_NUMBER_RE.test(trimmed) ||
        /^(sqrt|cbrt|sin|cos|tan|asin|acos|atan|log|log10|log2|ln|abs|round|floor|ceil|exp|pi|e)\b/i.test(trimmed);
    if (!hasMathSignal) {
        return { isCalculation: false, expression: trimmed, answer: null, formattedAnswer: "" };
    }
    try {
        const tokens = tokenize(trimmed, options.locale);
        if (tokens.length === 0) {
            return { isCalculation: false, expression: trimmed, answer: null, formattedAnswer: "" };
        }
        const rpn = shuntingYard(tokens, options.locale);
        const raw = evaluateRpn(rpn, options.locale);
        const val = raw === 0 ? 0 : raw; // -0 规范成 0
        return {
            isCalculation: true,
            expression: trimmed,
            answer: val,
            // 单独一个整数（如进制换算的十进制结果填回）按 BigInt 原样显示：超过 2^53 的整数用 Number 会丢精度
            formattedAnswer: PLAIN_INTEGER_RE.test(trimmed)
                ? BigInt(trimmed).toLocaleString(resolveEngineLocale(options.locale))
                : formatCalculatorNumber(val, options.locale)
        };
    }
    catch (err) {
        return {
            isCalculation: true,
            expression: trimmed,
            answer: null,
            formattedAnswer: "",
            error: err instanceof Error ? err.message : String(err)
        };
    }
}
/** 绝对零度（摄氏度） */
const ABSOLUTE_ZERO_CELSIUS = -273.15;
export const UNIT_CATEGORIES = [
    {
        id: "length",
        defaultFrom: "meter",
        units: [
            { id: "millimeter", symbol: "mm", system: "metric", factor: 0.001, names: { "zh-CN": "毫米", "en-US": "Millimeter" }, aliases: { "zh-CN": ["毫米"], "en-US": ["mm", "millimeter", "millimeters", "millimetre", "millimetres"] } },
            { id: "centimeter", symbol: "cm", system: "metric", factor: 0.01, names: { "zh-CN": "厘米", "en-US": "Centimeter" }, aliases: { "zh-CN": ["厘米"], "en-US": ["cm", "centimeter", "centimeters", "centimetre", "centimetres"] } },
            { id: "meter", symbol: "m", system: "metric", factor: 1, names: { "zh-CN": "米", "en-US": "Meter" }, aliases: { "zh-CN": ["米", "公尺"], "en-US": ["m", "meter", "meters", "metre", "metres"] } },
            { id: "kilometer", symbol: "km", system: "metric", factor: 1000, names: { "zh-CN": "千米", "en-US": "Kilometer" }, aliases: { "zh-CN": ["千米", "公里"], "en-US": ["km", "kilometer", "kilometers", "kilometre", "kilometres"] } },
            { id: "inch", symbol: "in", system: "us-imperial", factor: 0.0254, names: { "zh-CN": "英寸", "en-US": "Inch" }, aliases: { "zh-CN": ["英寸", "吋"], "en-US": ["in", "inch", "inches"] } },
            { id: "foot", symbol: "ft", system: "us-imperial", factor: 0.3048, names: { "zh-CN": "英尺", "en-US": "Foot" }, aliases: { "zh-CN": ["英尺", "呎"], "en-US": ["ft", "foot", "feet"] } },
            { id: "yard", symbol: "yd", system: "us-imperial", factor: 0.9144, names: { "zh-CN": "码", "en-US": "Yard" }, aliases: { "zh-CN": ["码"], "en-US": ["yd", "yard", "yards"] } },
            { id: "mile", symbol: "mi", system: "us-imperial", factor: 1609.344, names: { "zh-CN": "英里", "en-US": "Mile" }, aliases: { "zh-CN": ["英里"], "en-US": ["mi", "mile", "miles"] } },
            { id: "nautical-mile", symbol: "nmi", system: "other", factor: 1852, names: { "zh-CN": "海里", "en-US": "Nautical mile" }, aliases: { "zh-CN": ["海里"], "en-US": ["nmi", "nauticalmile", "nauticalmiles"] } }
        ]
    },
    {
        id: "mass",
        defaultFrom: "kilogram",
        units: [
            { id: "milligram", symbol: "mg", system: "metric", factor: 0.000001, names: { "zh-CN": "毫克", "en-US": "Milligram" }, aliases: { "zh-CN": ["毫克"], "en-US": ["mg", "milligram", "milligrams"] } },
            { id: "gram", symbol: "g", system: "metric", factor: 0.001, names: { "zh-CN": "克", "en-US": "Gram" }, aliases: { "zh-CN": ["克"], "en-US": ["g", "gram", "grams"] } },
            { id: "kilogram", symbol: "kg", system: "metric", factor: 1, names: { "zh-CN": "千克", "en-US": "Kilogram" }, aliases: { "zh-CN": ["千克", "公斤"], "en-US": ["kg", "kilogram", "kilograms", "kilo", "kilos"] } },
            { id: "tonne", symbol: "t", system: "metric", factor: 1000, names: { "zh-CN": "吨", "en-US": "Tonne" }, aliases: { "zh-CN": ["吨", "公吨"], "en-US": ["t", "tonne", "tonnes"] } },
            { id: "ounce", symbol: "oz", system: "us-imperial", factor: 0.028349523125, names: { "zh-CN": "盎司", "en-US": "Ounce" }, aliases: { "zh-CN": ["盎司"], "en-US": ["oz", "ounce", "ounces"] } },
            { id: "pound", symbol: "lb", system: "us-imperial", factor: 0.45359237, names: { "zh-CN": "磅", "en-US": "Pound" }, aliases: { "zh-CN": ["磅"], "en-US": ["lb", "lbs", "pound", "pounds"] } },
            { id: "jin", symbol: { "zh-CN": "斤", "en-US": "jin" }, system: "chinese", factor: 0.5, names: { "zh-CN": "斤", "en-US": "Jin (catty)" }, aliases: { "zh-CN": ["斤", "市斤"], "en-US": ["jin", "catty"] } },
            { id: "liang", symbol: { "zh-CN": "两", "en-US": "liang" }, system: "chinese", factor: 0.05, names: { "zh-CN": "两", "en-US": "Liang (tael)" }, aliases: { "zh-CN": ["两"], "en-US": ["liang", "tael"] } }
        ]
    },
    {
        id: "area",
        defaultFrom: "square-meter",
        units: [
            { id: "square-millimeter", symbol: "mm²", system: "metric", factor: 0.000001, names: { "zh-CN": "平方毫米", "en-US": "Square millimeter" }, aliases: { "zh-CN": ["平方毫米"], "en-US": ["mm2", "mm²", "sqmm"] } },
            { id: "square-centimeter", symbol: "cm²", system: "metric", factor: 0.0001, names: { "zh-CN": "平方厘米", "en-US": "Square centimeter" }, aliases: { "zh-CN": ["平方厘米"], "en-US": ["cm2", "cm²", "sqcm"] } },
            { id: "square-meter", symbol: "m²", system: "metric", factor: 1, names: { "zh-CN": "平方米", "en-US": "Square meter" }, aliases: { "zh-CN": ["平方米", "平米"], "en-US": ["m2", "m²", "sqm"] } },
            { id: "square-kilometer", symbol: "km²", system: "metric", factor: 1000000, names: { "zh-CN": "平方千米", "en-US": "Square kilometer" }, aliases: { "zh-CN": ["平方千米", "平方公里"], "en-US": ["km2", "km²", "sqkm"] } },
            { id: "hectare", symbol: "ha", system: "metric", factor: 10000, names: { "zh-CN": "公顷", "en-US": "Hectare" }, aliases: { "zh-CN": ["公顷"], "en-US": ["ha", "hectare", "hectares"] } },
            { id: "mu", symbol: { "zh-CN": "亩", "en-US": "mu" }, system: "chinese", factor: 10000 / 15, names: { "zh-CN": "亩", "en-US": "Mu" }, aliases: { "zh-CN": ["亩", "市亩"], "en-US": ["mu"] } },
            { id: "square-inch", symbol: "in²", system: "us-imperial", factor: 0.00064516, names: { "zh-CN": "平方英寸", "en-US": "Square inch" }, aliases: { "zh-CN": ["平方英寸"], "en-US": ["in2", "in²", "sqin"] } },
            { id: "square-foot", symbol: "ft²", system: "us-imperial", factor: 0.09290304, names: { "zh-CN": "平方英尺", "en-US": "Square foot" }, aliases: { "zh-CN": ["平方英尺"], "en-US": ["ft2", "ft²", "sqft"] } },
            { id: "square-yard", symbol: "yd²", system: "us-imperial", factor: 0.83612736, names: { "zh-CN": "平方码", "en-US": "Square yard" }, aliases: { "zh-CN": ["平方码"], "en-US": ["yd2", "yd²", "sqyd"] } },
            { id: "square-mile", symbol: "mi²", system: "us-imperial", factor: 2589988.110336, names: { "zh-CN": "平方英里", "en-US": "Square mile" }, aliases: { "zh-CN": ["平方英里"], "en-US": ["mi2", "mi²", "sqmi"] } },
            { id: "acre", symbol: "ac", system: "us-imperial", factor: 4046.8564224, names: { "zh-CN": "英亩", "en-US": "Acre" }, aliases: { "zh-CN": ["英亩"], "en-US": ["ac", "acre", "acres"] } }
        ]
    },
    {
        id: "volume",
        defaultFrom: "liter",
        units: [
            { id: "milliliter", symbol: "mL", system: "metric", factor: 0.001, names: { "zh-CN": "毫升", "en-US": "Milliliter" }, aliases: { "zh-CN": ["毫升"], "en-US": ["ml", "milliliter", "milliliters", "millilitre", "millilitres"] } },
            { id: "liter", symbol: "L", system: "metric", factor: 1, names: { "zh-CN": "升", "en-US": "Liter" }, aliases: { "zh-CN": ["升", "公升"], "en-US": ["l", "liter", "liters", "litre", "litres"] } },
            { id: "cubic-centimeter", symbol: "cm³", system: "metric", factor: 0.001, names: { "zh-CN": "立方厘米", "en-US": "Cubic centimeter" }, aliases: { "zh-CN": ["立方厘米"], "en-US": ["cm3", "cm³", "cc"] } },
            { id: "cubic-meter", symbol: "m³", system: "metric", factor: 1000, names: { "zh-CN": "立方米", "en-US": "Cubic meter" }, aliases: { "zh-CN": ["立方米", "方"], "en-US": ["m3", "m³"] } },
            { id: "teaspoon", symbol: "tsp", system: "us", factor: 0.00492892159375, names: { "zh-CN": "茶匙 (美制)", "en-US": "Teaspoon (US)" }, aliases: { "zh-CN": ["茶匙"], "en-US": ["tsp", "teaspoon", "teaspoons"] } },
            { id: "tablespoon", symbol: "tbsp", system: "us", factor: 0.01478676478125, names: { "zh-CN": "汤匙 (美制)", "en-US": "Tablespoon (US)" }, aliases: { "zh-CN": ["汤匙"], "en-US": ["tbsp", "tablespoon", "tablespoons"] } },
            { id: "fluid-ounce", symbol: "fl oz", system: "us", factor: 0.0295735295625, names: { "zh-CN": "液体盎司 (美制)", "en-US": "Fluid ounce (US)" }, aliases: { "zh-CN": ["液体盎司"], "en-US": ["floz", "fluidounce", "fluidounces"] } },
            { id: "cup", symbol: "cup", system: "us", factor: 0.2365882365, names: { "zh-CN": "杯 (美制)", "en-US": "Cup (US)" }, aliases: { "zh-CN": ["杯"], "en-US": ["cup", "cups"] } },
            { id: "us-pint", symbol: "pt", system: "us", factor: 0.473176473, names: { "zh-CN": "品脱 (美制)", "en-US": "Pint (US)" }, aliases: { "zh-CN": ["品脱"], "en-US": ["pt", "pint", "pints"] } },
            { id: "us-quart", symbol: "qt", system: "us", factor: 0.946352946, names: { "zh-CN": "夸脱 (美制)", "en-US": "Quart (US)" }, aliases: { "zh-CN": ["夸脱"], "en-US": ["qt", "quart", "quarts"] } },
            { id: "gallon", symbol: "gal", system: "us", factor: 3.785411784, names: { "zh-CN": "加仑 (美制)", "en-US": "Gallon (US)" }, aliases: { "zh-CN": ["加仑", "美制加仑"], "en-US": ["gal", "gallon", "gallons"] } },
            { id: "imperial-gallon", symbol: { "zh-CN": "gal (英)", "en-US": "gal (UK)" }, system: "imperial", factor: 4.54609, names: { "zh-CN": "加仑 (英制)", "en-US": "Gallon (imperial)" }, aliases: { "zh-CN": ["英制加仑"], "en-US": ["impgal", "ukgal"] } }
        ]
    },
    {
        id: "speed",
        defaultFrom: "kilometer-per-hour",
        units: [
            { id: "meter-per-second", symbol: "m/s", factor: 1, names: { "zh-CN": "米/秒", "en-US": "Meter per second" }, aliases: { "zh-CN": ["米每秒", "米/秒"], "en-US": ["m/s", "mps"] } },
            { id: "kilometer-per-hour", symbol: "km/h", factor: 1 / 3.6, names: { "zh-CN": "千米/时", "en-US": "Kilometer per hour" }, aliases: { "zh-CN": ["千米每小时", "公里每小时", "千米/时", "公里/时", "公里/小时"], "en-US": ["km/h", "kmh", "kph"] } },
            { id: "mile-per-hour", symbol: "mph", factor: 0.44704, names: { "zh-CN": "英里/时", "en-US": "Mile per hour" }, aliases: { "zh-CN": ["英里每小时", "英里/时"], "en-US": ["mph", "mi/h"] } },
            { id: "foot-per-second", symbol: "ft/s", factor: 0.3048, names: { "zh-CN": "英尺/秒", "en-US": "Foot per second" }, aliases: { "zh-CN": ["英尺每秒", "英尺/秒"], "en-US": ["ft/s", "fps"] } },
            { id: "knot", symbol: "kn", factor: 1852 / 3600, names: { "zh-CN": "节 (海里/时)", "en-US": "Knot (nmi/h)" }, aliases: { "zh-CN": ["节"], "en-US": ["kn", "kt", "knot", "knots"] } },
            { id: "mach", symbol: "Mach", factor: 340.29, names: { "zh-CN": "马赫 (标准大气)", "en-US": "Mach (standard atmosphere)" }, aliases: { "zh-CN": ["马赫"], "en-US": ["mach"] } }
        ]
    },
    {
        id: "angle",
        defaultFrom: "degree",
        units: [
            { id: "degree", symbol: "°", factor: Math.PI / 180, names: { "zh-CN": "度", "en-US": "Degree" }, aliases: { "zh-CN": ["度"], "en-US": ["°", "deg", "degree", "degrees"] } },
            { id: "circle", symbol: { "zh-CN": "圈", "en-US": "turn" }, factor: Math.PI * 2, names: { "zh-CN": "整圆", "en-US": "Full turn" }, aliases: { "zh-CN": ["圈", "周", "整圆"], "en-US": ["turn", "turns", "circle", "rev"] } },
            { id: "right-angle", symbol: { "zh-CN": "直角", "en-US": "∟" }, factor: Math.PI / 2, names: { "zh-CN": "直角", "en-US": "Right angle" }, aliases: { "zh-CN": ["直角"], "en-US": ["rightangle"] } },
            { id: "gradian", symbol: "gon", factor: Math.PI / 200, names: { "zh-CN": "百分度", "en-US": "Gradian" }, aliases: { "zh-CN": ["百分度"], "en-US": ["gon", "grad", "gradian", "gradians"] } },
            { id: "arcminute", symbol: "′", factor: Math.PI / 10800, names: { "zh-CN": "角分", "en-US": "Arcminute" }, aliases: { "zh-CN": ["角分"], "en-US": ["′", "arcmin", "arcminute", "arcminutes"] } },
            { id: "arcsecond", symbol: "″", factor: Math.PI / 648000, names: { "zh-CN": "角秒", "en-US": "Arcsecond" }, aliases: { "zh-CN": ["角秒"], "en-US": ["″", "arcsec", "arcsecond", "arcseconds"] } },
            { id: "radian", symbol: "rad", factor: 1, names: { "zh-CN": "弧度", "en-US": "Radian" }, aliases: { "zh-CN": ["弧度"], "en-US": ["rad", "radian", "radians"] } },
            { id: "milliradian", symbol: "mrad", factor: 0.001, names: { "zh-CN": "毫弧度", "en-US": "Milliradian" }, aliases: { "zh-CN": ["毫弧度"], "en-US": ["mrad", "milliradian", "milliradians"] } }
        ]
    },
    {
        // 内联输入的 kb/mb/gb/tb/pb 沿用 Windows 习惯按 1024 进制换算；十进制单位用全称（kilobyte 等）
        id: "digital",
        defaultFrom: "mebibyte",
        units: [
            { id: "bit", symbol: "bit", factor: 0.125, names: { "zh-CN": "比特", "en-US": "Bit" }, aliases: { "zh-CN": ["比特"], "en-US": ["bit", "bits"] } },
            { id: "byte", symbol: "B", factor: 1, names: { "zh-CN": "字节", "en-US": "Byte" }, aliases: { "zh-CN": ["字节"], "en-US": ["b", "byte", "bytes"] } },
            { id: "kilobyte", symbol: "KB", factor: 1e3, names: { "zh-CN": "千字节 (十进制 1000)", "en-US": "Kilobyte (decimal, 1000)" }, aliases: { "zh-CN": [], "en-US": ["kilobyte", "kilobytes"] } },
            { id: "megabyte", symbol: "MB", factor: 1e6, names: { "zh-CN": "兆字节 (十进制 1000)", "en-US": "Megabyte (decimal, 1000)" }, aliases: { "zh-CN": [], "en-US": ["megabyte", "megabytes"] } },
            { id: "gigabyte", symbol: "GB", factor: 1e9, names: { "zh-CN": "吉字节 (十进制 1000)", "en-US": "Gigabyte (decimal, 1000)" }, aliases: { "zh-CN": [], "en-US": ["gigabyte", "gigabytes"] } },
            { id: "terabyte", symbol: "TB", factor: 1e12, names: { "zh-CN": "太字节 (十进制 1000)", "en-US": "Terabyte (decimal, 1000)" }, aliases: { "zh-CN": [], "en-US": ["terabyte", "terabytes"] } },
            { id: "petabyte", symbol: "PB", factor: 1e15, names: { "zh-CN": "拍字节 (十进制 1000)", "en-US": "Petabyte (decimal, 1000)" }, aliases: { "zh-CN": [], "en-US": ["petabyte", "petabytes"] } },
            { id: "kibibyte", symbol: "KiB", factor: 1024, names: { "zh-CN": "千字节 (二进制 1024，即 Windows 的 KB)", "en-US": "Kibibyte (binary 1024, Windows \"KB\")" }, aliases: { "zh-CN": [], "en-US": ["kb", "kib", "kibibyte", "kibibytes"] } },
            { id: "mebibyte", symbol: "MiB", factor: 1024 ** 2, names: { "zh-CN": "兆字节 (二进制 1024，即 Windows 的 MB)", "en-US": "Mebibyte (binary 1024, Windows \"MB\")" }, aliases: { "zh-CN": [], "en-US": ["mb", "mib", "mebibyte", "mebibytes"] } },
            { id: "gibibyte", symbol: "GiB", factor: 1024 ** 3, names: { "zh-CN": "吉字节 (二进制 1024，即 Windows 的 GB)", "en-US": "Gibibyte (binary 1024, Windows \"GB\")" }, aliases: { "zh-CN": [], "en-US": ["gb", "gib", "gibibyte", "gibibytes"] } },
            { id: "tebibyte", symbol: "TiB", factor: 1024 ** 4, names: { "zh-CN": "太字节 (二进制 1024，即 Windows 的 TB)", "en-US": "Tebibyte (binary 1024, Windows \"TB\")" }, aliases: { "zh-CN": [], "en-US": ["tb", "tib", "tebibyte", "tebibytes"] } },
            { id: "pebibyte", symbol: "PiB", factor: 1024 ** 5, names: { "zh-CN": "拍字节 (二进制 1024，即 Windows 的 PB)", "en-US": "Pebibyte (binary 1024, Windows \"PB\")" }, aliases: { "zh-CN": [], "en-US": ["pb", "pib", "pebibyte", "pebibytes"] } }
        ]
    },
    {
        id: "energy",
        defaultFrom: "joule",
        units: [
            { id: "joule", symbol: "J", factor: 1, names: { "zh-CN": "焦耳", "en-US": "Joule" }, aliases: { "zh-CN": ["焦耳", "焦"], "en-US": ["j", "joule", "joules"] } },
            { id: "kilojoule", symbol: "kJ", factor: 1000, names: { "zh-CN": "千焦", "en-US": "Kilojoule" }, aliases: { "zh-CN": ["千焦", "千焦耳"], "en-US": ["kj", "kilojoule", "kilojoules"] } },
            { id: "megajoule", symbol: "MJ", factor: 1000000, names: { "zh-CN": "兆焦", "en-US": "Megajoule" }, aliases: { "zh-CN": ["兆焦", "兆焦耳"], "en-US": ["mj", "megajoule", "megajoules"] } },
            { id: "watt-hour", symbol: "W·h", factor: 3600, names: { "zh-CN": "瓦时", "en-US": "Watt-hour" }, aliases: { "zh-CN": ["瓦时"], "en-US": ["wh", "w·h", "watthour", "watthours"] } },
            { id: "kilowatt-hour", symbol: "kW·h", factor: 3600000, names: { "zh-CN": "千瓦时 (度)", "en-US": "Kilowatt-hour" }, aliases: { "zh-CN": ["千瓦时", "度电"], "en-US": ["kwh", "kw·h", "kilowatthour", "kilowatthours"] } },
            { id: "calorie", symbol: "cal", factor: 4.1868, names: { "zh-CN": "卡路里", "en-US": "Calorie" }, aliases: { "zh-CN": ["卡路里", "卡"], "en-US": ["cal", "calorie", "calories"] } },
            { id: "kilocalorie", symbol: "kcal", factor: 4186.8, names: { "zh-CN": "千卡 (大卡)", "en-US": "Kilocalorie" }, aliases: { "zh-CN": ["千卡", "大卡"], "en-US": ["kcal", "kilocalorie", "kilocalories"] } },
            { id: "british-thermal-unit", symbol: "BTU", factor: 1055.05585262, names: { "zh-CN": "英热单位", "en-US": "British thermal unit" }, aliases: { "zh-CN": ["英热单位"], "en-US": ["btu"] } },
            { id: "foot-pound-force", symbol: "ft·lbf", factor: 1.3558179483314, names: { "zh-CN": "英尺磅", "en-US": "Foot-pound force" }, aliases: { "zh-CN": ["英尺磅"], "en-US": ["ft·lbf", "ftlbf", "ftlb"] } }
        ]
    },
    {
        id: "temp",
        defaultFrom: "celsius",
        units: [
            { id: "celsius", symbol: "°C", toBase: (v) => v, fromBase: (v) => v, names: { "zh-CN": "摄氏度", "en-US": "Celsius" }, aliases: { "zh-CN": ["摄氏度"], "en-US": ["c", "°c", "celsius"] } },
            { id: "fahrenheit", symbol: "°F", toBase: (v) => (v - 32) * (5 / 9), fromBase: (v) => v * (9 / 5) + 32, names: { "zh-CN": "华氏度", "en-US": "Fahrenheit" }, aliases: { "zh-CN": ["华氏度"], "en-US": ["f", "°f", "fahrenheit"] } },
            { id: "kelvin", symbol: "K", toBase: (v) => v + ABSOLUTE_ZERO_CELSIUS, fromBase: (v) => v - ABSOLUTE_ZERO_CELSIUS, names: { "zh-CN": "开尔文", "en-US": "Kelvin" }, aliases: { "zh-CN": ["开尔文", "开"], "en-US": ["k", "kelvin"] } },
            { id: "rankine", symbol: "°R", toBase: (v) => (v - 491.67) * (5 / 9), fromBase: (v) => (v - ABSOLUTE_ZERO_CELSIUS) * (9 / 5), names: { "zh-CN": "兰氏度", "en-US": "Rankine" }, aliases: { "zh-CN": ["兰氏度"], "en-US": ["r", "°r", "rankine"] } }
        ]
    }
];
/** 别名 → 单位索引；同一别名只登记第一次出现的单位（测试保证别名不重复） */
const UNIT_ALIAS_INDEX = (() => {
    const index = new Map();
    for (const category of UNIT_CATEGORIES) {
        for (const unit of category.units) {
            for (const alias of [...unit.aliases["zh-CN"], ...unit.aliases["en-US"]]) {
                if (!index.has(alias))
                    index.set(alias, { category, unit });
            }
        }
    }
    return index;
})();
export function findUnitCategory(categoryId) {
    return UNIT_CATEGORIES.find((category) => category.id === categoryId);
}
/** 按别名查找单位（不区分大小写）；不认识时返回 null */
export function resolveUnitAlias(token) {
    if (typeof token !== "string")
        return null;
    return UNIT_ALIAS_INDEX.get(token.trim().toLowerCase()) ?? null;
}
function pickUnitText(text, explicitLocale) {
    return typeof text === "string" ? text : text[resolveEngineLocale(explicitLocale)];
}
export function getUnitName(unit, explicitLocale) {
    return pickUnitText(unit.names, explicitLocale);
}
export function getUnitSymbol(unit, explicitLocale) {
    return pickUnitText(unit.symbol, explicitLocale);
}
/**
 * 同一分类内的单位换算：
 * - 线性单位按倍数换算，结果溢出或非零输入被舍成 0（下溢）都视为超出范围；
 * - 温度经摄氏度中转，低于绝对零度（留 1e-9 容差避免浮点误报）时拒绝换算。
 */
export function convertUnitValue(value, categoryId, fromUnitId, toUnitId) {
    if (!Number.isFinite(value))
        return { ok: false, reason: "invalid" };
    const category = findUnitCategory(categoryId);
    const fromUnit = category?.units.find((unit) => unit.id === fromUnitId);
    const toUnit = category?.units.find((unit) => unit.id === toUnitId);
    if (!fromUnit || !toUnit)
        return { ok: false, reason: "invalid" };
    if (fromUnit.toBase || toUnit.fromBase) {
        const baseValue = fromUnit.toBase ? fromUnit.toBase(value) : value * (fromUnit.factor ?? Number.NaN);
        if (!Number.isFinite(baseValue))
            return { ok: false, reason: "overflow" };
        if (categoryId === "temp" && baseValue < ABSOLUTE_ZERO_CELSIUS - 1e-9) {
            return { ok: false, reason: "belowAbsoluteZero" };
        }
        const result = toUnit.fromBase ? toUnit.fromBase(baseValue) : baseValue / (toUnit.factor ?? Number.NaN);
        return Number.isFinite(result) ? { ok: true, value: result } : { ok: false, reason: "overflow" };
    }
    const fromFactor = fromUnit.factor ?? Number.NaN;
    const toFactor = toUnit.factor ?? Number.NaN;
    if (!(fromFactor > 0) || !(toFactor > 0))
        return { ok: false, reason: "invalid" };
    const result = fromUnitId === toUnitId ? value : value * (fromFactor / toFactor);
    if (!Number.isFinite(result) || (value !== 0 && result === 0))
        return { ok: false, reason: "overflow" };
    return { ok: true, value: result };
}
/** 小数位数限定在 0~12 位，非法值回落到 4 位 */
export function normalizeUnitPrecision(precision) {
    if (!Number.isFinite(precision))
        return 4;
    return Math.min(12, Math.max(0, Math.round(precision)));
}
/** 单位看板的数值格式：按小数位四舍五入；极小值会被舍成 0 时改用科学计数法，不显示误导性的 0 */
export function formatUnitValue(value, precision = 4) {
    if (!Number.isFinite(value))
        return "";
    const digits = normalizeUnitPrecision(precision);
    const rounded = Number(value.toFixed(digits));
    if (rounded === 0 && value !== 0 && digits > 0)
        return String(Number(value.toExponential(digits)));
    return Object.is(rounded, -0) ? "0" : String(rounded);
}
/** 换算结果：保留 4 位小数，极小值改为 6 位有效数字（避免 1 mm to km 显示为 0） */
function roundUnitResult(value) {
    const rounded = roundTo(value, 4);
    if (rounded === 0 && value !== 0)
        return Number(value.toPrecision(6));
    return rounded;
}
/** 结果后缀：温度用规范符号；存储单位缩写转成大写（kib → KiB）；其余沿用用户输入的单位写法 */
function unitResultLabel(categoryId, token, unit, locale) {
    if (categoryId === "temp")
        return getUnitSymbol(unit, locale);
    if (categoryId === "digital") {
        return /^[kmgtp]?i?b$/.test(token) ? token.toUpperCase().replace("IB", "iB") : getUnitSymbol(unit, locale);
    }
    return token;
}
/** 内联换算：数字可带科学计数法；单位允许中文、°、²、³、/、·；连接词支持 to / in / = / 转 / 换成 / 等于多少等（长的写在前面） */
const GENERAL_UNIT_RE = /^([+-]?[\d.]+(?:e[+-]?\d+)?)\s*([a-z\u4e00-\u9fa5°′″][a-z0-9\u4e00-\u9fa5°′″²³/·]*?)\s*(?:to|in|as|=|->|→|转换成|转换为|转成|转为|换算成|换算为|换成|等于多少|合多少|是多少|转)\s*([a-z\u4e00-\u9fa5°′″][a-z0-9\u4e00-\u9fa5°′″²³/·]*)$/;
/** 度量衡换算里的数字：可带正负号、最多一个小数点与科学计数法 */
const GENERAL_UNIT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/;
export function convertUnits(input, options = {}) {
    if (!input || typeof input !== "string")
        return null;
    const s = input.trim().toLowerCase();
    const remBase = options.remBase || 16;
    const locale = options.locale;
    // 1. px <-> rem（数字先按宽松模式匹配，再严格校验，格式不对时给出明确错误而不是静默取前半段）
    const cssMatch = s.match(/^([+-]?[\d.]+)\s*(px|rem)\s*(?:to|in|=)\s*(px|rem)$/);
    if (cssMatch) {
        const from = cssMatch[2];
        const to = cssMatch[3];
        const val = parseUnitNumber(cssMatch[1]);
        if (val === null)
            return unitError(input, cssMatch[1], from, to, "css", locale);
        if (from === to) {
            return {
                isConversion: true,
                expression: input.trim(),
                value: val,
                formattedAnswer: `${val} ${to}`,
                fromUnit: from,
                toUnit: to,
                category: "css"
            };
        }
        // value 与显示一致（舍入后的值），填回输入框后得到的就是界面上看到的数
        const resVal = from === "px" ? roundTo(val / remBase, 4) : roundTo(val * remBase, 2);
        if (!Number.isFinite(resVal))
            return unitOverflow(input, from, to, "css", locale);
        return {
            isConversion: true,
            expression: input.trim(),
            value: resVal,
            formattedAnswer: `${resVal} ${to}`,
            fromUnit: from,
            toUnit: to,
            category: "css"
        };
    }
    // 2. Radix: 0xFF to dec, 255 to hex, 255 to bin, 0b1010 to dec, 0o77 to dec
    // 单独一个带前缀的进制字面量（0xFF、0b11111111）按「转十进制」处理：进制结果填回输入框后仍有结果行
    const literalMatch = s.match(RADIX_LITERAL_RE);
    if (literalMatch) {
        const num = BigInt(literalMatch[1]);
        return {
            isConversion: true,
            expression: input.trim(),
            value: Number(num),
            formattedAnswer: num.toString(10),
            fromUnit: "radix",
            toUnit: "dec",
            category: "radix"
        };
    }
    const radixMatch = s.match(/^(0x[0-9a-f]+|0b[01]+|0o[0-7]+|\d+)\s*(?:to|in|=)\s*(dec|hex|bin|oct)$/);
    if (radixMatch) {
        const rawVal = radixMatch[1];
        const targetRadix = radixMatch[2];
        // 用 BigInt 换算：超过 2^53 的整数用 Number 会丢精度（0xFFFFFFFFFFFFFFFF 会变成 18446744073709552000）
        // BigInt 原生识别 0x / 0b / 0o 前缀，正则已保证各进制只含合法数字
        let num;
        try {
            num = BigInt(rawVal);
        }
        catch {
            return null;
        }
        let ans = "";
        switch (targetRadix) {
            case "dec":
                ans = num.toString(10);
                break;
            case "hex":
                ans = "0x" + num.toString(16).toUpperCase();
                break;
            case "bin":
                ans = "0b" + num.toString(2);
                break;
            case "oct":
                ans = "0o" + num.toString(8);
                break;
        }
        return {
            isConversion: true,
            expression: input.trim(),
            value: Number(num),
            formattedAnswer: ans,
            fromUnit: "radix",
            toUnit: targetRadix,
            category: "radix"
        };
    }
    // 3. 度量衡单位：「<数字> <单位> to/in/=/转 <单位>」，单位与别名来自统一注册表
    const unitMatch = s.match(GENERAL_UNIT_RE);
    if (unitMatch) {
        const from = unitMatch[2];
        const to = unitMatch[3];
        const fromRef = resolveUnitAlias(from);
        const toRef = resolveUnitAlias(to);
        // 不认识的单位（如货币代码）不当作换算，交给后面的日期 / 汇率 / 算式判断
        if (!fromRef || !toRef)
            return null;
        const categoryId = fromRef.category.id;
        if (categoryId !== toRef.category.id) {
            return {
                isConversion: true,
                expression: input.trim(),
                value: NaN,
                formattedAnswer: "",
                fromUnit: from,
                toUnit: to,
                category: categoryId,
                error: engineT("unitCategoryMismatch", { from, to, fromCategory: categoryId.toUpperCase(), toCategory: toRef.category.id.toUpperCase() }, locale)
            };
        }
        const val = parseGeneralUnitNumber(unitMatch[1]);
        if (val === null)
            return unitError(input, unitMatch[1], from, to, categoryId, locale);
        const converted = convertUnitValue(val, categoryId, fromRef.unit.id, toRef.unit.id);
        if (!converted.ok) {
            if (converted.reason === "belowAbsoluteZero") {
                return {
                    isConversion: true,
                    expression: input.trim(),
                    value: NaN,
                    formattedAnswer: "",
                    fromUnit: from,
                    toUnit: to,
                    category: categoryId,
                    error: engineT("belowAbsoluteZero", undefined, locale)
                };
            }
            return unitOverflow(input, from, to, categoryId, locale);
        }
        // 温度保留 2 位小数（舍入后的 -0 规范成 0）；其余保留 4 位，极小值保留 6 位有效数字
        const rounded = categoryId === "temp" ? roundTo(converted.value, 2) : roundUnitResult(converted.value);
        if (!Number.isFinite(rounded))
            return unitOverflow(input, from, to, categoryId, locale);
        return {
            isConversion: true,
            expression: input.trim(),
            value: rounded,
            formattedAnswer: `${rounded} ${unitResultLabel(categoryId, to, toRef.unit, locale)}`,
            fromUnit: from,
            toUnit: to,
            category: categoryId,
            unitSource: { categoryId, unitId: fromRef.unit.id, value: val }
        };
    }
    return null;
}
/** 严格解析换算数字：格式不对（1.5.5、.、1..2）或不是有限数时返回 null */
function parseUnitNumber(raw) {
    if (!UNIT_NUMBER_RE.test(raw))
        return null;
    const val = Number(raw);
    return Number.isFinite(val) ? val : null;
}
/** 度量衡换算的数字：在 parseUnitNumber 基础上允许科学计数法（1e4 m to km） */
function parseGeneralUnitNumber(raw) {
    if (!GENERAL_UNIT_NUMBER_RE.test(raw))
        return null;
    const val = Number(raw);
    return Number.isFinite(val) ? val : null;
}
/** 换算结果超出双精度范围（如 1e308 km to mm）：报错，不能显示 Infinity */
function unitOverflow(input, from, to, category, locale) {
    return {
        isConversion: true,
        expression: input.trim(),
        value: NaN,
        formattedAnswer: "",
        fromUnit: from,
        toUnit: to,
        category,
        error: engineT("unitOverflow", undefined, locale)
    };
}
function unitError(input, rawNumber, from, to, category, locale) {
    return {
        isConversion: true,
        expression: input.trim(),
        value: NaN,
        formattedAnswer: "",
        fromUnit: from,
        toUnit: to,
        category,
        error: engineT("invalidNumber", { value: rawNumber }, locale)
    };
}
// =========================================================================
// 3. Date Calculation（汇率换算已移除：没有实时汇率来源时不提供估算值）
// =========================================================================
const DATE_UNIT_SOURCE = "(days?|weeks?|months?|years?|hours?|mins?|minutes?)";
/** now / today 加减：now + 2 weeks、today - 3 days */
const RELATIVE_DATE_RE = new RegExp(`^(now|today)\\s*([+-])\\s*(\\d+)\\s*${DATE_UNIT_SOURCE}$`);
/** 日期字面量（日期结果的显示格式），可单独出现或接着加减：2026-11-05、2026-11-05 14:30 + 2 hours */
const LITERAL_DATE_RE = new RegExp(`^(\\d{4})-(\\d{2})-(\\d{2})(?:\\s+(\\d{2}):(\\d{2}))?(?:\\s*([+-])\\s*(\\d+)\\s*${DATE_UNIT_SOURCE})?$`);
function pad2(n) {
    return String(n).padStart(2, "0");
}
function formatDateValue(d, withTime) {
    const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    return withTime ? `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : date;
}
/** 按月平移并把日期夹到目标月最后一天：1 月 31 日 + 1 个月 = 2 月 28/29 日，不能顺延到 3 月 */
function shiftMonths(d, months) {
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + months);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDay));
}
function shiftDate(d, sign, count, unit) {
    if (unit.startsWith("min")) {
        // 小时 / 分钟按实际经过的时间推算：跨夏令时切换时不会多算或少算一小时
        d.setTime(d.getTime() + sign * count * 60000);
    }
    else if (unit.startsWith("hour")) {
        d.setTime(d.getTime() + sign * count * 3600000);
    }
    else if (unit.startsWith("day")) {
        d.setDate(d.getDate() + sign * count);
    }
    else if (unit.startsWith("week")) {
        d.setDate(d.getDate() + sign * count * 7);
    }
    else if (unit.startsWith("month")) {
        shiftMonths(d, sign * count);
    }
    else if (unit.startsWith("year")) {
        shiftMonths(d, sign * count * 12);
    }
}
/** 「星期四 · 14 天后」：日期字面量的说明 */
function describeDate(d, locale) {
    const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((startOf(d) - startOf(new Date())) / 86400000);
    const rel = diff === 0
        ? engineT("dateToday", undefined, locale)
        : diff > 0
            ? engineT("dateDaysLater", { days: diff }, locale)
            : engineT("dateDaysAgo", { days: -diff }, locale);
    const weekdays = engineT("weekdays", undefined, locale).split(",");
    return `${weekdays[d.getDay()]} · ${rel}`;
}
function dateError(input, error) {
    return {
        isDate: true,
        expression: input.trim(),
        targetDate: new Date(NaN),
        formattedAnswer: "",
        details: "",
        error
    };
}
export function evaluateDateExpression(input, options = {}) {
    if (!input || typeof input !== "string")
        return null;
    const s = input.trim().toLowerCase();
    const locale = options.locale;
    // 1. now / today 加减
    const rel = s.match(RELATIVE_DATE_RE);
    if (rel) {
        const op = rel[2];
        const count = parseInt(rel[3], 10);
        const unit = rel[4];
        const target = new Date();
        shiftDate(target, op === "+" ? 1 : -1, count, unit);
        if (Number.isNaN(target.getTime()))
            return dateError(input, engineT("dateOutOfRange", undefined, locale));
        return {
            isDate: true,
            expression: input.trim(),
            targetDate: target,
            formattedAnswer: formatDateValue(target, unit.startsWith("hour") || unit.startsWith("min")),
            details: engineT(op === "+" ? "dateFutureDetails" : "datePastDetails", { expr: input.trim(), count, unit }, locale)
        };
    }
    // 2. 日期字面量（可接着加减）：「将结果填入输入框」填回的就是这种格式，再次计算得到同一日期
    const lit = s.match(LITERAL_DATE_RE);
    if (!lit)
        return null;
    const [year, month, day] = [lit[1], lit[2], lit[3]].map(v => parseInt(v, 10));
    const hasTime = lit[4] !== undefined;
    const hour = hasTime ? parseInt(lit[4], 10) : 0;
    const minute = hasTime ? parseInt(lit[5], 10) : 0;
    const target = new Date(year, month - 1, day, hour, minute);
    // 2026-02-30、2026-13-01、25:00 这类不存在的日期报错，不能被 Date 自动进位成别的日期，也不能落到算式按减法求值
    if (hour > 23 || minute > 59 ||
        target.getFullYear() !== year || target.getMonth() !== month - 1 || target.getDate() !== day ||
        // 夏令时跳过的时刻（如纽约 2026-03-08 02:30）本地不存在，Date 会顺延一小时，不能静默改成别的时间
        target.getHours() !== hour || target.getMinutes() !== minute) {
        return dateError(input, engineT("dateNotExist", { expr: input.trim() }, locale));
    }
    const op = lit[6];
    if (!op) {
        return {
            isDate: true,
            expression: input.trim(),
            targetDate: target,
            formattedAnswer: formatDateValue(target, hasTime),
            details: describeDate(target, locale)
        };
    }
    const count = parseInt(lit[7], 10);
    const unit = lit[8];
    shiftDate(target, op === "+" ? 1 : -1, count, unit);
    if (Number.isNaN(target.getTime()))
        return dateError(input, engineT("dateOutOfRange", undefined, locale));
    return {
        isDate: true,
        expression: input.trim(),
        targetDate: target,
        formattedAnswer: formatDateValue(target, hasTime || unit.startsWith("hour") || unit.startsWith("min")),
        details: engineT(op === "+" ? "dateForwardDetails" : "dateBackwardDetails", { desc: describeDate(target, locale), count, unit }, locale)
    };
}
// =========================================================================
// 5. Color Inspector & Formats (HEX, RGB, HSL, CMYK, WCAG)
// =========================================================================
export function inspectColor(input) {
    if (!input || typeof input !== "string")
        return null;
    const s = input.trim().toLowerCase();
    let r = 0, g = 0, b = 0, a = 1;
    // 1. HEX 解析: #RGB, #RGBA, #RRGGBB, #RRGGBBAA
    const hexMatch = s.match(/^#([0-9a-f]{3,8})$/i);
    if (hexMatch) {
        const h = hexMatch[1];
        if (h.length === 3) {
            r = parseInt(h[0] + h[0], 16);
            g = parseInt(h[1] + h[1], 16);
            b = parseInt(h[2] + h[2], 16);
        }
        else if (h.length === 4) {
            r = parseInt(h[0] + h[0], 16);
            g = parseInt(h[1] + h[1], 16);
            b = parseInt(h[2] + h[2], 16);
            a = Math.round((parseInt(h[3] + h[3], 16) / 255) * 100) / 100;
        }
        else if (h.length === 6) {
            r = parseInt(h.slice(0, 2), 16);
            g = parseInt(h.slice(2, 4), 16);
            b = parseInt(h.slice(4, 6), 16);
        }
        else if (h.length === 8) {
            r = parseInt(h.slice(0, 2), 16);
            g = parseInt(h.slice(2, 4), 16);
            b = parseInt(h.slice(4, 6), 16);
            a = Math.round((parseInt(h.slice(6, 8), 16) / 255) * 100) / 100;
        }
        else {
            return null;
        }
    }
    else {
        // 2. RGB / RGBA 解析
        const rgbMatch = s.match(/^rgba?\s*\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i);
        if (rgbMatch) {
            r = Math.min(255, parseInt(rgbMatch[1], 10));
            g = Math.min(255, parseInt(rgbMatch[2], 10));
            b = Math.min(255, parseInt(rgbMatch[3], 10));
            if (rgbMatch[4] !== undefined)
                a = Math.max(0, Math.min(1, parseFloat(rgbMatch[4])));
        }
        else {
            // 3. HSL / HSLA 解析
            const hslMatch = s.match(/^hsla?\s*\(\s*(\d{1,3})\s*,\s*(\d{1,3})%\s*,\s*(\d{1,3})%(?:\s*,\s*([\d.]+))?\s*\)$/i);
            if (hslMatch) {
                const h = parseInt(hslMatch[1], 10) % 360;
                const sat = Math.min(100, parseInt(hslMatch[2], 10)) / 100;
                const lit = Math.min(100, parseInt(hslMatch[3], 10)) / 100;
                if (hslMatch[4] !== undefined)
                    a = Math.max(0, Math.min(1, parseFloat(hslMatch[4])));
                const rgb = hslToRgbValues(h, sat, lit);
                r = rgb.r;
                g = rgb.g;
                b = rgb.b;
            }
            else {
                return null;
            }
        }
    }
    const hex = `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
    const rgb = a < 1 ? `rgba(${r}, ${g}, ${b}, ${a})` : `rgb(${r}, ${g}, ${b})`;
    const hslValues = rgbToHslValues(r, g, b);
    const hsl = a < 1
        ? `hsla(${hslValues.h}, ${hslValues.s}%, ${hslValues.l}%, ${a})`
        : `hsl(${hslValues.h}, ${hslValues.s}%, ${hslValues.l}%)`;
    const cmyk = rgbToCmykString(r, g, b);
    const lum = getLuminance(r, g, b);
    const contrastWhite = Math.round(((1 + 0.05) / (lum + 0.05)) * 100) / 100;
    const contrastBlack = Math.round(((lum + 0.05) / (0 + 0.05)) * 100) / 100;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="8" fill="${hex}" /></svg>`;
    const svgDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    return {
        isColor: true,
        hex,
        rgb,
        hsl,
        cmyk,
        r,
        g,
        b,
        a,
        contrastWhite,
        contrastBlack,
        svgDataUri
    };
}
function hslToRgbValues(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0, g1 = 0, b1 = 0;
    if (h < 60) {
        r1 = c;
        g1 = x;
    }
    else if (h < 120) {
        r1 = x;
        g1 = c;
    }
    else if (h < 180) {
        g1 = c;
        b1 = x;
    }
    else if (h < 240) {
        g1 = x;
        b1 = c;
    }
    else if (h < 300) {
        r1 = x;
        b1 = c;
    }
    else {
        r1 = c;
        b1 = x;
    }
    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255)
    };
}
function rgbToHslValues(r, g, b) {
    const rNorm = r / 255, gNorm = g / 255, bNorm = b / 255;
    const max = Math.max(rNorm, gNorm, bNorm), min = Math.min(rNorm, gNorm, bNorm);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case rNorm:
                h = (gNorm - bNorm) / d + (gNorm < bNorm ? 6 : 0);
                break;
            case gNorm:
                h = (bNorm - rNorm) / d + 2;
                break;
            case bNorm:
                h = (rNorm - gNorm) / d + 4;
                break;
        }
        h = Math.round(h * 60);
    }
    return { h, s: Math.round(s * 100), l: Math.round(l * 100) };
}
function rgbToCmykString(r, g, b) {
    const rNorm = r / 255, gNorm = g / 255, bNorm = b / 255;
    const k = 1 - Math.max(rNorm, gNorm, bNorm);
    if (k === 1)
        return "cmyk(0%, 0%, 0%, 100%)";
    const c = Math.round(((1 - rNorm - k) / (1 - k)) * 100);
    const m = Math.round(((1 - gNorm - k) / (1 - k)) * 100);
    const y = Math.round(((1 - bNorm - k) / (1 - k)) * 100);
    return `cmyk(${c}%, ${m}%, ${y}%, ${Math.round(k * 100)}%)`;
}
function getLuminance(r, g, b) {
    const a = [r, g, b].map((v) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return a[0] * 0.2126 + a[1] * 0.7152 + a[2] * 0.0722;
}
// =========================================================================
// 6. Unified Calculator Query Evaluator
// =========================================================================
export function evaluateCalculatorQuery(input, options = {}) {
    if (!input || typeof input !== "string" || !input.trim()) {
        return {
            type: "none",
            expression: "",
            formattedAnswer: ""
        };
    }
    const s = input.trim();
    // 1. Color check
    const color = inspectColor(s);
    if (color) {
        return {
            type: "color",
            expression: s,
            formattedAnswer: color.hex,
            // 半透明色填回 rgba(...)：只填 HEX 会丢掉透明度，再次识别就成了另一种颜色
            fillText: color.a < 1 ? color.rgb : color.hex,
            colorResult: color,
            details: `${color.rgb} | ${color.hsl} | ${color.cmyk}`
        };
    }
    // 2. Unit conversion check (px/rem, distance, mass, temp, storage, radix)
    const unit = convertUnits(s, options);
    if (unit && unit.isConversion) {
        if (unit.error) {
            return { type: "unit", expression: s, formattedAnswer: "", error: unit.error };
        }
        return {
            type: "unit",
            expression: s,
            formattedAnswer: unit.formattedAnswer,
            rawAnswer: unit.value,
            // 进制结果原样填回（0xFF、0b1010 单独出现时按转十进制计算；十进制整数按 BigInt 精确显示），
            // 其余换算填回不带单位的数值（与显示一致的舍入值），都能再次计算出同一数值
            fillText: unit.category === "radix" ? unit.formattedAnswer : String(unit.value),
            details: engineT("unitDetails", { category: unit.category.toUpperCase(), from: unit.fromUnit, to: unit.toUnit }, options.locale),
            ...(unit.unitSource ? { unitSource: unit.unitSource } : {})
        };
    }
    // 4. Date calculation check
    const dateRes = evaluateDateExpression(s, options);
    if (dateRes && dateRes.isDate) {
        if (dateRes.error) {
            return { type: "date", expression: s, formattedAnswer: "", error: dateRes.error };
        }
        return {
            type: "date",
            expression: s,
            formattedAnswer: dateRes.formattedAnswer,
            // 填回 2026-11-05 / 2026-11-05 14:30：日期字面量再次计算得到同一日期，不会被当成减法
            fillText: dateRes.formattedAnswer,
            rawAnswer: dateRes.targetDate,
            details: dateRes.details
        };
    }
    // 5. Math expression check
    const math = evaluateMathExpression(s, options);
    if (math.isCalculation) {
        return {
            type: "math",
            expression: s,
            formattedAnswer: math.formattedAnswer,
            rawAnswer: math.answer,
            // 去掉千分位，填回输入框后还能继续计算（786,432 → 786432）
            fillText: math.error ? undefined : math.formattedAnswer.replace(/,/g, ""),
            error: math.error
        };
    }
    return {
        type: "none",
        expression: s,
        formattedAnswer: ""
    };
}
// =========================================================================
// 7. Calculator History & Pinning Persistence
// =========================================================================
export async function getCalculatorHistory() {
    return parseCalculatorHistory(await LocalStorage.getItem(HISTORY_STORAGE_KEY));
}
/** 只有首次使用才返回空数组；损坏值保留，不能在它上面继续写入。 */
function parseCalculatorHistory(raw) {
    if (raw === undefined)
        return [];
    if (!Array.isArray(raw) || raw.some(item => !item || typeof item.id !== "string" || !item.id || typeof item.expression !== "string" ||
        typeof item.answer !== "string" || !["math", "unit", "currency", "date", "color"].includes(item.type) ||
        typeof item.timestamp !== "number" || !Number.isFinite(item.timestamp) || (item.pinned !== undefined && typeof item.pinned !== "boolean")) ||
        new Set(raw.map(item => item.id)).size !== raw.length)
        throw new Error(engineT("historyCorrupt"));
    return raw;
}
async function changeCalculatorHistory(update) {
    if (typeof LocalStorage.updateItem !== "function")
        throw new Error(engineT("historyUpgradeRequired"));
    return LocalStorage.updateItem(HISTORY_STORAGE_KEY, raw => update(parseCalculatorHistory(raw)));
}
export async function saveCalculatorHistory(items, expected = []) {
    parseCalculatorHistory(items);
    await changeCalculatorHistory(current => {
        if (JSON.stringify(current) !== JSON.stringify(expected))
            throw new Error(engineT("historyChanged"));
        return items;
    });
}
export async function addCalculatorHistory(expression, answer, type) {
    if (typeof globalThis.crypto?.randomUUID !== "function") {
        throw new Error(engineT("uuidUnavailable"));
    }
    const id = `calc-${Date.now()}-${globalThis.crypto.randomUUID()}`, timestamp = Date.now();
    return changeCalculatorHistory(current => {
        // 同一算式保留最新 id 与置顶状态；只淘汰超过上限的未置顶历史。
        const existing = current.find(item => item.expression === expression);
        const newItem = { id: existing?.id || id, expression, answer, type, pinned: existing?.pinned === true, timestamp };
        let recentCount = 0;
        return [newItem, ...current.filter(item => item.expression !== expression)].filter(item => item.pinned || ++recentCount <= MAX_RECENT_HISTORY);
    });
}
export async function togglePinCalculatorHistory(id) {
    return changeCalculatorHistory(current => current.map(item => item.id === id ? { ...item, pinned: !item.pinned } : item));
}
export async function deleteCalculatorHistory(id) {
    return changeCalculatorHistory(current => current.filter(item => item.id !== id));
}
export async function clearCalculatorHistory() {
    await changeCalculatorHistory(() => []);
}
