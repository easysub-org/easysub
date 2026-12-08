// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
import { getLang, setLang, tSync } from './i18n';
import { MIC_GRANTED_KEY, storage } from './platform';

const statusEl = document.getElementById('status')!;
const btn = document.getElementById('btnGrant') as HTMLButtonElement;
const btnLang = document.getElementById('btnLang') as HTMLButtonElement;

// 状态行统一走安全 DOM 构建（文本全部经 textContent 落盘，不经过 HTML 解析）。
// 坑：原实现用 innerHTML 拼接错误对象，e.toString() 的内容会被当 HTML 解析，
// 某些 UA 错误信息含尖括号时可注入标记。
function setStatusLine(text: string, cls: '' | 'ok' | 'err') {
  statusEl.replaceChildren();
  if (!cls) { statusEl.textContent = text; return; }
  const span = document.createElement('span');
  span.className = cls;
  span.textContent = text;
  statusEl.appendChild(span);
}

let currentLang = 'zh_CN';
//: 状态行当前显示的是"已授权"这一态（切换语言时要按新语言重画；请求中/失败保持原样即可）
let showingGranted = false;

async function applyLang() {
  currentLang = await getLang();
  const tr = (key: string) => tSync(currentLang, key);
  document.getElementById('permissionTitle')!.textContent = tr('permissionTitle');
  document.getElementById('permissionDesc')!.textContent = tr('permissionDesc');
  document.getElementById('permissionBtnText')!.textContent = tr('permissionGrant');
  btnLang.textContent = tr('langSwitch');
  // 台账 X6：本页是独立文档，panel/subtitle-shell 那两处修的 <html lang> 与页面标题
  // 都不会传过来 —— 用户在这里点「EN」后，读屏/浏览器翻译仍按中文处理，标签页标题也还是中文。
  document.documentElement.lang = currentLang === 'zh_CN' ? 'zh-CN' : 'en';
  document.title = tr('permissionTitle');
  if (showingGranted) setStatusLine(tr('permissionGranted'), 'ok');
}

btnLang.onclick = async () => {
  const newLang = currentLang === 'zh_CN' ? 'en' : 'zh_CN';
  await setLang(newLang);
  await applyLang();
};

btn.onclick = async () => {
  btn.disabled = true;
  const tr = (key: string) => tSync(currentLang, key);
  showingGranted = false;
  setStatusLine(tr('permissionRequesting'), '');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());
    setStatusLine(tr('permissionGranted'), 'ok');
    showingGranted = true;
    // 台账 S3：这个标记以前只写不读。现在 panel.ts 的麦克风错误模态会读它，
    // 决定「打开授权页」是不是首选动作（从没授权过 → 首选）。
    void storage.set({ [MIC_GRANTED_KEY]: true }).catch(() => {});
    btn.disabled = false;
  } catch (e: any) {
    setStatusLine(`✗ ${tr('permissionFailed')}: ${e?.message || e}`, 'err');
    btn.disabled = false;
  }
};

// 二次进入（比如用户上次已授权、后来又撤销）：直接显示当前状态，别让页面看着像"没反应"。
// 放在 applyLang 之后：tSync 需要 currentLang 已经是存储里的语言（否则英文用户会看到中文）。
void applyLang().then(() => storage.get(MIC_GRANTED_KEY)).then((r) => {
  if (r?.[MIC_GRANTED_KEY] === true) { showingGranted = true; setStatusLine(tSync(currentLang, 'permissionGranted'), 'ok'); }
}).catch(() => {});
