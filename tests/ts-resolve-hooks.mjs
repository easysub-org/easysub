// 让 `node --test` 能直接 import 项目里的 **多模块** TS 源码。
//
// 背景：src/ 下的相对导入都是无扩展名的 ESM 风格（`from './platform'`），webpack 和 tsc
// 都能解析，但 Node 的解析器不会自动补 `.ts` —— 于是 `import('../src/transcript-store.ts')`
// 会在它内部那一层 `./platform` 上抛 ERR_MODULE_NOT_FOUND。
// 已有的几个测试之所以能跑，是因为它们测的模块恰好没有任何相对导入（纯函数）。
//
// 这里用 Node 22.15+/24 提供的**同步** module hooks（registerHooks）补一条解析规则：
// 相对路径且没有扩展名的说明符 → 再试一次补 `.ts`。不引入构建步骤、不改 package.json。
//
// ⚠️ 另一个前提：`asr-engine.ts` 传递依赖了 `pipeline.ts`，后者用了 TS 的 `enum`，
// 而 Node 默认的 strip-only 类型擦除**不支持 enum**。所以引入本文件的测试用例
// 必须用 `node --experimental-transform-types` 跑，见 package.json 的 test 脚本。
import { registerHooks } from 'node:module';

//: 说明符看起来已经带扩展名了吗（`./x.ts` / `./x.js` / `./x.json`）？
const HAS_EXTENSION = /\.[a-z0-9]+$/i;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      // 只兜"相对路径 + 无扩展名"这一种：裸模块名（node:fs / 依赖包）与带扩展名的
      // 说明符都原样交给 Node，避免把真实错误（拼错包名等）伪装成"文件不存在"。
      if (/^\.\.?\//.test(specifier) && !HAS_EXTENSION.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      throw err;
    }
  },
});
