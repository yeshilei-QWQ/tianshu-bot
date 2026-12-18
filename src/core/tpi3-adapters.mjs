// tpi3-adapters.mjs — TPI 3.0 宿主能力适配器兼容聚合导出
// 具体实现已按职责拆分至 tpi3-net.mjs（网络）、tpi3-storage.mjs（SQLite KV 存储）与 tpi3-secrets.mjs（密钥/状态存储）。
export { createHostFetchAdapter } from './tpi3-net.mjs'
export { createKvStorage } from './tpi3-storage.mjs'
export { createSecretCredsStore, createStorageSessionStore } from './tpi3-secrets.mjs'
