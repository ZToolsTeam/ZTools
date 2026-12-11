import { mount } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick } from "vue";
import DeclarativeView from "../DeclarativeView.vue";
import { setI18nLocale } from "@/i18n";
import { List, ActionPanel, Action } from "@ztools/declarative-ui";

// 复制/粘贴成功提示不得回显被复制的内容：插件常把密码、令牌放进复制动作
const SECRET = "ghp_SuperSecretToken1234567890abcdef";

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

function mountWithPrimaryAction(action) {
  const descriptor = List({ navigationTitle: "复制提示脱敏" }, [
    List.Item({ id: "secret", title: "令牌", actions: ActionPanel({}, [action]) })
  ]);
  return mount(DeclarativeView, { props: { rootComponent: () => descriptor }, attachTo: document.body });
}

describe("复制/粘贴成功提示不回显内容", () => {
  let writeText;
  let wrapper;

  beforeEach(() => {
    setI18nLocale("zh-CN");
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    wrapper?.unmount();
    document.body.innerHTML = "";
  });

  it("Enter 复制令牌后：剪贴板拿到原文，提示只显示字符数", async () => {
    wrapper = mountWithPrimaryAction(Action.CopyToClipboard({ title: "复制令牌", content: SECRET }));
    await nextTick();
    await wrapper.trigger("keydown", { key: "Enter" });
    await flush();

    expect(writeText).toHaveBeenCalledWith(SECRET);
    const pageText = document.body.textContent;
    expect(pageText).toContain("已复制到剪贴板");
    expect(pageText).toContain(`共 ${SECRET.length} 个字符`);
    expect(pageText).not.toContain(SECRET.slice(0, 12));
  });

  it("字符数按码点计算（emoji 与中文各算 1 个）", async () => {
    wrapper = mountWithPrimaryAction(Action.CopyToClipboard({ title: "复制", content: "密码𝟘𝟙" }));
    await nextTick();
    await wrapper.trigger("keydown", { key: "Enter" });
    await flush();
    expect(document.body.textContent).toContain("共 4 个字符");
    expect(document.body.textContent).not.toContain("密码𝟘𝟙");
  });

  it("英文界面使用复数文案且同样不回显", async () => {
    setI18nLocale("en-US");
    wrapper = mountWithPrimaryAction(Action.CopyToClipboard({ title: "Copy", content: SECRET }));
    await nextTick();
    await wrapper.trigger("keydown", { key: "Enter" });
    await flush();
    expect(document.body.textContent).toContain(`${SECRET.length} characters`);
    expect(document.body.textContent).not.toContain(SECRET.slice(0, 12));
  });

  it("写剪贴板失败时不显示成功提示", async () => {
    writeText.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    wrapper = mountWithPrimaryAction(Action.CopyToClipboard({ title: "复制令牌", content: SECRET }));
    await nextTick();
    await wrapper.trigger("keydown", { key: "Enter" });
    await flush();
    expect(document.body.textContent).not.toContain("已复制到剪贴板");
    expect(document.body.textContent).not.toContain(SECRET.slice(0, 12));
  });
});
